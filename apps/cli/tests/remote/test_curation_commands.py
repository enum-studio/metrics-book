import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import store


@pytest.mark.parametrize("operation", ["edit", "clear"])
def test_curation_preview_is_offline_and_redacted(
    operation: str, tmp_path: Path
) -> None:
    payload = tmp_path / "home.json"
    payload.write_text(
        json.dumps(
            {
                "heading": "private heading",
                "items": [{"kind": "metric", "target_name": "private.total_sales"}],
            }
        )
    )
    before = payload.read_bytes()
    arguments = f"curation teams {operation} sales_viewer --expect-revision 0".split()
    if operation == "edit":
        arguments += ["--from", str(payload)]
    result = CliRunner().invoke(app, [*arguments, "--dry-run", "--json"])
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["authorization_checked"] is False
    assert document["applied"] is False
    assert document["changed"] == []
    assert document["changes"] and document["diff"]
    assert "private" not in result.stdout
    assert payload.read_bytes() == before
    assert not store.credentials_path().parent.exists()


def test_curation_scope_refusal_uses_selected_normalized_origin() -> None:
    result = CliRunner().invoke(
        app,
        [
            "curation",
            "teams",
            "clear",
            "missing",
            "--expect-revision",
            "0",
            "--url",
            "https://metrics.example.com/",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    assert json.loads(result.stdout)["refusals"] == [
        {
            "code": "access.scope_required",
            "field": "scope",
            "value": "",
            "rule": "curation changes require access:write",
            "suggestion": "mb login --scopes access:write --url https://metrics.example.com",
        }
    ]


@pytest.mark.parametrize("body", ["[]", "{broken", '{"role":"admin","items":[]}'])
def test_curation_payload_is_only_a_request_body(body: str, tmp_path: Path) -> None:
    payload = tmp_path / "home.json"
    payload.write_text(body)
    result = CliRunner().invoke(
        app,
        [
            "curation",
            "teams",
            "edit",
            "viewer",
            "--expect-revision",
            "0",
            "--dry-run",
            "--json",
            "--from",
            str(payload),
        ],
    )
    assert result.exit_code == 2, result.stdout
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


@pytest.mark.parametrize("people", [["--people", "ana@example.com"], ["--clear"]])
def test_alert_editors_preview_is_offline(people: list[str]) -> None:
    result = CliRunner().invoke(
        app,
        [
            "curation",
            "alert-editors",
            "set",
            "finance",
            *people,
            "--expect-revision",
            "0",
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["applied"] is False and document["authorization_checked"] is False
    assert document["diff"] and "ana@example.com" not in result.stdout
    assert not store.credentials_path().parent.exists()


def test_alert_editors_read_login_refused() -> None:
    store.write_login(
        "https://metrics.example.com",
        store.LoginToken("test-access", "test-refresh", 4_000_000_000, "metrics:read"),
    )
    result = CliRunner().invoke(
        app,
        [
            "curation",
            "alert-editors",
            "set",
            "finance",
            "--people",
            "ana@example.com",
            "--expect-revision",
            "0",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "access.scope_required"
    assert (
        refusal["suggestion"]
        == "mb login --scopes access:write --url https://metrics.example.com"
    )


@pytest.mark.parametrize("write", [False, True])
def test_alert_editors_round_trip(write: bool) -> None:
    import secrets
    from http.server import BaseHTTPRequestHandler

    from transport_security_test import listener, send

    response = (
        {
            "applied": True,
            "actor": "ana",
            "revision": "1",
            "diff": {
                "before": {"role": "finance", "revision": "0", "people": []},
                "after": {"role": "finance", "revision": "1", "people": ["ana"]},
            },
        }
        if write
        else {
            "teams": [
                {
                    "role": "finance",
                    "revision": "1",
                    "editors": [
                        {"id": "ana", "name": "Ana", "email": "ana@example.com"}
                    ],
                    "member_count": 12,
                    "declared": True,
                    "team_alert_count": 1,
                }
            ]
        }
    )
    requests = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        size = int(request.headers.get("Content-Length", "0"))
        requests.append(
            (
                request.command,
                request.path,
                json.loads(request.rfile.read(size)) if size else None,
            )
        )
        send(request, json.dumps(response).encode())

    with listener(respond) as origin:
        store.write_login(
            origin,
            store.LoginToken(
                secrets.token_urlsafe(32),
                secrets.token_urlsafe(32),
                4_000_000_000,
                "access:write" if write else "metrics:read",
            ),
        )
        if write:
            import time

            store.write_write_token(
                origin,
                store.WriteToken(
                    secrets.token_urlsafe(32),
                    int(time.time()) + 3600,
                    "metrics:read access:write",
                ),
                scope="access:write",
            )
        args = (
            [
                "set",
                "finance",
                "--people",
                "ana@example.com",
                "--people",
                "jon@example.com",
                "--expect-revision",
                "0",
            ]
            if write
            else ["list"]
        )
        result = CliRunner().invoke(
            app, ["curation", "alert-editors", *args, "--url", origin, "--json"]
        )
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["data"] == response
    if write:
        assert all(
            document[key] == response[key]
            for key in ("applied", "actor", "revision", "diff")
        )
    assert requests == [
        (
            "POST" if write else "GET",
            "/api/v1/curation/alert-editors",
            {
                "role": "finance",
                "revision": "0",
                "people": ["ana@example.com", "jon@example.com"],
            }
            if write
            else None,
        )
    ]
