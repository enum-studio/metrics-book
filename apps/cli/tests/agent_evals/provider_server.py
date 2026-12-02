"""The stub model provider. It runs inside the proxy container, in place of the API."""

import contextlib
import http.server
import json
import shlex
import ssl
import subprocess
import threading
from pathlib import Path
from typing import Any

Document = dict[str, Any]
LARGE_RESPONSE = 65_536
RECORD_LOCK = threading.Lock()
TOOL_SCRIPT = "/tmp/tool-script"
ERRORS = {
    400: "invalid_request_error",
    402: "billing_error",
    429: "rate_limit_error",
    500: "api_error",
    503: "overloaded_error",
    529: "overloaded_error",
}


def anthropic_counts(mode: str) -> Document:
    counts: Document = dict(input_tokens=3, output_tokens=2)
    if mode != "baseline":
        counts.update(cache_read_input_tokens=5, cache_creation_input_tokens=7)
    if mode == "bad-counter":
        counts["input_tokens"] = -1
    if mode == "oversized-counter":
        counts["input_tokens"] = 600_000_000_000
    if mode == "above-request-limit":
        counts["input_tokens"] = 100_000_000
    if mode == "server-tool":
        counts["server_tool_use"] = dict(web_search_requests=1000)
    if mode == "priority-tier":
        counts["service_tier"] = "priority"
    if mode == "iterations":
        counts["iterations"] = [
            dict(type="message", input_tokens=3, output_tokens=2),
            dict(
                type="advisor_message",
                model="stub-advisor",
                input_tokens=100,
                output_tokens=20,
                cache_read_input_tokens=30,
                cache_creation_input_tokens=4,
            ),
            dict(type="compaction", input_tokens=50, output_tokens=6),
        ]
    if mode == "bad-iteration":
        counts["iterations"] = [dict(type="advisor_message", input_tokens="many")]
    if mode == "iteration-server-tool":
        counts["iterations"] = [
            dict(
                type="advisor_message",
                input_tokens=1,
                output_tokens=1,
                server_tool_use=dict(web_fetch_requests=2),
            )
        ]
    return counts


def openai_counts(mode: str) -> Document:
    counts: Document = dict(
        input_tokens=3,
        input_tokens_details=dict(cached_tokens=1),
        output_tokens=2,
        output_tokens_details=dict(reasoning_tokens=1),
        total_tokens=5,
    )
    if mode == "bad-counter":
        counts["input_tokens"] = -1
    if mode == "above-request-limit":
        counts["input_tokens"] = 100_000_000
    return counts


def stream(events: list[Document]) -> bytes:
    return "".join(
        f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
    ).encode()


def message(body: Document, counts: Document, **fields: object) -> Document:
    return (
        dict(
            id="msg_stub",
            type="message",
            role="assistant",
            model=body.get("response_model", body.get("model", "stub")),
            content=[],
            stop_reason="end_turn",
            stop_sequence=None,
            usage=counts,
        )
        | fields
    )


def anthropic_stream(body: Document, mode: str) -> bytes:
    counts = anthropic_counts(mode)
    # The API reports a first output count at the start and the final one in the delta.
    opening = {key: value for key, value in counts.items() if key != "iterations"}
    start = message(body, opening | dict(output_tokens=1), stop_reason=None, content=[])
    final = {
        key: value
        for key, value in counts.items()
        if key in ("output_tokens", "iterations", "server_tool_use")
    }
    events: list[Document] = [
        dict(type="message_start", message=start),
        dict(type="message_delta", delta=dict(stop_reason="end_turn"), usage=final),
        dict(type="message_stop"),
    ]
    if mode == "torn":
        events.pop()
    if mode == "stream-error":
        events.insert(2, dict(type="error", error=dict(type="overloaded_error")))
    if mode == "late-usage":
        events.append(dict(type="message_delta", usage=dict(output_tokens=9)))
    data = stream(events)
    if mode == "partial":
        data += b'event: message_delta\ndata: {"type":"message_de'
    if mode == "oversized-event":
        padding = dict(type="ping", padding="x" * 1_100_000)
        data = stream([padding]) + data
    return data


def response_document(body: Document, mode: str) -> Document:
    output: list[Document] = []
    if mode == "hosted-output":
        output.append(dict(type="web_search_call", status="completed"))
    document = dict(
        id="resp_stub",
        object="response",
        status="completed",
        model=body.get("response_model", body.get("model", "stub")),
        service_tier="priority" if mode == "priority-tier" else "default",
        output=output,
        usage=openai_counts(mode),
    )
    if mode == "json-no-model":
        document.pop("model")
    return document


