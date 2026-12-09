import hashlib
import json
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler
from typing import Any, cast

import pytest
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.store import LoginToken, write_login

RUN = "0b9c0000-0000-4000-8000-000000000001"
SERVED = "7f1e0000-0000-4000-8000-000000000002"
MOMENT = "2026-11-28T14:03:11.000Z"


def _result(
    status: str, run: str, failures: int | None, message: str | None
) -> dict[str, object]:
    return {
        "run_id": run,
        "status": status,
        "failures": failures,
        "message": message,
        "execution_ms": 4,
        "recorded_at": MOMENT,
    }


def _test(
    name: str, column: str | None, latest: str, served: str, full: bool
) -> dict[str, object]:
    return {
        # Below full the api hides dbt's id, which holds the test's arguments.
        "id": f"test.shop.{name}.{column}"
        if full
        else "t_" + hashlib.sha256(f"{name}.{column}".encode()).hexdigest()[:16],
        "column": column,
        "name": name,
        "namespace": None,
        "kind": "generic",
        "severity": "warn" if latest == "warn" else "error",
        "target": None,
        "arguments": {} if full else None,
        "description": None,
        "code": None,
        "latest": _result(latest, RUN, 3 if full else None, "m" if full else None),
        "served": _result(served, SERVED, 0 if full else None, None),
        "history": [{"run_id": RUN, "status": latest, "recorded_at": MOMENT}],
    }


def _payload(details: str, reason: str | None = None) -> dict[str, object]:
    full = details == "full"
    return {
        "model": "orders",
        "details": details,
        "details_reason": None if full else reason or "access",
        "latest_build": {
            "run_id": RUN,
            "finished_at": MOMENT,
            "counts": {"pass": 41, "warn": 1, "fail": 1, "error": 1, "skipped": 0},
            "report_url": None,
        },
        "served_build": {
            "run_id": SERVED,
            "published_at": "2026-11-28T13:05:40.000Z",
            "counts": {"pass": 44, "warn": 0, "fail": 0, "error": 0, "skipped": 0},
            "report_url": None,
        },
        "tests": [
            _test("unique", None, "fail", "pass", full),
            _test("not_null", "id", "warn", "warn", full),
            _test("accepted_values", "state", "error", "pass", full),
        ],
    }


@contextmanager
def _login(status: int, payload: object) -> Iterator[tuple[str, list[str]]]:
    paths: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        paths.append(request.path)
        send(request, json.dumps(payload).encode(), status)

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
        yield origin, paths


def _run(origin: str, *options: str):
    return CliRunner().invoke(
        app, ["model", "tests", "orders", *options, "--url", origin]
    )


def test_text_shows_builds_and_one_line_per_test() -> None:
    with _login(200, _payload("full")) as (origin, paths):
        result = _run(origin)
    assert result.exit_code == 0, result.output
    assert paths == ["/api/v1/catalog/models/orders/tests?history=10"]
    assert result.stdout.splitlines() == [
        "latest build 2026-11-28 14:03 UTC 0b9c0000: "
        "41 pass, 1 warn, 1 fail, 1 error, 0 skipped",
        "served build 2026-11-28 13:05 UTC 7f1e0000: "
        "44 pass, 0 warn, 0 fail, 0 error, 0 skipped",
        "model  unique  error  latest fail  served pass  3 failures",
        "id  not_null  warn  latest warn  3 failures",
        "state  accepted_values  error  latest error  served pass  3 failures",
    ]


@pytest.mark.parametrize(
    ("reason", "note"),
    [
        (
            "access",
            "Failure counts and messages need query access to every dataset "
            "behind this model.",
        ),
        (
            "no_scope",
            "Failure counts and messages are not shown for this model because "
            "its upstream datasets could not be determined.",
        ),
        (
            "anonymous",
            "Failure counts and messages are not shown on the public demo.",
        ),
    ],
)
def test_status_level_says_once_why_counts_are_held_back(
    reason: str, note: str
) -> None:
    with _login(200, _payload("status", reason)) as (origin, _):
        result = _run(origin)
    assert result.exit_code == 0, result.output
    assert result.stdout.splitlines()[2] == note
    assert result.stdout.count("Failure counts and messages") == 1
    assert "failures" not in result.stdout


