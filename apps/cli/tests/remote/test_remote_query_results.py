import json
import secrets
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import pytest
from transport_security_test import listener
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import query_results
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.client import ApiClient


def test_stored_result_leaves_have_agent_help() -> None:
    document = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)
    commands = {item["name"]: item for item in document["commands"]}
    for leaf in ("show", "csv"):
        name = f"query-results {leaf}"
        command = commands[name]
        assert command["example"].startswith(f"mb {name} ")
        assert {"usage", "remote.not_found", "auth.missing"} <= set(
            command["refusal_codes"]
        )
        options = {name for option in command["options"] for name in option["names"]}
        assert {"--json", "--url"} <= options
        assert (
            {"--cursor", "--sort", "--page-size"} if leaf == "show" else {"--output"}
        ) <= options


@pytest.mark.parametrize("size", ["0", "1001"])
def test_page_size_misuse_precedes_credentials(size: str) -> None:
    for arguments in (
        ["query", "--dataset", "sales", "--aql", "x"],
        ["query-results", "show", "stored"],
    ):
        result = CliRunner().invoke(app, [*arguments, "--page-size", size, "--json"])
        assert result.exit_code == 2
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == "usage"
        assert refusal["field"] == "page_size"
        assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}


def test_csv_existing_destination_refuses_before_credentials(tmp_path: Path) -> None:
    path = tmp_path / "result.csv"
    path.write_bytes(b"keep")
    for arguments in (
        ["query", "--dataset", "sales", "--aql", "x", "--csv", str(path)],
        ["query-results", "csv", "stored", "--output", str(path)],
    ):
        result = CliRunner().invoke(app, [*arguments, "--json"])
        assert result.exit_code == 1
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == "filesystem.error"
        assert refusal["value"] == str(path)
        assert "Choose a new path or remove" in refusal["suggestion"]
        assert path.read_bytes() == b"keep"


def test_csv_url_is_neither_printed_nor_followed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import secrets

    from transport_security_test import listener, send

    from metrics_book.remote.contracts import WireReply
    from metrics_book.remote.query_results import page_result

    sent = []
    data = {
        "result_id": "stored",
        "total_rows": 0,
        "next_cursor": None,
        "columns": [],
        "sql_hash": "hash",
        "result": {"fields": [], "records": []},
        "has_more": False,
        "timings": {"steps": [], "end_ms": 0},
        "link": None,
        "warnings": [],
    }

    def reply(request: BaseHTTPRequestHandler) -> None:
        sent.append(request.path)
        send(request, json.dumps(data).encode())

    with listener(reply) as origin:
        link = origin + "/downloads/result.csv"
        data["csv_url"] = link
        document = page_result(WireReply(200, data, None, None), None).document("query")
        assert "csv_url" not in json.dumps(document) and link not in json.dumps(
            document
        )
        monkeypatch.setenv("MB_URL", origin)
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
        result = CliRunner().invoke(
            app, ["query", "--dataset", "sales", "--aql", "x", "--json"]
        )
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "remote.protocol"
    assert link not in result.stdout
    assert sent == ["/api/v1/query"]


