import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app


@pytest.mark.parametrize(
    "args",
    [[], ["--unread"], ["read-all"], ["read", "00000000-0000-4000-8000-000000000001"]],
)
def test_inbox_uses_person_remote_authorization(args: list[str]) -> None:
    reply = CliRunner().invoke(
        app, ["inbox", *args, "--url", "https://metrics.example.com", "--json"]
    )
    assert reply.exit_code == 1
    assert json.loads(reply.stdout)["refusals"][0]["code"] == "auth.missing"


@pytest.mark.parametrize(
    "args,method,path,payload",
    [
        (
            ["--unread"],
            "GET",
            "/api/v1/me/notifications?unread=true",
            {"notifications": [], "unread_count": 2, "next_cursor": None},
        ),
        (
            ["--rule", "net_sales_down", "--period", "2026-11-01"],
            "GET",
            "/api/v1/me/notifications?unread=false&rule=net_sales_down&period=2026-11-01",
            {"notifications": [], "unread_count": 0, "next_cursor": None},
        ),
        (["read-all"], "POST", "/api/v1/me/notifications/read", {"read": True}),
        (
            ["read", "00000000-0000-4000-8000-000000000001"],
            "POST",
            "/api/v1/me/notifications/00000000-0000-4000-8000-000000000001/read",
            {"read": True},
        ),
    ],
)
def test_inbox_round_trips_through_the_remote_harness(
    args: list[str], method: str, path: str, payload: dict[str, object]
) -> None:
    import secrets
    from http.server import BaseHTTPRequestHandler

    from transport_security_test import listener, send

    from metrics_book.remote.store import LoginToken, write_login

    requests: list[tuple[str, str]] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        requests.append((request.command, request.path))
        send(request, json.dumps(payload).encode())

    with listener(respond) as origin:
        write_login(
            origin,
            LoginToken(
                secrets.token_urlsafe(32),
                secrets.token_urlsafe(32),
                4_000_000_000,
                "metrics:read",
            ),
        )
        result = CliRunner().invoke(app, ["inbox", *args, "--url", origin, "--json"])
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["data"] == payload
    assert requests == [(method, path)]