def test_an_untested_model_says_no_tests_and_holds_nothing_back() -> None:
    # The API gives no details_reason when it lists no tests.
    payload = _payload("status")
    payload.update(details_reason=None, latest_build=None, served_build=None, tests=[])
    with _login(200, payload) as (origin, _):
        result = _run(origin)
    assert result.exit_code == 0, result.output
    assert result.stdout.splitlines() == [
        "latest build: none",
        "served build: none",
        "No tests.",
    ]


def test_the_run_report_command_prints_only_when_report_url_is_set() -> None:
    payload = _payload("full")
    latest = cast("dict[str, Any]", payload["latest_build"])
    latest["report_url"] = f"/api/v1/ops/runs/{RUN}"
    with _login(200, payload) as (origin, _):
        text = _run(origin)
        data = _run(origin, "--json")
    lines = text.stdout.splitlines()
    assert lines[1] == f"  mb ops run {RUN}"
    assert sum("mb ops run" in line for line in lines) == 1
    built = json.loads(data.stdout)["data"]
    assert built["latest_build"]["report_url"] == f"/api/v1/ops/runs/{RUN}"
    assert built["served_build"]["report_url"] is None


def test_a_build_with_no_results_says_none() -> None:
    payload = _payload("full")
    payload["served_build"] = None
    with _login(200, payload) as (origin, _):
        result = _run(origin)
    assert result.exit_code == 0, result.output
    assert result.stdout.splitlines()[1] == "served build: none"


def test_a_reply_off_the_contract_is_refused_not_guessed() -> None:
    payload = _payload("full")
    del payload["details_reason"]
    with _login(200, payload) as (origin, _):
        result = _run(origin, "--json")
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "remote.protocol"


def test_failing_keeps_fail_and_error_never_warn() -> None:
    with _login(200, _payload("full")) as (origin, paths):
        result = _run(origin, "--failing", "--history", "3", "--json")
    assert result.exit_code == 0, result.output
    assert paths == ["/api/v1/catalog/models/orders/tests?history=3"]
    data = json.loads(result.stdout)["data"]
    assert [t["name"] for t in data["tests"]] == ["unique", "accepted_values"]
    assert data["filter"] == {"failing": True, "history": 3}
    assert data["latest_build"]["counts"]["warn"] == 1
    assert data["served_build"]["counts"]["pass"] == 44
    assert data["details"] == "full"


def test_failing_lists_only_failures_of_the_latest_build() -> None:
    """A partial latest build that did not run a test leaves its older
    failure in history; it is not failing now."""
    older = "5a2d0000-0000-4000-8000-000000000003"
    payload = _payload("full")
    payload["latest_build"] = {
        "run_id": RUN,
        "finished_at": MOMENT,
        "counts": {"pass": 0, "warn": 0, "fail": 1, "error": 0, "skipped": 0},
        "report_url": None,
    }
    tests = payload["tests"]
    assert isinstance(tests, list)
    # The API answers latest null for a test the latest build did not run;
    # an answer whose latest is from another run is not trusted either.
    tests[1]["latest"] = None
    tests[1]["history"] = [{"run_id": older, "status": "fail", "recorded_at": MOMENT}]
    tests[2]["latest"] = _result("error", older, 3, "m")
    with _login(200, payload) as (origin, _):
        listed = _run(origin, "--failing", "--json")
        text = _run(origin, "--failing")
    assert listed.exit_code == 0, listed.output
    assert [t["name"] for t in json.loads(listed.stdout)["data"]["tests"]] == ["unique"]
    assert "accepted_values" not in text.stdout
    assert text.stdout.splitlines()[0] == (
        "latest build 2026-11-28 14:03 UTC 0b9c0000: "
        "0 pass, 0 warn, 1 fail, 0 error, 0 skipped"
    )


