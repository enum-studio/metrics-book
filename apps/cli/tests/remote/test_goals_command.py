"""Goals reads preserve the API's decimals, visibility and repeated splits."""

import json
import secrets
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit

import pytest
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.store import LoginToken, write_login


def goal(key: str, children: list[dict] | None = None) -> dict:
    return {
        "metric": {
            "key": f"shop.{key}",
            "dataset": "shop",
            "name": key,
            "label": key.title(),
            "unit": "money",
            "format": "#,##0.00",
            "direction": "higher_is_better",
            "owner": None,
        },
        "target": {"kind": "budget", "level": None, "change": None},
        "so_far": "9007199254740993.01",
        "target_to_date": "10000000000000000",
        "full_target": "20000000000000000",
        "pace": "0.900719925474099301",
        "gap": "-992992545259006.99",
        "landing": "18014398509481986.02",
        "last_year": None,
        "status": "off_track",
        "split": None,
        # The real answer always says whether the goal could be read in full.
        "unavailable": False,
        "children": children or [],
    }


def answer() -> dict:
    return {
        "plan": {
            "key": "company",
            "year": 2026,
            "title": "Plan",
            "objective": "Grow",
            "file": "goals/2026.yml",
            "target_gap": "percent",
            "split_sort": None,
        },
        "sort": None,
        "plans": [
            {"key": "company", "title": "Plan", "root": "shop.sales", "yours": False}
        ],
        "period": {
            "key": "2026-Q4",
            "start": "2026-10-01",
            "end": "2026-12-31",
            "through": "2026-11-29",
        },
        "status_rules": {
            "at_risk": "0.98",
            "off_track": "0.93",
            "band": {"on_track": "0.03", "at_risk": "0.08"},
        },
        "summary": {
            "goals": 2,
            "on_track": 0,
            "at_risk": 0,
            "off_track": 2,
            "no_status": 0,
        },
        "tree": [goal("sales", [goal("orders")])],
        "guardrails": [],
        "splits": [
            {
                "metric": "shop.sales",
                "dimension": "country",
                "budgeted": False,
                "unavailable": False,
                "rows": [
                    {
                        "value": "DK",
                        "so_far": "9007199254740993.01",
                        "last_year": None,
                        "target_to_date": None,
                        "full_target": None,
                        "pace": None,
                        "gap": None,
                        "landing": None,
                        "status": None,
                    }
                ],
            }
        ],
        "left_out": 1,
        "csv_url": "/api/v1/goals?format=csv",
    }


@pytest.mark.parametrize("json_output", [False, True])
def test_goals_show_sends_each_split_and_keeps_exact_numbers(json_output: bool) -> None:
    seen = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        parts = urlsplit(request.path)
        assert parts.path == "/api/v1/goals"
        seen.append(parse_qs(parts.query))
        send(request, json.dumps(answer()).encode())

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
        arguments = [
            "goals",
            "show",
            "--year",
            "2026",
            "--plan",
            "company",
            "--period",
            "2026-Q4",
            "--split",
            "shop.sales=country",
            "--split",
            "shop.orders=channel",
            "--url",
            origin,
        ]
        result = CliRunner().invoke(
            app, [*arguments, *(["--json"] if json_output else [])]
        )
    assert result.exit_code == 0, result.stdout
    assert seen == [
        {
            "year": ["2026"],
            "plan": ["company"],
            "period": ["2026-Q4"],
            "split": ["shop.sales:country", "shop.orders:channel"],
        }
    ]
    if json_output:
        assert json.loads(result.stdout)["data"] == answer()
    else:
        assert "9007199254740993.01" in result.stdout
        assert "  Orders:" in result.stdout
        assert "2026-Q4, through 2026-11-29" in result.stdout
        assert "shop.sales by country: No budget at this level" in result.stdout
        assert "  DK: 9007199254740993.01" in result.stdout
        assert (
            "1 goal is left out because you cannot read their metrics." in result.stdout
        )


@pytest.mark.parametrize(
    ("arguments", "shows", "hides"),
    [
        ([], "pace 0.900719925474099301", "gap -992992545259006.99"),
        (["--gap", "absolute"], "gap -992992545259006.99", "pace 0.9007"),
    ],
)
def test_goals_show_text_reads_the_gap_the_plan_or_the_flag_chooses(
    arguments: list[str], shows: str, hides: str
) -> None:
    def respond(request: BaseHTTPRequestHandler) -> None:
        send(request, json.dumps(answer()).encode())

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
        result = CliRunner().invoke(app, ["goals", "show", "--url", origin, *arguments])
    assert result.exit_code == 0, result.stdout
    assert shows in result.stdout
    assert hides not in result.stdout


