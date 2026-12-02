import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app


def invoke(*args: str) -> tuple[int, dict[str, object]]:
    result = CliRunner().invoke(app, ["sa", "api-key", *args, "--json"])
    return result.exit_code, json.loads(result.stdout)


@pytest.mark.parametrize("command", ["create", "revoke"])
def test_dry_run_is_offline(command: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_URL", "http://127.0.0.1:1")
    monkeypatch.setenv("MB_API_KEY", "")
    path = Path.home() / "private/token"
    flags = (
        ["--output", str(path)]
        if command == "create"
        else ["--id", "8cb8f693-8081-4caf-98cc-422f8b133a70"]
    )
    code, data = invoke(command, "robot", *flags, "--dry-run")
    assert code == 0
    assert data["dry_run"] is True and data["authorization_checked"] is False
    assert "[one-time key saved privately]" in str(data["diff"])
    assert list(Path.home().iterdir()) == []


@pytest.mark.parametrize(
    "flags",
    [
        [],
        ["--output", "-"],
        ["--output", "relative"],
        ["--output", "/unused", "--expires-in-days", "1.5"],
        ["--output", "/unused", "--expires-in-days", "0"],
        ["--output", "/unused", "--expires-in-days", "9007199254740992"],
    ],
)
def test_misuse_precedes_credentials(flags: list[str]) -> None:
    code, data = invoke("create", "robot", *flags)
    assert code == 2
    expected = "--output" if not flags else "output"
    if "--expires-in-days" in flags:
        expected = "--expires-in-days" if "1.5" in flags else "expires_in_days"
    assert data["refusals"][0]["field"] == expected
    assert list(Path.home().iterdir()) == []


@pytest.mark.parametrize("command", ["create", "revoke"])
def test_invalid_name_precedes_io(command: str) -> None:
    path = Path.home() / "token"
    flags = ["--output", str(path)] if command == "create" else ["--id", "unused"]
    code, data = invoke(command, "../invalid", *flags)
    assert code == 2
    assert data["refusals"][0]["field"] == "name"
    assert not path.exists()


@pytest.mark.parametrize("kind", ["existing", "symlink", "project", "git", "wide"])
def test_output_is_private_and_new(kind: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_URL", "http://127.0.0.1:1")
    parent = Path.home() / "private"
    parent.mkdir(mode=0o700)
    path = parent / "token"
    if kind == "existing":
        path.write_text("unchanged")
    elif kind == "symlink":
        path.symlink_to(parent / "elsewhere")
    elif kind in ("project", "git"):
        (parent / ("stack.yml" if kind == "project" else ".git")).touch()
    else:
        parent.chmod(0o755)
    code, data = invoke("create", "robot", "--output", str(path))
    assert code == 1
    assert data["refusals"][0]["code"] == "auth.storage"
    if kind == "existing":
        assert path.read_text() == "unchanged"


def test_response_loss_has_no_replay(monkeypatch: pytest.MonkeyPatch) -> None:
    import secrets

    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_POST(self) -> None:
            requests.append(self.path)
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()

        def do_DELETE(self) -> None:
            self.do_POST()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    path = Path.home() / "private/token"
    try:
        result = CliRunner().invoke(
            app,
            [
                "sa",
                "api-key",
                "revoke",
                "robot",
                "--id",
                "8cb8f693-8081-4caf-98cc-422f8b133a70",
            ],
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
    assert result.exit_code == 1 and len(requests) == 1
    assert "API-key revoke outcome" in result.stderr
    assert "mb sa api-key revoke robot --id" in result.stderr
    assert not path.exists()


@pytest.mark.parametrize("command", ["create", "revoke"])
def test_help_has_example_and_refusals(command: str) -> None:
    result = CliRunner().invoke(app, ["sa", "api-key", command, "--help"])
    assert result.exit_code == 0
    assert "Example:" in result.stdout and "auth.write_uncertain" in result.stdout
    assert "--json" in result.stdout and "--dry-run" in result.stdout


def test_revoke_requires_an_id_before_io(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_URL", "http://127.0.0.1:1")
    code, data = invoke("revoke", "robot", "--id", "not_a_uuid")
    assert code == 2
    assert data["refusals"][0]["field"] == "id"
    assert list(Path.home().iterdir()) == []


def test_all_key_commands_share_account_name_refusals() -> None:
    rules: set[str] = set()
    for leaf, flags in [
        (["sa", "keygen"], []),
        (["sa", "revoke"], ["--kid", "unused"]),
        (["sa", "api-key", "create"], ["--output", str(Path.home() / "token")]),
        (["sa", "api-key", "revoke"], ["--id", "unused"]),
    ]:
        result = CliRunner().invoke(app, [*leaf, "BadName", *flags, "--json"])
        refusal = json.loads(result.stdout)["refusals"][0]
        assert result.exit_code == 2 and refusal["field"] == "name"
        rules.add(refusal["rule"])
    assert len(rules) == 1
    assert list(Path.home().iterdir()) == []


def test_uppercase_revoke_id_is_refused_before_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_URL", "http://127.0.0.1:1")
    code, data = invoke(
        "revoke", "robot", "--id", "8CB8F693-8081-4CAF-98CC-422F8B133A70"
    )
    assert code == 2
    assert data["refusals"][0]["field"] == "id"
    assert "lowercase UUID" in data["refusals"][0]["rule"]
    assert list(Path.home().iterdir()) == []
