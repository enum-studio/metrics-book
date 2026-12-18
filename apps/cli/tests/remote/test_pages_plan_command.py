"""mb pages plan shows the page read's plan and, measured, each query's times."""

import json
import secrets
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler

import pytest
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.store import LoginToken, write_login

AQL = "explore {\n  measures { m0: total_net_sales }\n}"


def plan() -> dict:
    return {
        "queries": [
            {
                "dataset": "shop",
                "aql": AQL,
                "priority": 0,
                "parts": [
                    {"block": "0.0", "part": "tile:0:current", "priority": 0},
                    {"block": "0.0", "part": "tile:0:comparison", "priority": 0},
                ],
                "sql_kept": "utc_day",
            },
            {
                "dataset": "shop",
                "aql": "explore { measures { m0: orders } }",
                "priority": 4,
                "parts": [{"block": "4.0", "part": "table", "priority": 4}],
                "sql_kept": "undated_only",
            },
        ],
        "opens": [
            {
                "block": "4.0",
                "part": "table_breakdown",
                "dataset": "shop",
                "aql": "explore { measures { opened: orders } }",
            }
        ],
        "dated_sql": {
            "kept": False,
            "code": "semantic.sql_not_kept",
            "suggestion": "Run mb check in the project.",
        },
        "refused": [
            {
                "block": "1.0",
                "part": "tile:0:current",
                "priority": 1,
                "error": {
                    "status": 403,
                    "code": "forbidden",
                    "message": "You may not read this metric.",
                },
            }
        ],
    }


def timings(compile_ms: int, end_ms: int) -> dict:
    return {
        "steps": [
            {"step": "compiling_query", "start_ms": 0},
            {"step": "connecting_to_dw", "start_ms": compile_ms},
            {"step": "executing_query", "start_ms": compile_ms},
        ],
        "end_ms": end_ms,
    }


TIMING = {
    "total_ms": 120.5,
    "warehouse_ms": 75,
    "overhead_ms": 45.5,
    "stages": {
        "warehouse": {"count": 2, "wall_ms": 75, "busy_ms": 85},
        "cerbos": {"count": 3, "wall_ms": 20, "busy_ms": 24},
    },
    "critical_path": {"warehouse": 75, "cerbos": 18, "other": 27.5},
    "spans": 7,
}


def lines(done: bool = True) -> bytes:
    rows = [
        {"block": "0.0", "part": "tile:0:current", "answer": {"result": {}}},
        {"block": "4.0", "part": "table", "answer": {"result": {}}},
    ]
    if done:
        rows.append(
            {
                "done": True,
                "queries": 2,
                "timings": [
                    {
                        "query": 0,
                        "dataset": "shop",
                        "priority": 0,
                        "timings": timings(40, 55),
                    },
                    {
                        "query": 1,
                        "dataset": "shop",
                        "priority": 4,
                        "timings": timings(30, 90),
                    },
                ],
                "timing": TIMING,
            }
        )
    else:
        rows.append(
            {
                "error": {
                    "status": 400,
                    "code": "demo_result_too_large",
                    "message": "Too large.",
                }
            }
        )
    return "".join(json.dumps(row) + "\n" for row in rows).encode()


def stream(request: BaseHTTPRequestHandler, body: bytes) -> None:
    request.send_response(200)
    request.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
    request.send_header("Content-Length", str(len(body)))
    request.end_headers()
    request.wfile.write(body)


def login(origin: str) -> None:
    write_login(
        origin,
        LoginToken(
            secrets.token_urlsafe(32),
            secrets.token_urlsafe(32),
            4_000_000_000,
            "metrics:read",
        ),
    )


def serve(
    done: bool = True,
) -> tuple[list[tuple[str, dict]], Callable[[BaseHTTPRequestHandler], None]]:
    seen: list[tuple[str, dict]] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        length = int(request.headers["Content-Length"])
        body = json.loads(request.rfile.read(length))
        seen.append((request.path, body))
        if body["plan"]:
            send(request, json.dumps(plan()).encode())
        else:
            stream(request, lines(done))

    return seen, respond


@pytest.mark.parametrize("json_output", [False, True])
def test_pages_plan_asks_for_the_plan_and_runs_nothing(json_output: bool) -> None:
    seen, respond = serve()
    with listener(respond) as origin:
        login(origin)
        result = CliRunner().invoke(
            app,
            [
                "pages",
                "plan",
                "management/overview",
                "--filter",
                "period=last_30_days",
                "--filter",
                "country=DK",
                "--filter",
                "country=SE",
                "--filter",
                "channel=",
                "--parameter",
                "P-1",
                "--url",
                origin,
                *(["--json"] if json_output else []),
            ],
        )
    assert result.exit_code == 0, result.stdout
    assert seen == [
        (
            "/api/v1/pages/management/overview/read",
            {
                "filters": {
                    "period": "last_30_days",
                    "country": ["DK", "SE"],
                    "channel": "",
                },
                "parameter": "P-1",
                "plan": True,
            },
        )
    ]
    if json_output:
        assert json.loads(result.stdout)["data"] == plan()
    else:
        assert "2 queries" in result.stdout
        assert "0. shop, priority 0, SQL kept utc_day" in result.stdout
        assert "1. shop, priority 4, SQL kept undated_only" in result.stdout
        assert "   0.0 tile:0:comparison" in result.stdout
        assert "   |   measures { m0: total_net_sales }" in result.stdout
        # Outside the two queries of the read.
        assert "When a row is opened (no screen opens one yet): shop" in result.stdout
        assert "   4.0 table_breakdown" in result.stdout
        assert "   | explore { measures { opened: orders } }" in result.stdout
        assert "Refused 1.0 tile:0:current: forbidden" in result.stdout
        assert (
            "Dated SQL is not kept (semantic.sql_not_kept): "
            "Run mb check in the project." in result.stdout
        )