def test_goals_show_refuses_an_api_reply_that_sends_no_gap() -> None:
    older = answer()
    plan = older["plan"]
    assert isinstance(plan, dict)
    del plan["target_gap"]

    def strip(nodes: list) -> None:
        for node in nodes:
            del node["gap"]
            strip(node["children"])

    strip(older["tree"])
    strip(older["guardrails"])
    for split in older["splits"]:
        for row in split["rows"]:
            del row["gap"]

    def respond(request: BaseHTTPRequestHandler) -> None:
        send(request, json.dumps(older).encode())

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
        result = CliRunner().invoke(app, ["goals", "show", "--url", origin, "--json"])
    # The wire contract now carries the gap, so an older API's reply is refused
    # with the version suggestion, never a KeyError.
    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"]) == ("remote.protocol", "response")
    assert "versions" in refusal["suggestion"]
    assert not isinstance(result.exception, KeyError)


def _login(origin: str) -> None:
    write_login(
        origin,
        LoginToken(
            secrets.token_urlsafe(32),
            secrets.token_urlsafe(32),
            4_000_000_000,
            "metrics:read",
        ),
    )


@pytest.mark.parametrize(
    ("arguments", "sent"),
    [
        (["--sort", "so_far"], {"sort": ["so_far"], "direction": ["asc"]}),
        (
            ["--sort", "progress", "--desc", "--gap", "absolute"],
            {"sort": ["progress"], "direction": ["desc"], "gap": ["absolute"]},
        ),
        # The gap alone only changes the printing, so an API that predates
        # --sort, which refuses an unknown parameter, still answers it.
        (["--gap", "absolute"], {}),
        (["--gap", "percent", "--json"], {}),
        (
            ["--sort", "name", "--desc", "--gap", "percent"],
            {"sort": ["name"], "direction": ["desc"], "gap": ["percent"]},
        ),
        ([], {}),
    ],
)
def test_goals_show_sends_the_sort_the_flags_name(
    arguments: list[str], sent: dict[str, list[str]]
) -> None:
    seen = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        seen.append(parse_qs(urlsplit(request.path).query))
        send(request, json.dumps(answer()).encode())

    with listener(respond) as origin:
        _login(origin)
        result = CliRunner().invoke(
            app, ["goals", "show", "--url", origin, "--json", *arguments]
        )
    assert result.exit_code == 0, result.stdout
    assert seen == [sent]


@pytest.mark.parametrize(
    ("applied", "line"),
    [
        (
            {
                "by": "so_far",
                "direction": "desc",
                "gap": "percent",
                "source": "request",
            },
            "Sorted by so_far, highest first",
        ),
        (
            {
                "by": "progress",
                "direction": "asc",
                "gap": "absolute",
                "source": "request",
            },
            "Sorted by progress (absolute gap), lowest first",
        ),
        (
            {
                "by": "gap",
                "direction": "worst_first",
                "gap": "percent",
                "source": "plan",
            },
            "Sorted by gap (percent gap), furthest behind first "
            "(the plan's split_sort, splits only)",
        ),
    ],
)
def test_goals_show_says_which_order_the_rows_are_in(
    applied: dict[str, str], line: str
) -> None:
    reply = answer()
    reply["sort"] = applied

    def respond(request: BaseHTTPRequestHandler) -> None:
        send(request, json.dumps(reply).encode())

    with listener(respond) as origin:
        _login(origin)
        text = CliRunner().invoke(app, ["goals", "show", "--url", origin])
        data = CliRunner().invoke(app, ["goals", "show", "--url", origin, "--json"])
    assert line in text.stdout
    assert json.loads(data.stdout)["data"]["sort"] == applied


def test_goals_show_says_nothing_of_order_when_none_was_applied() -> None:
    def respond(request: BaseHTTPRequestHandler) -> None:
        send(request, json.dumps(answer()).encode())

    with listener(respond) as origin:
        _login(origin)
        result = CliRunner().invoke(app, ["goals", "show", "--url", origin])
    assert "Sorted by" not in result.stdout


def test_goals_show_refuses_an_unknown_sort_before_auth() -> None:
    result = CliRunner().invoke(app, ["goals", "show", "--sort", "gap", "--json"])
    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "usage",
        "sort",
        "gap",
    )
    assert "so_far, target, progress, landing, name" in refusal["suggestion"]


def test_goals_show_refuses_desc_without_a_sort_before_auth() -> None:
    result = CliRunner().invoke(app, ["goals", "show", "--desc", "--json"])
    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"]) == ("usage", "desc")
    assert "--sort" in refusal["suggestion"]


def test_goals_show_refuses_an_unknown_gap_before_auth() -> None:
    result = CliRunner().invoke(app, ["goals", "show", "--gap", "points", "--json"])
    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"]) == ("usage", "gap")
    assert "absolute" in refusal["suggestion"]


@pytest.mark.parametrize(
    "split", ["sales", "sales=", "=country", "sales=country=other"]
)
def test_goals_show_refuses_a_malformed_split_before_auth(split: str) -> None:
    result = CliRunner().invoke(app, ["goals", "show", "--split", split, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_goals_show_help_names_the_remote_read() -> None:
    result = CliRunner().invoke(app, ["goals", "show", "--help"])
    assert result.exit_code == 0
    assert "--plan" in result.stdout and "--split" in result.stdout
    assert "Example:" in result.stdout