def compact_document(body: Document, mode: str) -> Document:
    # The compact API returns retained messages and an opaque compaction item.
    # https://developers.openai.com/api/reference/resources/responses/methods/compact
    document: Document = dict(
        id="resp_compact_stub",
        object="response.compaction",
        created_at=1764967971,
        output=[
            dict(
                id="msg_retained",
                type="message",
                status="completed",
                role="user",
                content=[dict(type="input_text", text="Keep the task instructions.")],
            ),
            dict(id="cmp_stub", type="compaction", encrypted_content="stub-compaction"),
        ],
        usage=dict(
            input_tokens=139,
            input_tokens_details=dict(cached_tokens=0, cache_write_tokens=0),
            output_tokens=438,
            output_tokens_details=dict(reasoning_tokens=64),
            total_tokens=577,
        ),
    )
    if "response_model" in body:
        document["model"] = body["response_model"]
    if mode == "compact-no-usage":
        document.pop("usage")
    return document


def openai_stream(body: Document, mode: str) -> bytes:
    document = response_document(body, mode)
    created = document | dict(status="in_progress", usage=None, output=[])
    events: list[Document] = [
        dict(type="response.created", response=created),
        dict(type="response.completed", response=document),
    ]
    if mode == "hosted-item":
        # Only the streamed item names the hosted call; the final output omits it.
        item = dict(type="web_search_call", status="completed")
        done = dict(type="response.output_item.done", output_index=0, item=item)
        events.insert(1, done)
    if mode.startswith("incomplete"):
        usage = None if mode.endswith("no-usage") else document["usage"]
        stopped = document | dict(status="incomplete", usage=usage)
        events[-1] = dict(type="response.incomplete", response=stopped)
    if mode == "torn":
        events.pop()
    if mode == "stream-error":
        events.insert(1, dict(type="error", code="server_error"))
    if mode == "late-usage":
        events.append(dict(type="response.in_progress", response=document))
    data = stream(events)
    if mode == "partial":
        data += b'event: response.done\ndata: {"type":"response.do'
    if mode == "oversized-event":
        data = stream([dict(type="ping", padding="x" * 1_100_000)]) + data
    return data


def claude_turn(body: Document) -> bytes | Document:
    turn = sum(item["role"] == "assistant" for item in body["messages"])
    command = "python -c " + shlex.quote(Path(TOOL_SCRIPT).read_text())
    block: Document = (
        dict(
            type="tool_use",
            id=f"toolu_{turn}",
            name="Bash",
            input=dict(command=command),
        )
        if turn < 2
        else dict(type="text", text="Finished.")
    )
    stop = "tool_use" if turn < 2 else "end_turn"
    counts = anthropic_counts("agent")
    document = message(
        body, counts, id=f"msg_{turn}", stop_reason=stop, content=[block]
    )
    if not body.get("stream"):
        return document
    opened: Document = {"input": {}} if turn < 2 else {"text": ""}
    start = dict(block) | opened
    delta = (
        dict(type="input_json_delta", partial_json=json.dumps(block["input"]))
        if turn < 2
        else dict(type="text_delta", text=block["text"])
    )
    opening = message(
        body,
        counts | dict(output_tokens=1),
        id=f"msg_{turn}",
        stop_reason=None,
        content=[],
    )
    return stream(
        [
            dict(type="message_start", message=opening),
            dict(type="content_block_start", index=0, content_block=start),
            dict(type="content_block_delta", index=0, delta=delta),
            dict(type="content_block_stop", index=0),
            dict(
                type="message_delta",
                delta=dict(stop_reason=stop, stop_sequence=None),
                usage=dict(output_tokens=2),
            ),
            dict(type="message_stop"),
        ]
    )


def codex_call(body: Document, turn: int) -> Document:
    script = "python -c " + shlex.quote(Path(TOOL_SCRIPT).read_text())
    return dict(
        type="function_call",
        id=f"fc_{turn}",
        call_id=f"call_{turn}",
        name="exec_command",
        arguments=json.dumps(dict(cmd=script)),
        status="completed",
    )


def codex_turn(body: Document) -> bytes:
    turn = sum(item.get("type") == "function_call_output" for item in body["input"])
    item: Document = (
        codex_call(body, turn)
        if turn < 2
        else dict(
            type="message",
            id="msg_final",
            role="assistant",
            status="completed",
            content=[dict(type="output_text", text="Finished.", annotations=[])],
        )
    )
    document = response_document(body, "agent") | dict(id=f"resp_{turn}", output=[item])
    created = document | dict(status="in_progress", usage=None, output=[])
    return stream(
        [
            dict(type="response.created", response=created),
            dict(type="response.output_item.done", output_index=0, item=item),
            dict(type="response.completed", response=document),
        ]
    )


