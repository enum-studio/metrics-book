import copy
import json
import os
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import query
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote import JsonObject, JsonValue, query_display, transport
from metrics_book.remote.authentication import Credential
from metrics_book.remote.contracts import WireReply
from metrics_book.remote.query_display import query_file, query_text
from metrics_book.remote.store import LoginToken, credentials_path, write_login

AQL = "explore { measures { total_net_sales_excl_vat } }"


def answer() -> JsonObject:
    return {
        "result": {
            "fields": ["amount", "null", "empty", "boolean", "nested"],
            "records": [
                [
                    "12345678901234567890.01",
                    None,
                    "",
                    True,
                    [False, {"value": "9007199254740993"}],
                ]
            ],
        },
        "has_more": True,
        "request_id": "7c1f0a52-3a43-4c2a-9a39-5f0b8d5f2a11",
        "sql_hash": "abc123",
        "link": None,
        "timings": {"steps": [{"step": "execute", "start_ms": 0}], "end_ms": 1.25},
        "warnings": [
            {
                "code": "repeated_total",
                "message": "Total repeats",
                "field": "amount",
                "value": "12345678901234567890.01",
                "rule": "Unrelated dimension",
                "suggestion": "Drop dimension",
            }
        ],
    }


def test_query_preview_preserves_cells_and_reports_metadata() -> None:
    data = answer()
    before = copy.deepcopy(data)
    text = query_text(data)
    assert '"12345678901234567890.01" | null | "" | true | ' in text
    assert '[false,{"value":"9007199254740993"}]' in text
    for value in (
        "amount | null | empty | boolean | nested",
        "has_more: true",
        "request_id: 7c1f0a52-3a43-4c2a-9a39-5f0b8d5f2a11",
        "sql_hash: abc123",
        "link: none",
        "timings:",
        "1.25",
        "execute",
        "repeated_total",
        "Total repeats",
        "Unrelated dimension",
        "Drop dimension",
    ):
        assert value in text
    assert data == before


def test_query_preview_escapes_and_bounds_all_remote_fields() -> None:
    data = answer()
    data["link"] = "https://example.test/" + "x" * 4000 + "\x1b\u202e"
    data["sql"] = "executed SQL must never be displayed"
    data["result"] = {"fields": ["bad|\x1b\u202e"], "records": [["\n\u202e"]]}
    text = query_text(data)
    assert "[truncated; full text in --json]" in text
    assert "x" * 1001 not in text
    assert "\x1b" not in text and "\u202e" not in text
    assert r"bad\|\u001b\u202e" in text
    assert "executed SQL" not in text
    assert data["link"] is not None


@pytest.mark.parametrize(
    "options,field",
    [
        ([], "aql"),
        (["--aql", AQL, "--file", "query.aql"], "aql"),
        (["--file", "-"], "file"),
        (["--aql", ""], "aql"),
        (["--aql", " \n\t"], "aql"),
        (["--aql", "x" * 100001], "aql"),
        (["--aql", AQL, "--limit", "0"], "limit"),
        (["--aql", AQL, "--limit", "50001"], "limit"),
    ],
)
def test_query_misuse_is_one_document_before_credentials(
    options: list[str], field: str
) -> None:
    result = CliRunner().invoke(
        app, ["query", "--dataset", "sales", *options, "--json"]
    )
    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "usage" and refusal["field"] == field
    assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}
    assert refusal["suggestion"] and refusal["rule"]
    if options == ["--file", "-"]:
        assert refusal["rule"] == "stdin is not a query file."


@pytest.mark.parametrize(
    "kind",
    [
        "invalid_utf8",
        "too_large",
        "directory",
        "fifo",
        "missing",
        "blank",
        "characters",
    ],
)
def test_query_requires_a_bounded_regular_utf8_file(tmp_path: Path, kind: str) -> None:
    path = tmp_path / "query.aql"
    if kind == "directory":
        path.mkdir()
    elif kind == "fifo":
        import os

        os.mkfifo(path)
    elif kind != "missing":
        path.write_bytes(
            {
                "invalid_utf8": b"\xff",
                "too_large": b"x" * 400001,
                "blank": b" \n",
                "characters": ("ø" * 100001).encode(),
            }[kind]
        )
    result = CliRunner().invoke(
        app, ["query", "--dataset", "sales", "--file", str(path), "--json"]
    )
    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == ("aql" if kind in ("blank", "characters") else "file")
    assert refusal["suggestion"]