def test_a_build_that_passed_nothing_says_what_happened() -> None:
    payload = _payload("full")
    payload["latest_build"] = {
        "run_id": RUN,
        "finished_at": MOMENT,
        "counts": {"pass": 0, "warn": 0, "fail": 0, "error": 0, "skipped": 3},
        "report_url": None,
    }
    payload["served_build"] = {
        "run_id": SERVED,
        "published_at": "2026-11-28T13:05:40.000Z",
        "counts": {"pass": 0, "warn": 0, "fail": 0, "error": 0, "skipped": 0},
        "report_url": None,
    }
    with _login(200, payload) as (origin, _):
        result = _run(origin)
    assert result.exit_code == 0, result.output
    assert result.stdout.splitlines()[:2] == [
        "latest build 2026-11-28 14:03 UTC 0b9c0000: "
        "0 pass, 0 warn, 0 fail, 0 error, 3 skipped",
        "served build 2026-11-28 13:05 UTC 7f1e0000: ran no tests of this model",
    ]
    assert "passed" not in result.stdout


def test_a_latest_build_that_ran_no_tests_leaves_nothing_failing() -> None:
    """The API takes the latest build from build evidence, so it may have
    run none of the model's tests: zero counts and no latest result, with
    the older failure kept in history only."""
    payload = _payload("full")
    zero = {"pass": 0, "warn": 0, "fail": 0, "error": 0, "skipped": 0}
    latest, served = payload["latest_build"], payload["served_build"]
    assert isinstance(latest, dict) and isinstance(served, dict)
    latest["counts"], served["counts"] = dict(zero), dict(zero)
    tests = payload["tests"]
    assert isinstance(tests, list)
    for test in tests:
        test["latest"], test["served"] = None, None
    with _login(200, payload) as (origin, _):
        text = _run(origin)
        failing = _run(origin, "--failing")
    assert text.exit_code == 0, text.output
    assert text.stdout.splitlines()[:2] == [
        "latest build 2026-11-28 14:03 UTC 0b9c0000: ran no tests of this model",
        "served build 2026-11-28 13:05 UTC 7f1e0000: ran no tests of this model",
    ]
    assert "model  unique  error  latest none" in text.stdout
    assert failing.exit_code == 0, failing.output
    assert failing.stdout.splitlines()[-1] == "No failing tests."


def test_json_is_the_api_answer_plus_the_filter() -> None:
    payload = _payload("full")
    with _login(200, payload) as (origin, _):
        result = _run(origin, "--json")
    data = json.loads(result.stdout)["data"]
    assert data == {**payload, "filter": {"failing": False, "history": 10}}


def test_history_out_of_range_is_a_usage_error() -> None:
    with _login(200, _payload("full")) as (origin, paths):
        low = _run(origin, "--history", "-1")
        high = _run(origin, "--history", "31")
    assert (low.exit_code, high.exit_code) == (2, 2)
    assert paths == []


def test_unknown_model_is_a_refusal_with_a_stable_code() -> None:
    body = {"error": "node_not_found", "message": "No such model."}
    with _login(404, body) as (origin, _):
        result = _run(origin, "--json")
    assert result.exit_code == 1
    document = json.loads(result.stdout)
    assert document["ok"] is False
    assert document["refusals"][0]["code"] == "remote.not_found"


def test_text_shows_each_description_and_with_sql_its_code() -> None:
    payload = _payload("full")
    tests = cast("list[dict[str, Any]]", payload["tests"])
    tests[0].update(
        description="Every order appears once.\nKeys come from the shop.",
        code={
            "raw_code": "select id from {{ ref('orders') }}\ngroup by id",
            "compiled_code": None,
        },
    )
    with _login(200, payload) as (origin, _):
        plain = _run(origin)
        with_sql = _run(origin, "--sql")
    assert plain.exit_code == 0, plain.output
    assert plain.stdout.splitlines()[2:5] == [
        "model  unique  error  latest fail  served pass  3 failures",
        "    Every order appears once.",
        "    Keys come from the shop.",
    ]
    assert "ref('orders')" not in plain.stdout
    assert with_sql.exit_code == 0, with_sql.output
    assert with_sql.stdout.splitlines()[2:9] == [
        "model  unique  error  latest fail  served pass  3 failures",
        "    Every order appears once.",
        "    Keys come from the shop.",
        "    dbt code:",
        "    select id from {{ ref('orders') }}",
        "    group by id",
        "id  not_null  warn  latest warn  3 failures",
    ]
    assert "    SQL not published" in with_sql.stdout