def record(path: str, beta: str | None, body: Document, data: bytes) -> None:
    tools = [
        dict(type=tool.get("type"), name=tool.get("name"))
        for tool in body.get("tools", [])
    ]
    fields = {
        key: value
        for key, value in body.items()
        if isinstance(value, str | int | float | bool) and key != "instructions"
    }
    # Keys the forwarded bytes name twice, which a provider might read differently.
    names = [name for name, _ in json.loads(data, object_pairs_hook=lambda p: p)]
    duplicates = sorted({name for name in names if names.count(name) > 1})
    entry = dict(
        path=path,
        beta=beta,
        keys=sorted(body),
        fields=fields,
        tools=tools,
        duplicates=duplicates,
    )
    with RECORD_LOCK, Path("/tmp/provider-requests.jsonl").open("a") as output:
        output.write(json.dumps(entry) + "\n")


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, format: str, *values: object) -> None:
        pass

    def request_body(self) -> bytes:
        data = bytearray()
        if self.headers.get("Transfer-Encoding") == "chunked":
            while size := int(self.rfile.readline().split(b";", 1)[0], 16):
                data.extend(self.rfile.read(size))
                assert self.rfile.read(2) == b"\r\n"
            assert self.rfile.readline() == b"\r\n"
        else:
            data.extend(self.rfile.read(int(self.headers["Content-Length"])))
        return bytes(data)

    def reply(self, status: int, kind: str, data: bytes, length: int = 0) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(length or len(data)))
        self.end_headers()
        # One byte at a time splits every event across reads in the proxy.
        size = 8192 if len(data) > LARGE_RESPONSE else 1
        for start in range(0, len(data), size):
            self.wfile.write(data[start : start + size])
            self.wfile.flush()

    def do_POST(self) -> None:
        data = self.request_body()
        body: Document = json.loads(data)
        record(self.path, self.headers.get("anthropic-beta"), body, data)
        Path("/tmp/provider-ready").touch()
        anthropic = self.path.startswith("/v1/messages")
        if self.path.startswith("/v1/messages/count_tokens"):
            self.reply(200, "application/json", b'{"input_tokens":99}')
            return
        prompt = json.dumps(body.get("input", ""))
        codex_agent = "Run the tools." in prompt
        mode = body.get(
            "mode", "agent" if "messages" in body or codex_agent else "hold"
        )
        if self.path.split("?")[0] == "/v1/responses/compact":
            document = compact_document(body, mode)
            self.reply(200, "application/json", json.dumps(document).encode())
            return
        if mode.endswith("other-model"):
            body = body | dict(model="stub-other")
        if mode == "hold":
            threading.Event().wait()
        if mode == "abandoned":
            # Starts a stream, then waits for the proxy to drop the connection.
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(LARGE_RESPONSE))
            self.end_headers()
            self.wfile.write(stream([dict(type="ping")]))
            self.wfile.flush()
            with contextlib.suppress(OSError):
                self.connection.recv(1)
            Path("/tmp/provider-dropped").touch()
            return
        if mode == "reset":
            self.connection.close()
            return
        if mode.startswith("error-"):
            status = int(mode.split("-")[1])
            error = dict(type=ERRORS.get(status, "api_error"), message="stub")
            data = json.dumps(dict(type="error", error=error)).encode()
            if mode.endswith("-torn"):
                self.reply(status, "application/json", data[:-4])
            elif mode.endswith("-usage"):
                # Keep other checks satisfied so the status guard must refuse it.
                billed = dict(
                    type="error",
                    model=body["model"],
                    error=error,
                    usage=anthropic_counts("json"),
                )
                self.reply(status, "application/json", json.dumps(billed).encode())
            elif mode.endswith("-stream"):
                self.reply(status, "text/event-stream", data)
            elif mode.endswith("-oversized"):
                # Still one parseable body once the proxy drops the first MiB.
                self.reply(status, "application/json", b" " * 1_100_000 + data)
            else:
                self.reply(status, "application/json", data)
            return
        if mode == "agent":
            answer = claude_turn(body) if anthropic else codex_turn(body)
            if isinstance(answer, bytes):
                self.reply(200, "text/event-stream", answer)
            else:
                self.reply(200, "application/json", json.dumps(answer).encode())
            return
        if mode.startswith("json") or mode == "baseline":
            document = (
                message(body, anthropic_counts(mode))
                if anthropic
                else response_document(body, mode)
            )
            self.reply(200, "application/json", json.dumps(document).encode())
            return
        data = anthropic_stream(body, mode) if anthropic else openai_stream(body, mode)
        if mode == "close":
            self.reply(200, "text/event-stream", data[:40], len(data))
            self.connection.close()
            return
        self.reply(200, "text/event-stream", data)


def main() -> None:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 443), Provider)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("/tmp/certificate.pem", "/tmp/private.pem")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    subprocess.run(["node", "/opt/core/stack/agent_evals/proxy.mjs"], check=True)


main()