def test_pages_plan_measure_adds_each_querys_compile_and_run_time() -> None:
    seen, respond = serve()
    with listener(respond) as origin:
        login(origin)
        result = CliRunner().invoke(
            app,
            ["pages", "plan", "management/overview", "--measure", "--url", origin],
        )
        measured = CliRunner().invoke(
            app,
            [
                "pages",
                "plan",
                "management/overview",
                "--measure",
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.stdout
    assert (
        "0. shop, priority 0, SQL kept utc_day, compile 40 ms, run 15 ms"
        in result.stdout
    )
    assert (
        "1. shop, priority 4, SQL kept undated_only, compile 30 ms, run 60 ms"
        in result.stdout
    )
    assert "Read 120.5 ms: warehouse 75 ms, overhead 45.5 ms" in result.stdout
    assert "   other 27.5 ms\n" in result.stdout
    assert "   cerbos 18 ms, 3 calls, 20 ms wall" in result.stdout
    assert [body["plan"] for _, body in seen] == [True, False, True, False]
    data = json.loads(measured.stdout)["data"]
    first, second = data["queries"]
    assert first["measured"] == {
        "compile_ms": 40,
        "run_ms": 15,
        "warehouse_ms": 15,
        "total_ms": 55,
        "timings": timings(40, 55),
    }
    assert second["measured"]["run_ms"] == 60
    client_ms = data["measured"].pop("client_ms")
    assert isinstance(client_ms, float) and client_ms >= 0
    assert data["measured"] == {"queries": 2, "refused_parts": 0, "timing": TIMING}


def test_pages_plan_measure_refuses_a_read_that_stopped_early() -> None:
    _, respond = serve(done=False)
    with listener(respond) as origin:
        login(origin)
        result = CliRunner().invoke(
            app,
            ["pages", "plan", "sales", "--measure", "--url", origin, "--json"],
        )
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "remote.protocol"
    assert refusal["value"] == "demo_result_too_large"


def test_pages_plan_refuses_a_reply_without_content() -> None:
    """204 answers a browser's read ahead of a click, which mb never asks for."""

    def respond(request: BaseHTTPRequestHandler) -> None:
        request.rfile.read(int(request.headers["Content-Length"]))
        assert "X-Page-Prefetch" not in request.headers
        request.send_response(204)
        request.end_headers()

    with listener(respond) as origin:
        login(origin)
        result = CliRunner().invoke(
            app, ["pages", "plan", "sales", "--url", origin, "--json"]
        )
    assert result.exit_code == 1, result.stdout
    answer = json.loads(result.stdout)
    assert answer["refusals"][0]["code"] == "remote.protocol"
    assert answer["http_status"] == 204


def test_pages_plan_passes_the_apis_refusal_through() -> None:
    refusal = {
        "error": "page.too_many_queries",
        "message": "This page needs more queries than one page read may run.",
        "field": "blocks",
        "value": 41,
        "rule": "A page read runs at most 40 queries.",
        "suggestion": "Move these blocks to a sub page: 9.0.",
    }

    def respond(request: BaseHTTPRequestHandler) -> None:
        request.rfile.read(int(request.headers["Content-Length"]))
        send(request, json.dumps(refusal).encode(), status=400)

    with listener(respond) as origin:
        login(origin)
        result = CliRunner().invoke(
            app, ["pages", "plan", "big", "--url", origin, "--json"]
        )
    assert result.exit_code == 1
    answer = json.loads(result.stdout)["refusals"][0]
    assert answer["code"] == "page.too_many_queries"
    assert answer["field"] == "blocks"
    assert answer["value"] == 41
    assert answer["rule"] == "A page read runs at most 40 queries."
    assert answer["suggestion"] == "Move these blocks to a sub page: 9.0."


@pytest.mark.parametrize("value", ["period", "=DK"])
def test_pages_plan_refuses_a_malformed_filter_before_auth(value: str) -> None:
    result = CliRunner().invoke(
        app, ["pages", "plan", "sales", "--filter", value, "--json"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_pages_plan_help_names_the_plan_and_its_refusals() -> None:
    result = CliRunner().invoke(app, ["pages", "plan", "--help"])
    assert result.exit_code == 0
    assert "--measure" in result.stdout and "--filter" in result.stdout
    assert "page.too_many_queries" in result.stdout
    assert "Example:" in result.stdout