def test_csv_invalid_saved_bearer_is_a_usage_document(tmp_path: Path) -> None:
    from metrics_book.remote.store import LoginToken, write_login

    url = "http://127.0.0.1:9"
    write_login(
        url,
        LoginToken(
            "invalid\nheader", "synthetic_refresh", 4_000_000_000, "metrics:read"
        ),
    )
    result = CliRunner().invoke(
        app,
        [
            "query-results",
            "csv",
            "stored",
            "--output",
            str(tmp_path / "out.csv"),
            "--url",
            url,
            "--json",
        ],
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == "bearer"


def test_csv_publication_refuses_a_planted_symlink(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    from transport_security_test import listener

    from metrics_book.output.refusal import RefusalError
    from metrics_book.remote.authentication import Credential
    from metrics_book.remote.client import ApiClient
    from metrics_book.remote.query_results import csv_destination, download_csv

    output, planted = tmp_path / "out.csv", tmp_path / "planted"
    planted.write_bytes(b"outside")

    def csv_reply(request: BaseHTTPRequestHandler) -> None:
        request.send_response(200)
        request.send_header("Content-Type", "text/csv")
        request.end_headers()
        request.wfile.write(b"value\r\n1\r\n")

    sync = os.fsync

    def plant(descriptor: int) -> None:
        sync(descriptor)
        temporary = next(tmp_path.glob(".out.csv.*"))
        temporary.unlink()
        temporary.symlink_to(planted)

    monkeypatch.setattr(os, "fsync", plant)
    with listener(csv_reply) as origin:
        client = ApiClient(origin)
        client.credential = Credential("api_key", "synthetic", None)
        with csv_destination(output) as target, pytest.raises(RefusalError):
            download_csv(client, "stored", output, target)
    assert not output.exists() and not output.is_symlink()
    assert planted.read_bytes() == b"outside"


@pytest.mark.parametrize("leaf", ["stored", "query"])
@pytest.mark.parametrize("interrupt", ["sigterm", "ctrl_c", "unauthenticated"])
def test_csv_interrupt_cleans_temporary_and_emits_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, interrupt: str, leaf: str
) -> None:
    import os
    import secrets
    import signal

    from test_remote_contracts import ANSWERS
    from transport_security_test import listener, send

    def stopped(descriptor: int) -> None:
        if interrupt == "sigterm":
            os.kill(os.getpid(), signal.SIGTERM)
        else:
            raise KeyboardInterrupt

    monkeypatch.setattr(os, "fsync", stopped)
    output = tmp_path / "out.csv"

    def csv_reply(request: BaseHTTPRequestHandler) -> None:
        if request.command == "POST":
            return send(request, json.dumps(ANSWERS["query"]).encode())
        if interrupt == "unauthenticated":
            return send(request, b"{}", status=401)
        request.send_response(200)
        request.send_header("Content-Type", "text/csv")
        request.end_headers()
        request.wfile.write(b"value\r\n1\r\n")

    before = list(tmp_path.iterdir())
    previous = signal.getsignal(signal.SIGTERM)
    with listener(csv_reply) as origin:
        monkeypatch.setenv("MB_URL", origin)
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
        result = CliRunner().invoke(
            app,
            (
                ["query", "--dataset", "sales", "--aql", "x", "--csv"]
                if leaf == "query"
                else ["query-results", "csv", "stored", "--output"]
            )
            + [str(output), "--url", origin, "--json"],
        )
    assert result.exit_code == 1
    document = json.loads(result.stdout)
    refusal = document["refusals"][0]
    assert refusal["code"] == (
        "remote.unauthenticated" if interrupt == "unauthenticated" else "remote.network"
    )
    if interrupt == "unauthenticated":
        assert refusal["suggestion"] == f"Fix MB_API_KEY for {origin} or unset it."
    if leaf == "query":
        assert document["result_id"] == "stored"
        assert "csv_url" not in document["data"]
        assert document["data"] == {
            key: value for key, value in ANSWERS["query"].items() if key != "csv_url"
        }
    assert list(tmp_path.iterdir()) == before
    assert signal.getsignal(signal.SIGTERM) == previous


def test_csv_dash_is_usage() -> None:
    result = CliRunner().invoke(
        app, ["query-results", "csv", "stored", "--output", "-", "--json"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_csv_usage_and_stdout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    sent = []

    def reply(request: BaseHTTPRequestHandler) -> None:
        sent.append(request.path)
        request.send_response(200)
        request.send_header("Content-Type", request.headers["Accept"])
        request.end_headers()
        request.wfile.write(b"{}")

    def broken(*args: object, **kwargs: object) -> None:
        raise BrokenPipeError

    options = ["--output", str(tmp_path / "out.csv"), "--json"]
    before = list(tmp_path.iterdir())
    with listener(reply) as origin:
        monkeypatch.setenv("MB_URL", origin)
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
        argv = ["query-results", "csv", origin + "/download.csv"]
        result = CliRunner().invoke(app, [*argv, *options])
        refusal = json.loads(result.stdout)["refusals"][0]
        assert (result.exit_code, refusal["code"]) == (2, "usage")
        client = ApiClient(origin)
        with pytest.raises(RefusalError) as caught:
            client.call("download_query_result", path_parameters={"id": "stored"})
        assert caught.value.exit_code == 2 and caught.value.refusals[0].code == "usage"
        assert sent == [] and list(tmp_path.iterdir()) == before
        monkeypatch.setattr(query_results, "emit", broken)
        argv[2] = "stored"
        result = CliRunner().invoke(app, [*argv, *options])
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["rule"] == "the operating system allows the read or write"
        assert (tmp_path / "out.csv").exists()
