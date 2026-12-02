import json
import secrets
from http.server import BaseHTTPRequestHandler

import pytest
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.store import LoginToken, write_login


@pytest.mark.parametrize(
    "args,method,payload",
    [
        (
            ["sql"],
            "GET",
            {"raw_code": "{{ ref('orders') }}", "compiled_code": "select 1"},
        ),
        (
            ["sql", "--compiled"],
            "GET",
            {"raw_code": "raw", "compiled_code": "select 1"},
        ),
        (
            ["preview"],
            "GET",
            {
                "columns": ["qty"],
                "rows": [[0], [None]],
                "captured_at": "2026-11-26T12:00:00Z",
            },
        ),
        (["profile", "--request"], "POST", {"pending": True}),
    ],
)
def test_model_commands_use_the_published_catalog(
    args: list[str], method: str, payload: dict[str, object]
) -> None:
    requests: list[tuple[str, str]] = []
    if args[0] == "sql":
        payload = {**payload, "name": "orders", "git_sha": "abcd"}

    def respond(request: BaseHTTPRequestHandler) -> None:
        requests.append((request.command, request.path))
        send(request, json.dumps(payload).encode(), 202 if method == "POST" else 200)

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
        result = CliRunner().invoke(
            app, ["model", args[0], "orders", *args[1:], "--url", origin, "--json"]
        )
    assert result.exit_code == 0, result.stdout
    data = json.loads(result.stdout)["data"]
    if args[0] == "sql":
        key = "compiled_code" if "--compiled" in args else "raw_code"
        assert data["sql"] == payload[key]
    else:
        assert data == payload
    assert requests == [(method, "/api/v1/catalog/models/orders/" + args[0])]
