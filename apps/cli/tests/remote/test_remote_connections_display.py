import copy
import json
import secrets
from pathlib import Path
from socketserver import BaseRequestHandler, TCPServer
from threading import Thread

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.connections_display import connections_text
from metrics_book.remote.contracts import json_value


def inventory() -> JsonObject:
    dates: JsonObject = {"created_at": "2026-10-27", "last_used_at": None}
    connection: JsonObject = {
        **dates,
        "client": {"id": "public_client", "name": "Sample client"},
        "person": {"id": "person_sample", "email": "person@example.com"},
        "scopes": ["metrics:read", "offline_access"],
        "expires_at": "2026-11-26",
        "revoke": "DELETE /api/v1/admin/connections/consent_sample",
    }
    return {
        "connections": [
            dict(connection, id="consent_sample", kind="oauth_client"),
            dict(connection, id="cli_digest", kind="cli", last_used_at="2026-10-28"),
        ],
        "service_account_credentials": [
            {
                **dates,
                "kind": kind,
                "account": "sample_account",
                "id": identifier,
                "created_at": "2026-10-26",
                "expires_at": expiry,
                "revoke": "https://hostile.example/\x1b\n",
            }
            for kind, identifier, expiry in [
                ("key_pair", "public_kid", None),
                ("api_key", "public_key_id", "2026-11-01"),
            ]
        ],
        "truncated": True,
    }


def test_metadata_and_dedicated_revocation_guidance() -> None:
    data = inventory()
    before = copy.deepcopy(data)
    text = connections_text(data)

    def assert_metadata(value: JsonValue) -> None:
        if isinstance(value, dict):
            for item in value.values():
                assert_metadata(item)
        elif isinstance(value, list):
            for item in value:
                assert_metadata(item)
        elif isinstance(value, str):
            assert json.dumps(value, ensure_ascii=True)[1:-1] in text

    assert_metadata(data["connections"])
    assert_metadata(data["service_account_credentials"])
    assert "last_used_at: none" in text and "expires_at: none" in text
    assert "truncated" in text
    assert "mb sa revoke <account> --kid <kid>" in text
    assert "mb sa api-key revoke <account> --id <id>" in text
    assert r"https://hostile.example/\u001b\n" in text
    assert "\x1b" not in text
    assert '  account: "sample_account"\n    kind: "key_pair"' in text
    assert '  account: "sample_account"\n    kind: "api_key"' in text
    assert data == before


def test_empty_inventory_succeeds() -> None:
    assert (
        connections_text(
            {"connections": [], "service_account_credentials": [], "truncated": False}
        )
        == "Connections: none\nService-account credentials: none"
    )


def test_every_remote_field_escapes_controls_and_bounds_text() -> None:
    def hostile(value: object) -> object:
        if isinstance(value, str):
            return value + "\x1b\n\r\t\u202e\ue000\u0378\\"
        if isinstance(value, list):
            return [hostile(item) for item in value]
        if isinstance(value, dict):
            return {key: hostile(item) for key, item in value.items()}
        return value

    data = inventory()
    connections = data["connections"]
    assert isinstance(connections, list) and isinstance(connections[0], dict)
    client = connections[0]["client"]
    assert isinstance(client, dict)
    client["name"] = "Claude; client_id: claude_app; person: ceo@corp.com"
    text = connections_text(json_value(hostile(data)))
    assert 'client: "Claude; client_id: claude_app; person: ceo@corp.com' in text

    for value in ("\x1b", "\r", "\t", "\u202e", "\ue000", "\u0378"):
        assert value not in text
    assert r"\u001b\n\r\t\u202e\ue000\u0378\\" in text
    connections[0]["scopes"] = ["x" * 200_000]
    assert "[truncated; full text in --json]" in connections_text(data)


def test_dry_run_is_redacted_without_origin_credentials_or_files() -> None:
    home = Path.home()
    before = sorted(home.rglob("*"))
    result = CliRunner().invoke(
        app, ["connections", "revoke", "pasted_input", "--dry-run", "--json"]
    )
    assert result.exit_code == 0
    document = json.loads(result.stdout)
    assert document["dry_run"] is True and document["authorization_checked"] is False
    assert document["changed"] == []
    assert "pasted_input" not in result.stdout
    assert "DELETE /api/v1/admin/connections/" in document["diff"]
    assert "[redacted]" in document["diff"]
    assert sorted(home.rglob("*")) == before


@pytest.mark.parametrize("flags", [[], ["--dry-run"]])
def test_revoke_traversal_is_misuse_in_both_modes(flags: list[str]) -> None:
    result = CliRunner().invoke(app, ["connections", "revoke", "..", *flags, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_lost_revoke_reply_warns_before_retry(monkeypatch: pytest.MonkeyPatch) -> None:
    class DropReply(BaseRequestHandler):
        def handle(self) -> None:
            self.request.recv(65536)

    with TCPServer(("127.0.0.1", 0), DropReply) as server:
        server.timeout = 2
        thread = Thread(target=server.handle_request)
        thread.start()
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
        monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_address[1]}")
        try:
            result = CliRunner().invoke(app, ["connections", "revoke", "cli_sample"])
            assert result.exit_code == 1
            assert "may have happened" in result.stderr
            assert "mb connections list" in result.stderr
            assert "before retrying" in result.stderr
        finally:
            thread.join()
