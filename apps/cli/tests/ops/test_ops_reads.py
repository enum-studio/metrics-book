import importlib
import json
from dataclasses import asdict

import pytest
import typer
from typer.testing import CliRunner

from metrics_book.output import codes
from metrics_book.output.result import emit
from metrics_book.remote.contracts import json_value
from metrics_book.remote.results import remote_result


def test_quiet_query_is_success_but_stale_transform_exits_one(
    capsys: pytest.CaptureFixture[str],
) -> None:
    render = importlib.import_module("metrics_book.ops.render")
    quiet = {
        "code": "query_window",
        "field": "queries",
        "value": None,
        "rule": "Query windows may be quiet.",
        "passed": True,
        "suggestion": "Use a wider window.",
        "evidence": "no_evidence",
    }
    stale = {
        **quiet,
        "code": "transform_freshness",
        "field": "transform",
        "value": 90000000,
        "passed": False,
        "evidence": "stale",
        "rule": "Must be <= 86400000 ms.",
        "suggestion": "Run a successful transform.",
    }
    for checks, exit_code in (
        ([quiet], 0),
        ([quiet, stale], 1),
        ([quiet, {**stale, "evidence": "failed"}], 1),
    ):
        data = {
            "as_of": "2026-10-28T12:00:00Z",
            "git_sha": "a" * 40,
            "items": [
                {
                    "kind": "budgets",
                    "name": "configuration",
                    "values": {"message": "No limits configured."},
                }
            ],
            "checks": checks,
            "next_cursor": None,
        }
        original = remote_result(data, status_code=200, request_id="recorded")
        result = render.report_result(original, fail_checks=True)
        assert result.details == original.details
        assert result.ok is (exit_code == 0)
        assert [asdict(check) for check in result.checks] == [
            {key: value for key, value in check.items() if key != "evidence"}
            for check in checks
        ]
        if exit_code:
            assert [asdict(refusal) for refusal in result.refusals] == [
                {**asdict(result.checks[1].refusal()), "code": codes.OPS_CHECK}
            ]
        else:
            assert not result.refusals
        text = render.render_report(result)
        assert "no_evidence" in text and "value=none" in text
        assert "No limits configured." in text
        if exit_code:
            assert str(checks[1]["evidence"]) in text
        else:
            assert "passed=true" not in text
        with pytest.raises(typer.Exit) as exited:
            emit("ops check", result, json_output=True, text=text)
        assert exited.value.exit_code == exit_code
        document = json.loads(capsys.readouterr().out)
        assert document["data"] == data
        assert document["ok"] is (exit_code == 0)
        assert render.report_result(original).ok


@pytest.mark.parametrize("strict", [False, True])
def test_a_secrets_report_is_printed_and_never_decides_the_exit_code(
    strict: bool,
) -> None:
    render = importlib.import_module("metrics_book.ops.render")
    external = {
        "code": "external_check",
        "field": "monitoring.external_check_url",
        "value": "https://status.example.com",
        "rule": "Recorded.",
        "passed": True,
        "suggestion": "None.",
        "evidence": "measured",
    }

    def secrets(value: int | None, evidence: str) -> list[dict[str, object]]:
        return [
            {
                **external,
                "code": "secret_report",
                "field": field,
                "value": value,
                "passed": value == 0,
                "evidence": evidence,
            }
            for field in ("secret_manifest", "secret_rotation")
        ]

    # A forged report can say anything: nothing missing, much missing, or nothing.
    for observed in (
        secrets(0, "measured"),
        secrets(41, "measured"),
        secrets(None, "missing"),
        secrets(3, "stale"),
    ):
        data = {
            "as_of": "2026-12-15T12:00:00Z",
            "git_sha": "a" * 40,
            "items": [],
            "checks": [external, *observed],
            "next_cursor": None,
        }
        original = remote_result(data, status_code=200, request_id="recorded")
        result = render.report_result(original, fail_checks=True, strict=strict)
        assert result.ok and result.refusals == ()
        assert [check.passed for check in result.checks[1:]] == [
            each["passed"] for each in observed
        ]
        text = render.render_report(result)
        assert "secret_manifest" in text and "secret_rotation" in text
        # Another check that fails beside them still does.
        failing = {**external, "code": "ops_health", "passed": False}
        assert not render.report_result(
            remote_result(
                {**data, "checks": [external, failing, *observed]},
                status_code=200,
                request_id="recorded",
            ),
            fail_checks=True,
            strict=strict,
        ).ok


