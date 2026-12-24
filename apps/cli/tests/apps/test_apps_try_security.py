"""mb apps try: it sends to this machine alone, for a development stack, with the
local key, which no output holds; and the vector the SDK's test accepts."""

import base64
import hashlib
import hmac
import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.app_backends import try_operation
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.project import FORMAT
from metrics_book.project.app_operations import AppOperation

REPOSITORY = Path(__file__).resolve().parents[4]
VECTOR = json.loads(
    (REPOSITORY / "stack/tests/fixtures/app_operation_vector.json").read_text()
)
NAME = "CONNECTION__PURCHASING__SIGNING_KEY"
SECRET = b"synthetic-signing-key-of-32-byte"
PLAIN = base64.b64encode(SECRET).decode()
KEY = f"whsec_{PLAIN}"
# What an app writes that dies inside the headers of its answer.
CUT = {
    "only_a_status_line": b"HTTP/1.1 200 OK\r\n",
    "no_blank_line": b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n",
}


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").write_text(f"format: {FORMAT}\n")
    monkeypatch.chdir(project)
    for name in ("PUBLIC_BASE_URL", "APP_ORIGINS", NAME, "MB_DEV_NAMESPACE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("MB_DEV_PORT", "3999")
    made = CliRunner().invoke(app, ["apps", "new", "purchasing", "--json"])
    assert made.exit_code == 0, made.output
    (project / ".env.local").write_text(f"{NAME}={KEY}\n")
    return project


class Backend(ThreadingHTTPServer):
    """An app that checks what the SDK checks, or one that does not."""

    def __init__(self, mode: str) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.mode = mode
        self.received: list[tuple[dict[str, str], bytes]] = []
        self.done: dict[str, bytes] = {}

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"


class Handler(BaseHTTPRequestHandler):
    server: Backend

    def log_message(self, *_: object) -> None:
        pass

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        headers = {name.lower(): value for name, value in self.headers.items()}
        self.server.received.append((headers, body))
        if self.server.mode in CUT:
            self.wfile.write(CUT[self.server.mode])
            return
        if self.server.mode == "trickles":
            self.trickle()
            return
        status, answer = self.answer(headers, body)
        self.send_response(status)
        if status == 302:
            self.send_header("Location", "http://192.0.2.1/elsewhere")
        missing = 8 if self.server.mode == "cut_short" else 0
        self.send_header("Content-Length", str(len(answer) + missing))
        self.end_headers()
        self.wfile.write(answer)

    def trickle(self) -> None:
        """A header line at a time, each well inside the socket's own limit."""
        try:
            self.wfile.write(b"HTTP/1.1 200 OK\r\n")
            for number in range(40):
                time.sleep(0.05)
                self.wfile.write(f"X-{number}: a\r\n".encode())
            self.wfile.write(b"Content-Length: 0\r\n\r\n")
        except OSError:
            pass

    def answer(self, headers: dict[str, str], body: bytes) -> tuple[int, bytes]:
        mode = self.server.mode
        if mode in ("anything", "cut_short"):
            return 200, b"ok"
        if mode == "redirect":
            return 302, b""
        if mode == "echo":
            said = f"{KEY} {PLAIN} {headers['webhook-signature']} {body.decode()}"
            return 200, said.encode()
        send_id, at = headers["webhook-id"], headers["webhook-timestamp"]
        expected = (
            "v1,"
            + base64.b64encode(
                hmac.new(
                    SECRET, f"{send_id}.{at}.".encode() + body, hashlib.sha256
                ).digest()
            ).decode()
        )
        if headers["webhook-signature"] != expected or abs(time.time() - int(at)) > 300:
            return 401, b"not signed"
        if json.loads(body)["operation"] != "receive_order":
            return 400, b"wrong claim"
        first = self.server.done.get(send_id)
        if first is None or mode == "forgets":
            count = len(self.server.received)
            first = self.server.done[send_id] = f"done {count}".encode()
        return 200, first


@pytest.fixture
def serve() -> Iterator[Any]:
    started: list[Backend] = []

    def start(mode: str = "checks") -> Backend:
        backend = Backend(mode)
        threading.Thread(target=backend.serve_forever, daemon=True).start()
        started.append(backend)
        return backend

    yield start
    for backend in started:
        backend.shutdown()
        backend.server_close()


def run(*arguments: str, exit_code: int = 0) -> tuple[dict[str, Any], str]:
    result = CliRunner().invoke(app, ["apps", "try", *arguments, "--json"])
    assert result.exit_code == exit_code, result.output
    return json.loads(result.stdout), result.output


SEND = ("purchasing", "receive_order", "--object", "PO-1042")


def cases(document: dict[str, Any]) -> dict[str, tuple[int, bool]]:
    return {
        each["case"]: (each["status"], each["as_expected"])
        for each in document["cases"]
    }


def test_the_vector_is_what_the_sender_signs() -> None:
    key = "whsec_" + base64.b64encode(VECTOR["secret"].encode()).decode()
    operation = AppOperation(
        Path("/"),
        "purchasing",
        VECTOR["operation"],
        VECTOR["origin"],
        "POST",
        VECTOR["path"],
        "",
        "",
        (NAME,),
        json.dumps(
            {
                "auth": {"sign": {"scheme": "standard_webhooks", "secret": NAME}},
                "headers": None,
            }
        ),
        "digest",
        False,
        contract=VECTOR["contract"],
        permission=VECTOR["permission"],
        attributes=tuple(VECTOR["attributes"]),
    )
    body = operation.envelope(
        stack=VECTOR["stack"],
        send_id=VECTOR["id"],
        person=VECTOR["person"],
        assigned=VECTOR["assigned"],
        key=VECTOR["object"],
        fields=VECTOR["fields"],
    )
    _, headers = operation.request(
        {NAME: key},
        body,
        fields={"entity_key": VECTOR["object"]},
        send_id=VECTOR["id"],
        timestamp=VECTOR["timestamp"],
    )

    assert body.decode() == VECTOR["body"]
    assert dict(headers)["webhook-signature"] == VECTOR["signature"]


def test_done_sends_one_signed_call(root: Path, serve: Any) -> None:
    backend = serve()
    document, _ = run(*SEND, "--app", backend.origin, "--field", "comment=All boxes")

    assert cases(document) == {"signed": (200, True)}
    [(headers, body)] = backend.received
    sent = json.loads(body)
    assert sent["person"] == {"id": "mb-apps-try", "attributes": {}}
    assert sent["stack"] == "http://localhost:3999"
    assert sent["origin"] == backend.origin
    assert sent["key"] == "PO-1042"
    assert sent["fields"] == {"comment": "All boxes"}
    assert headers["content-type"] == "application/json"


def test_refused_reports_each_case(root: Path, serve: Any) -> None:
    backend = serve()
    document, _ = run(*SEND, "--app", backend.origin, "--expect", "refused")

    assert cases(document) == {
        "wrong_key": (401, True),
        "time_outside_five_minutes": (401, True),
        "another_operation": (400, True),
        "good_send": (200, True),
        "same_id_again": (200, True),
    }
    ids = [headers["webhook-id"] for headers, _ in backend.received]
    assert ids[3] == ids[4]
    assert len(set(ids)) == 4


@pytest.mark.parametrize(
    ("mode", "failed"),
    [
        ("anything", {"wrong_key", "time_outside_five_minutes", "another_operation"}),
        ("forgets", {"same_id_again"}),
    ],
)
def test_refused_fails_where_the_app_does_not_refuse(
    root: Path, serve: Any, mode: str, failed: set[str]
) -> None:
    document, _ = run(
        *SEND, "--app", serve(mode).origin, "--expect", "refused", exit_code=1
    )

    assert {name for name, (_, right) in cases(document).items() if not right} == failed
    assert {each["code"] for each in document["refusals"]} == {
        codes.APPS_TRY_UNEXPECTED
    }


def test_a_redirect_is_not_followed_and_is_not_done(root: Path, serve: Any) -> None:
    backend = serve("redirect")
    document, _ = run(*SEND, "--app", backend.origin, exit_code=1)

    assert cases(document) == {"signed": (302, False)}
    assert len(backend.received) == 1


def test_an_answer_cut_off_before_its_length_is_no_answer(
    root: Path, serve: Any
) -> None:
    backend = serve("cut_short")
    document, _ = run(*SEND, "--app", backend.origin, exit_code=1)

    [refusal] = document["refusals"]
    assert refusal["code"] == codes.APPS_NOT_ANSWERING


@pytest.mark.parametrize("mode", CUT)
def test_an_answer_cut_off_inside_its_headers_is_no_answer(
    root: Path, serve: Any, mode: str
) -> None:
    backend = serve(mode)
    document, _ = run(*SEND, "--app", backend.origin, exit_code=1)

    [refusal] = document["refusals"]
    assert refusal["code"] == codes.APPS_NOT_ANSWERING
    assert len(backend.received) == 1


def test_an_app_that_trickles_is_cut_off_at_one_deadline(
    root: Path, serve: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(try_operation, "_SECONDS", 0.3)
    backend = serve("trickles")
    document, _ = run(*SEND, "--app", backend.origin, exit_code=1)

    [refusal] = document["refusals"]
    assert refusal["code"] == codes.APPS_NOT_ANSWERING
    assert "TimeoutError" in refusal["rule"]


def test_no_output_holds_the_key_or_a_signature(root: Path, serve: Any) -> None:
    backend = serve("echo")
    _, output = run(*SEND, "--app", backend.origin)

    [(headers, _)] = backend.received
    signature = headers["webhook-signature"].removeprefix("v1,")
    assert "[redacted]" in output
    assert PLAIN.rstrip("=") not in output
    assert signature.rstrip("=") not in output


def test_the_environment_proxy_is_not_used(
    root: Path, serve: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("HTTP_PROXY", "http_proxy", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://192.0.2.1:9")

    document, _ = run(*SEND, "--app", serve().origin)

    assert cases(document) == {"signed": (200, True)}


@pytest.fixture
def nothing_is_sent(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse_to_send(*_: object) -> None:
        raise AssertionError("sent")

    monkeypatch.setattr(try_operation, "post", refuse_to_send)


@pytest.mark.parametrize(
    "address",
    [
        "https://purchasing.example.com",
        "http://192.0.2.1:5174",
        "http://localhost.example.com:5174",
        "http://127.0.0.1.example.com",
        "http://purchasing.localhost.example.com:5174",
        "http://localhost@192.0.2.1",
        "http://localhost:5174/path",
        "https://localhost:5174",
    ],
)
def test_an_address_that_is_not_this_machine_is_refused(
    root: Path, nothing_is_sent: None, address: str
) -> None:
    document, _ = run(*SEND, "--app", address, exit_code=1)

    assert document["refusals"][0]["code"] == codes.APPS_TRY_NOT_LOCAL


def test_the_files_deployed_origin_is_refused(
    root: Path, nothing_is_sent: None
) -> None:
    document, _ = run(*SEND, exit_code=1)

    assert document["refusals"][0]["code"] == codes.APPS_TRY_NOT_LOCAL


def test_a_deployed_stack_is_refused(
    root: Path, monkeypatch: pytest.MonkeyPatch, nothing_is_sent: None
) -> None:
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://metrics.example.com")

    document, _ = run(*SEND, "--app", "http://127.0.0.1:5174", exit_code=1)

    assert document["refusals"][0]["code"] == codes.APPS_TRY_NOT_LOCAL
    assert document["refusals"][0]["field"] == "PUBLIC_BASE_URL"


def test_only_the_local_key_signs(
    root: Path, monkeypatch: pytest.MonkeyPatch, nothing_is_sent: None
) -> None:
    (root / ".env.local").unlink()
    monkeypatch.setenv(NAME, KEY)

    document, output = run(*SEND, "--app", "http://127.0.0.1:5174", exit_code=1)

    assert document["refusals"][0]["code"] == codes.APPS_TRY_NO_KEY
    assert ".env.local" in document["refusals"][0]["suggestion"]
    assert PLAIN not in output


def test_a_malformed_key_is_not_repeated(root: Path, nothing_is_sent: None) -> None:
    (root / ".env.local").write_text(f"{NAME}=not-a-key-but-private\n")

    document, output = run(*SEND, "--app", "http://127.0.0.1:5174", exit_code=1)

    assert document["refusals"][0]["code"] == codes.APPS_TRY_NO_KEY
    assert "not-a-key-but-private" not in output


def test_without_an_operation_it_lists_them(root: Path, nothing_is_sent: None) -> None:
    document, _ = run("purchasing")

    listed = {each["name"]: each["command"] for each in document["operations"]}
    assert listed == {
        name: f"mb apps try purchasing {name} --object <key>"
        for name in ("receive_order", "send_order")
    }
