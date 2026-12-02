import json
import secrets
import socket
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import service_account_keys
from metrics_book.remote.key_material import read_private_key


@contextmanager
def listener(mode: str, monkeypatch: pytest.MonkeyPatch) -> Iterator[list[object]]:
    requests: list[object] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            if mode == "loss":
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            if mode == "success" and not (Path.home() / "new.json").is_file():
                self.send_error(500)
                return
            if mode == "gone":
                (Path.home() / "new.json").unlink()
            if mode == "moved":
                (Path.home() / "keys").rename(Path.home() / "moved_keys")
                (Path.home() / "keys").symlink_to(Path.home() / "protected")
            status = (
                403 if mode in ("refusal", "gone", "moved", "private_echo") else 201
            )
            reply = (
                {
                    "error": "forbidden",
                    "message": "refused",
                    "field": "name",
                    "value": "robot",
                    "rule": "admin person required",
                    "suggestion": "Use a person with admin.",
                }
                if status == 403
                else {
                    "kid": body["kid"],
                    "alg": "EdDSA",
                    "created_at": "2026-10-28T00:00:00Z",
                    "expires_at": "2027-01-26T00:00:00Z",
                }
            )
            if mode == "private_echo":
                scalar = str(
                    read_private_key(Path.home() / "new.json").private_jwk["d"]
                )
                encoded = "".join(f"%{ord(char):02x}" for char in scalar)
                requests.append([scalar, encoded])
                reply.update(value=encoded, rule=f"upload {encoded}", suggestion=scalar)
            if mode == "unsafe_reply":
                reply["d"] = "untrusted private member"
            if mode == "hostile":
                reply["created_at"] = "\x1b[31mdate\u202e\\x"
            payload = json.dumps(reply).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_DELETE(self) -> None:
            requests.append(self.command)
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize("mode", ["refusal", "gone", "moved"])
def test_definite_refusal_removes_only_new_file(
    mode: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = Path.home() / "new.json"
    if mode == "moved":
        path = Path.home() / "keys/new.json"
        protected = Path.home() / "protected"
        protected.mkdir()
        (protected / "new.json").write_text("untouched")
    existing = Path.home() / "existing.json"
    existing.write_text("untouched")
    with (
        listener(mode, monkeypatch) as requests,
        pytest.raises(RefusalError) as raised,
    ):
        service_account_keys.create_key(
            "robot", url=None, private_key_file=path, dry_run=False
        )
    assert len(requests) == 1
    if mode == "moved":
        assert not (Path.home() / "moved_keys/new.json").exists()
        assert (Path.home() / "protected/new.json").read_text() == "untouched"
    else:
        assert not path.exists()
    assert existing.read_text() == "untouched"
    assert raised.value.refusals[0].suggestion == "Use a person with admin."
    assert raised.value.details["api_error"] == "forbidden"


@pytest.mark.parametrize("mode", ["loss", "unsafe_reply"])
def test_uncertain_upload_keeps_private_file(
    mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = Path.home() / "new.json"
    with listener(mode, monkeypatch) as requests:
        result = CliRunner().invoke(
            app, ["sa", "keygen", "robot", "--private-key-file", str(path), "--json"]
        )
    document = json.loads(result.stdout)
    assert result.exit_code == 1
    assert len(requests) == 1
    key = read_private_key(path)
    assert document["refusals"][0]["code"] == codes.AUTH_WRITE_UNCERTAIN
    assert document["data"] == {
        "account": "robot",
        "kid": key.kid,
        "private_key_file": str(path),
    }
    suggestion = document["refusals"][0]["suggestion"]
    assert "mb connections list" in suggestion
    assert f"mb sa revoke robot --kid {key.kid}" in suggestion
    leaked = key.private_jwk["d"] in result.stdout + result.stderr
    assert not leaked
    assert document["changed"] == [str(path)]


def test_saved_before_upload_and_safe_success(monkeypatch: pytest.MonkeyPatch) -> None:
    path = Path.home() / "new.json"
    with listener("success", monkeypatch) as requests:
        result = service_account_keys.create_key(
            "robot", url=None, private_key_file=path, dry_run=False
        )
    key = read_private_key(path)
    uploaded_only_public = requests == [key.public_jwk]
    assert uploaded_only_public
    assert path.stat().st_mode & 0o777 == 0o600
    assert result.changed == (str(path),)
    assert result.details["data"] == {
        "account": "robot",
        "client_id": "sa:robot",
        "kid": key.kid,
        "algorithm": "EdDSA",
        "created_at": "2026-10-28T00:00:00Z",
        "expires_at": "2027-01-26T00:00:00Z",
        "private_key_file": str(path),
    }
    assert result.details["changes"][0]["operation"] == "add_service_account_key"
    leaked = key.private_jwk["d"] in json.dumps(result.document("sa keygen"))
    assert not leaked


def test_existing_file_is_never_overwritten(monkeypatch: pytest.MonkeyPatch) -> None:
    path = Path.home() / "existing.json"
    path.write_text("untouched")
    with listener("success", monkeypatch) as requests, pytest.raises(RefusalError):
        service_account_keys.create_key(
            "robot", url=None, private_key_file=path, dry_run=False
        )
    assert requests == []
    assert path.read_text() == "untouched"


def test_missing_credentials_remove_generated_private_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_URL", "http://127.0.0.1:1")
    path = Path.home() / "new.json"
    with pytest.raises(RefusalError) as raised:
        service_account_keys.create_key(
            "robot", url=None, private_key_file=path, dry_run=False
        )
    assert raised.value.refusals[0].code == codes.AUTH_MISSING
    assert not path.exists()


@pytest.mark.parametrize("command", ["keygen", "revoke"])
def test_dry_run_has_no_side_effects(
    command: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("dry-run attempted key generation or credential resolution")

    monkeypatch.setattr(service_account_keys, "generate_key", forbidden)
    with listener("success", monkeypatch) as requests:
        monkeypatch.setenv("MB_API_KEY", "")
        argv = ["sa", command, "robot", "--dry-run", "--json"]
        if command == "revoke":
            argv += ["--kid", "example_kid"]
        result = CliRunner().invoke(app, argv)
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["dry_run"] is True
    assert document["authorization_checked"] is False
    assert "not checked" in document["notice"]
    assert requests == []
    assert not (Path.home() / ".config").exists()
    assert "robot" in document["diff"]
    assert ("<new-thumbprint>" if command == "keygen" else "example_kid") in document[
        "diff"
    ]


def test_help_and_required_kid() -> None:
    runner = CliRunner()
    for command in ("keygen", "revoke"):
        result = runner.invoke(app, ["sa", command, "--help"])
        assert result.exit_code == 0
        assert "Example:" in result.stdout
        assert all(code in result.stdout for code in codes.REMOTE_CODES)
    result = runner.invoke(app, ["sa", "revoke", "robot", "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == codes.USAGE


@pytest.mark.parametrize("command", ["keygen", "revoke"])
def test_uncertain_text_describes_recovery(
    command: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = Path.home() / "new.json"
    argv = ["sa", command, "robot"]
    argv += (
        ["--private-key-file", str(path)]
        if command == "keygen"
        else ["--kid", "example_kid"]
    )
    with listener("loss", monkeypatch) as requests:
        result = CliRunner().invoke(app, argv)
    assert result.exit_code == 1
    assert len(requests) == 1
    assert result.stdout == ""
    assert result.stderr.index("mb connections list") < result.stderr.index(
        "mb sa revoke robot --kid"
    )
    if command == "keygen":
        assert str(path) in result.stderr
        key = read_private_key(path)
        leaked = key.private_jwk["d"] in result.stderr
        assert not leaked
    else:
        assert "again" in result.stderr
        assert "keygen" not in result.stderr
        assert "private file" not in result.stderr
        assert not path.exists()


@pytest.mark.parametrize("name", ["Robot", "../x", "a/b", "a" * 70])
@pytest.mark.parametrize("dry_run", [False, True])
@pytest.mark.parametrize("explicit_path", [False, True])
def test_invalid_account_is_refused_before_credentials(
    name: str, dry_run: bool, explicit_path: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    touched: list[object] = []

    def forbidden(*args: object, **kwargs: object) -> None:
        touched.append(args)
        raise RuntimeError("credential resolution or generation before name validation")

    monkeypatch.setattr(service_account_keys, "generate_key", forbidden)
    argv = ["sa", "keygen", name, "--json"]
    if dry_run:
        argv.append("--dry-run")
    if explicit_path:
        argv += ["--private-key-file", str(Path.home() / "new.json")]
    with listener("success", monkeypatch) as requests:
        result = CliRunner().invoke(app, argv)
    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "name"
    assert "^[a-z][a-z0-9_]{0,63}$" in refusal["rule"]
    assert touched == requests == []
    assert list(Path.home().iterdir()) == []


def test_preview_preserves_parent_path(monkeypatch: pytest.MonkeyPatch) -> None:
    home = Path.home() / "odd-new-thumbprint.json"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    result = service_account_keys.create_key(
        "robot", url="https://example.com", private_key_file=None, dry_run=True
    )
    assert str(home) in result.details["diff"]
    assert "robot-<new-thumbprint>.json" in result.details["diff"]
    assert list(home.iterdir()) == []


def test_text_escapes_hostile_reply(monkeypatch: pytest.MonkeyPatch) -> None:
    with listener("hostile", monkeypatch):
        result = CliRunner().invoke(
            app,
            [
                "sa",
                "keygen",
                "robot",
                "--private-key-file",
                str(Path.home() / "new.json"),
            ],
        )
    assert result.exit_code == 0
    assert r"created_at: \u001b[31mdate\u202e\\x" in result.stdout
    assert "\x1b" not in result.stdout
    assert "\u202e" not in result.stdout


@pytest.mark.parametrize("command", ["keygen", "revoke"])
def test_uncertain_recovery_commands_bind_the_selected_origin(
    command: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    with listener("loss", monkeypatch):
        origin = service_account_keys.resolve_origin(None)
        argv = ["sa", command, "robot", "--url", origin, "--json"]
        argv += (
            ["--private-key-file", str(Path.home() / "new.json")]
            if command == "keygen"
            else ["--kid", "example_kid"]
        )
        result = CliRunner().invoke(app, argv)
    document = json.loads(result.stdout)
    assert result.exit_code == 1
    kid = document["data"]["kid"]
    suggestion = document["refusals"][0]["suggestion"]
    assert f"mb connections list --url {origin}" in suggestion
    assert f"mb sa revoke robot --kid {kid} --url {origin}" in suggestion


@pytest.mark.parametrize("output", ["json", "text", "debug"])
def test_write_grant_upload_keeps_private_scalar_redacted(
    monkeypatch: pytest.MonkeyPatch,
    output: str,
) -> None:
    from metrics_book.remote.store import (
        LoginToken,
        WriteToken,
        login_lock,
        write_login,
        write_write_token,
    )

    with listener("private_echo", monkeypatch) as requests:
        monkeypatch.delenv("MB_API_KEY")
        origin = service_account_keys.resolve_origin(None)
        with login_lock(origin):
            write_login(
                origin,
                LoginToken(
                    secrets.token_urlsafe(),
                    secrets.token_urlsafe(),
                    9999999999,
                    "metrics:read offline_access",
                ),
            )
            write_write_token(
                origin,
                WriteToken(
                    secrets.token_urlsafe(), 9999999999, "metrics:read access:write"
                ),
                scope="access:write",
            )
        path = Path.home() / "new.json"
        if output == "debug":
            with pytest.raises(RefusalError) as caught:
                service_account_keys.create_key(
                    "robot", url=None, private_key_file=path, dry_run=False
                )
            rendered = (
                str(caught.value)
                + repr(caught.value.refusals)
                + repr(caught.value.details)
            )
        else:
            argv = ["sa", "keygen", "robot", "--private-key-file", str(path)]
            if output == "json":
                argv.append("--json")
            result = CliRunner().invoke(app, argv)
            assert result.exit_code == 1
            rendered = result.stdout + result.stderr
    assert len(requests) == 2
    reflected = requests[1]
    assert isinstance(reflected, list)
    leaked = any(value in rendered for value in reflected)
    assert not leaked
    assert "[redacted]" in rendered


@pytest.mark.parametrize(
    "command",
    [
        ["sa", "keygen"],
        ["sa", "revoke"],
        ["sa", "api-key", "create"],
        ["sa", "api-key", "revoke"],
        ["connections", "list"],
        ["connections", "revoke"],
    ],
)
def test_admin_credential_help_names_the_explicit_write_login(
    command: list[str],
) -> None:
    result = CliRunner().invoke(app, [*command, "--help"])
    assert result.exit_code == 0
    assert "mb login --scopes access:write" in " ".join(result.stdout.split())


def test_expired_read_keygen_refuses_before_generation_or_refresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.store import LoginToken, login_lock, write_login

    path = Path.home() / "new.json"
    with listener("refusal", monkeypatch) as requests:
        monkeypatch.delenv("MB_API_KEY")
        origin = service_account_keys.resolve_origin(None)
        with login_lock(origin):
            write_login(
                origin,
                LoginToken(
                    secrets.token_urlsafe(),
                    secrets.token_urlsafe(),
                    0,
                    "metrics:read offline_access",
                ),
            )
        result = CliRunner().invoke(
            app, ["sa", "keygen", "robot", "--private-key-file", str(path), "--json"]
        )
    made_request = bool(requests)
    assert not made_request
    assert not path.exists()
    assert (
        json.loads(result.stdout)["refusals"][0]["code"] == codes.ACCESS_SCOPE_REQUIRED
    )


def test_expired_read_keygen_uses_valid_write_grant_without_refresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.store import (
        LoginToken,
        WriteToken,
        login_lock,
        write_login,
        write_write_token,
    )

    path = Path.home() / "new.json"
    with listener("success", monkeypatch) as requests:
        monkeypatch.delenv("MB_API_KEY")
        origin = service_account_keys.resolve_origin(None)
        with login_lock(origin):
            write_login(
                origin,
                LoginToken(
                    secrets.token_urlsafe(),
                    secrets.token_urlsafe(),
                    0,
                    "metrics:read offline_access",
                ),
            )
            write_write_token(
                origin,
                WriteToken(
                    secrets.token_urlsafe(),
                    9999999999,
                    "metrics:read access:write",
                ),
                scope="access:write",
            )
        result = service_account_keys.create_key(
            "robot", url=None, private_key_file=path, dry_run=False
        )

    assert result.ok
    assert len(requests) == 1
    assert path.exists()