def test_remote_cells_escape_controls_without_changing_json(
    capsys: pytest.CaptureFixture[str],
) -> None:
    render = importlib.import_module("metrics_book.ops.render")
    remote = 'remote\x1b[2J\n\r\t\u202e\u2028|"\\value'
    data = json_value(
        {
            "as_of": remote,
            "git_sha": remote,
            "items": [
                {
                    "kind": remote,
                    "name": remote + str(index),
                    "values": {
                        remote: remote,
                        "repo_path": remote,
                        "compiled_sql": remote,
                        "wall_ms": 123,
                        "sample_count": 7,
                        "cost_micro_usd": "900719925474099300001",
                    },
                }
                for index in range(100)
            ],
            "checks": [
                {
                    "code": remote,
                    "field": remote,
                    "value": None,
                    "rule": remote,
                    "passed": False,
                    "suggestion": remote,
                    "evidence": "failed",
                }
            ],
            "next_cursor": remote,
        }
    )
    original = json.dumps(data)
    result = render.report_result(
        remote_result(data, status_code=200), fail_checks=True
    )
    text = render.render_report(result)
    assert len(text.splitlines()) <= 40
    assert not any(char in text for char in ("\x1b", "\r", "\t", "\u202e", "\u2028"))
    assert "\\u001b" in text and "\\n" in text and "\\u202e" in text
    assert "900719925474099300001" in text
    assert "wall_ms=123" in text and "sample_count=7" in text
    assert "repo_path=" in text and "compiled_sql=" in text
    assert text.index("value0") < text.index("value1")
    assert "63 observations omitted" in text and "failed" in text
    with pytest.raises(typer.Exit) as exited:
        emit("ops doctor", result, json_output=False, complaint=text)
    assert exited.value.exit_code == 1
    assert capsys.readouterr().err.rstrip() == text
    with pytest.raises(typer.Exit):
        emit("ops doctor", result, json_output=True)
    assert json.loads(capsys.readouterr().out)["data"] == data
    assert json.dumps(result.details["data"]) == original


def test_read_help_and_sort_choices() -> None:
    from metrics_book.cli import app

    runner = CliRunner()
    for leaf in ("top", "run", "queries", "diff", "doctor", "check"):
        reply = runner.invoke(app, ["ops", leaf, "--help"])
        assert reply.exit_code == 0
        for text in ("--url", "--json", "Example:", "Refusal codes:"):
            assert text in reply.stdout
    reply = runner.invoke(app, ["ops", "top", "--sort", "combined", "--json"])
    assert reply.exit_code == 2
    assert json.loads(reply.stdout)["refusals"][0]["code"] == codes.USAGE


def test_top_shows_dropped_prune_notices_in_text_and_json(
    capsys: pytest.CaptureFixture[str],
) -> None:
    render = importlib.import_module("metrics_book.ops.render")
    dropped = {
        "code": "prune_notices_dropped",
        "field": "prune",
        "value": 7,
        "rule": "Top lists at most 100 prune notices.",
        "passed": False,
        "suggestion": "Resolve the listed prune notices and read top again.",
        "evidence": "measured",
    }
    data = {
        "as_of": "2026-10-28T12:00:00Z",
        "git_sha": "a" * 40,
        "items": [],
        "checks": [dropped],
        "next_cursor": None,
    }
    result = render.report_result(remote_result(data, status_code=200))
    text = render.render_report(result)
    assert "prune_notices_dropped" in text and "value=7" in text
    assert result.ok
    with pytest.raises(typer.Exit) as exited:
        emit("ops top", result, json_output=True)
    assert exited.value.exit_code == 0
    assert json.loads(capsys.readouterr().out)["data"]["checks"] == [dropped]