def test_query_help_documents_only_explicit_aql_inputs() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    command = next(
        item
        for item in json.loads(result.stdout)["commands"]
        if item["name"] == "query"
    )
    assert command["example"].startswith("mb query --dataset")
    assert {"remote.protocol", "auth.missing", "usage"} <= set(command["refusal_codes"])
    assert {name for option in command["options"] for name in option["names"]} == {
        "--dataset",
        "--aql",
        "--file",
        "--limit",
        "--page-size",
        "--sort",
        "--csv",
        "--url",
        "--json",
    }


@pytest.mark.parametrize(
    "failure", ["timeout", "response_cap", "aql_utf8", "dataset_utf8"]
)
def test_query_never_replays_or_shortens_a_transport_failure(
    monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    release = threading.Event()
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            requests.append(self.path)
            self.rfile.read(int(self.headers["Content-Length"]))
            if failure == "timeout":
                release.wait(5)
            elif failure.endswith("utf8"):
                self.send_error(500)
            else:
                payload = json.dumps(
                    {**answer(), "columns": [], "link": "x" * (33 * 1024 * 1024)}
                ).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                try:
                    self.wfile.write(payload)
                except (BrokenPipeError, ConnectionResetError):
                    # The bounded reader closes the oversized reply early.
                    release.set()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_port}")
    if failure.endswith("utf8"):
        write_login(
            f"http://127.0.0.1:{server.server_port}",
            LoginToken(
                secrets.token_urlsafe(32),
                secrets.token_urlsafe(32),
                0,
                "metrics:read offline_access",
            ),
        )
    else:
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    monkeypatch.setattr(
        transport, "TIMEOUT", httpx.Timeout(0.2 if failure == "timeout" else 5)
    )
    try:
        result = CliRunner().invoke(
            app,
            [
                "query",
                "--dataset",
                "x\udcff" if failure == "dataset_utf8" else "sales",
                "--aql",
                "x\udcff" if failure == "aql_utf8" else AQL,
                "--url",
                f"http://127.0.0.1:{server.server_port}",
                "--json",
            ],
        )
        if failure.endswith("utf8"):
            assert requests == []
            assert result.exit_code == 2
            refusal = json.loads(result.stdout)["refusals"][0]
            assert refusal["field"] == failure.removesuffix("_utf8")
            return
        assert result.exit_code == 1
        document = json.loads(result.stdout)
        assert document["refusals"][0]["code"] == (
            "remote.network" if failure == "timeout" else "remote.protocol"
        )
        assert "data" not in document
        assert requests == ["/api/v1/query"]
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        thread.join()


def test_query_metadata_literals_are_distinct() -> None:
    cases: list[tuple[JsonValue, str]] = [
        (None, "none"),
        ("null", '"null"'),
        (True, "true"),
        ("true", '"true"'),
        ("", '""'),
    ]
    for value, rendered in cases:
        data = answer()
        data["link"] = data["has_more"] = value
        data["timings"] = {"steps": [], "end_ms": value}
        data["warnings"] = [{"value": value}]
        text = query_text(data)
        for prefix in ("link: ", "has_more: ", "timings: end_ms=", "warning.value: "):
            assert prefix + rendered in text.splitlines()


