import json
from http.server import BaseHTTPRequestHandler

import pytest
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app


@pytest.mark.parametrize(
    "args,path,payload",
    [
        (
            ["source", "list"],
            "/api/v1/catalog/sources",
            {"sources": [], "truncated": False},
        ),
        (
            ["source", "preview", "raw_sample_ecommerce.orders"],
            "/api/v1/catalog/raw-tables/raw_sample_ecommerce.orders/preview",
            {
                "columns": ["quantity"],
                "rows": [[0], [None]],
                "captured_at": "2026-11-26T12:00:00Z",
            },
        ),
        (
            ["source", "profile", "raw_sample_ecommerce.orders"],
            "/api/v1/catalog/raw-tables/raw_sample_ecommerce.orders/profile",
            {
                "status": "never",
                "profile": None,
                "can_request": False,
                "pending": False,
            },
        ),
        (
            ["sync", "catalog"],
            "/api/v1/catalog/syncs",
            {"syncs": []},
        ),
    ],
)
def test_commands_read_the_pipeline_catalog(
    args: list[str], path: str, payload: dict[str, object]
) -> None:
    requests: list[tuple[str, str, str | None]] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        requests.append(
            (request.command, request.path, request.headers["Authorization"])
        )
        send(request, json.dumps(payload).encode())

    with listener(respond) as origin:
        result = CliRunner().invoke(app, [*args, "--url", origin, "--json"])
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["data"] == payload
    assert requests == [("GET", path, None)]


def test_source_list_sends_the_period_it_is_given() -> None:
    paths: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        paths.append(request.path)
        send(request, json.dumps({"sources": [], "truncated": False}).encode())

    with listener(respond) as origin:
        asked = CliRunner().invoke(
            app,
            [
                "source",
                "list",
                "--day",
                "2026-12-17",
                "--tz",
                "Europe/Copenhagen",
                "--url",
                origin,
                "--json",
            ],
        )
        ranged = CliRunner().invoke(
            app,
            [
                *["source", "list", "--since", "2026-12-01", "--until", "2026-12-07"],
                *["--url", origin, "--json"],
            ],
        )
    assert asked.exit_code == 0, asked.stdout
    assert ranged.exit_code == 0, ranged.stdout
    assert paths == [
        "/api/v1/catalog/sources?day=2026-12-17&tz=Europe%2FCopenhagen",
        "/api/v1/catalog/sources?since=2026-12-01&until=2026-12-07",
    ]