def test_query_file_dash_keeps_the_raw_argument(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    Path("-").write_text(AQL)
    with pytest.raises(RefusalError) as caught:
        query_file("-")
    assert caught.value.refusals[0].rule == "stdin is not a query file."
    assert query_file("./-") == AQL
    for argument, code in (("-", "usage"), ("./-", "remote.network")):
        result = CliRunner().invoke(
            app,
            [
                "query",
                "--dataset",
                "sales",
                "--file",
                argument,
                "--url",
                "http://127.0.0.1:9",
                "--json",
            ],
        )
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == code
        if argument == "-":
            assert refusal["rule"] == "stdin is not a query file."


def test_query_file_cannot_follow_a_link_into_the_private_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    private = credentials_path()
    private.parent.mkdir(parents=True, mode=0o700)
    private.write_text(AQL)
    link = tmp_path / "linked.aql"
    link.symlink_to(private)
    original_open = os.open

    def guarded_open(path: str | Path, flags: int) -> int:
        if Path(path).resolve() == private.resolve():
            pytest.fail("The private query file was opened.")
        return original_open(path, flags)

    monkeypatch.setattr(query_display.os, "open", guarded_open)
    with pytest.raises(RefusalError) as caught:
        query_file(str(link))
    assert caught.value.exit_code == 2
    assert caught.value.refusals[0].field == "file"
    assert "private credential directory" in caught.value.refusals[0].rule
    ordinary = tmp_path / "ordinary.aql"
    ordinary.write_text(AQL)
    link.unlink()
    link.symlink_to(ordinary)
    assert query_file(str(link)) == AQL


def test_query_body_refusal_is_not_a_traceback(monkeypatch: pytest.MonkeyPatch) -> None:
    def body_refusal(*arguments: object, **options: object) -> None:
        raise refuse(
            codes.USAGE,
            "Body rejected by contract.",
            field="body",
            suggestion="Fix the body.",
            exit_code=2,
        )

    monkeypatch.setattr(query, "validate_request", body_refusal)
    result = CliRunner().invoke(
        app, ["query", "--dataset", "sales", "--aql", AQL, "--json"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == "body"


def test_query_reports_tightened_credential_paths(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Client:
        credential = Credential(
            source="device",
            bearer="token",
            expires_at=None,
            tightened_paths=("/home/agent/.config/mb",),
        )

        def call(self, operation_id: str, **options: object) -> WireReply:
            return WireReply(
                status_code=200, data=answer(), request_id="r1", retry_after=None
            )

    monkeypatch.setattr(query, "remote_client", lambda url: Client())
    result = CliRunner().invoke(
        app, ["query", "--dataset", "sales", "--aql", AQL, "--json"]
    )
    assert result.exit_code == 0
    document = json.loads(result.stdout)
    assert document["tightened_paths"] == ["/home/agent/.config/mb"]


@pytest.mark.parametrize("alias", ["case", "firmlink"])
def test_query_file_refuses_private_directory_aliases(alias: str) -> None:
    private = credentials_path()
    private.parent.mkdir(parents=True, mode=0o700)
    private.write_text(AQL)
    candidate = (
        private.parent.parent.with_name(".CONFIG") / "MB" / private.name
        if alias == "case"
        else Path("/System/Volumes/Data") / private.relative_to("/")
    )
    if sys.platform != "darwin":
        # Other systems still exercise a real inode alias without a skipped case.
        candidate = private.parent.parent / "alias"
        candidate.symlink_to(private.parent, target_is_directory=True)
        candidate /= private.name
    assert candidate.stat() == private.stat()
    with pytest.raises(RefusalError) as caught:
        query_file(str(candidate))
    assert caught.value.exit_code == 2
    assert "private credential directory" in caught.value.refusals[0].rule


def test_stored_page_metadata_is_escaped_without_query_only_fields() -> None:
    data: JsonObject = {
        "result_id": "id\x1b\u202e",
        "total_rows": 3,
        "next_cursor": "cursor\n\u202e",
        "result": {"fields": ["value"], "records": [["1.01"]]},
        "csv_url": "https://untrusted.test/downloads/must-not-print.csv",
    }
    text = query_text(data)
    assert r"result_id: id\u001b\u202e" in text
    assert "total_rows: 3" in text
    assert r'next_cursor: "cursor\n\u202e"' in text
    assert "untrusted.test" not in text and "csv_url" not in text
