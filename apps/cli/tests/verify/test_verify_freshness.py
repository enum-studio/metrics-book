import json
import os
import threading
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from test_read_only import invoke
from test_verify_recheck import before_deploy
from typer.testing import CliRunner
from verify_support import ORIGIN, SHA, Api, Clock, Metric

from metrics_book.checks.access import _has_agent_readonly, check_root
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.contracts import WireReply
from metrics_book.verify import baseline as baseline_module
from metrics_book.verify.baseline import Baseline, read, write
from metrics_book.verify.checks import _deployment, _first_deploy, verify

NONE = "## expected_changes\nnone\n"


def months_ago(months: int) -> str:
    now = datetime.now(UTC)
    month = now.year * 12 + now.month - 1 - months
    return datetime(month // 12, month % 12 + 1, 1, tzinfo=UTC).isoformat()


def check_file(before: Baseline, tmp_path: Path, *, json_output: bool = True):
    path = tmp_path / "baseline.json"
    write(before, path)
    pr = tmp_path / "pr.md"
    pr.write_text(NONE)
    return CliRunner().invoke(
        app,
        [
            "verify",
            "--sha",
            SHA,
            "--url",
            ORIGIN,
            "--baseline",
            str(path),
            "--pr-body",
            str(pr),
            *(["--json"] if json_output else []),
        ],
    )


@pytest.mark.parametrize("age", [2, 11, 12, 13])
def test_stale_baselines_refuse_even_when_every_number_is_unchanged(
    api: Api, tmp_path: Path, age: int
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    before = replace(before_deploy(api), captured_at=months_ago(age))
    result = check_file(before, tmp_path)
    doc = json.loads(result.stdout)
    assert result.exit_code == 1
    assert doc["baseline_age_months"] == age
    assert doc["baseline_git_sha"] == before.git_sha
    refusal = doc["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "verify.baseline_unreadable",
        "baseline_age_months",
        age,
    )
    assert (
        "new baseline" in refusal["suggestion"]
        and "before the deploy" in refusal["suggestion"]
    )


@pytest.mark.parametrize("age", [0, 1])
def test_baseline_age_and_sha_are_reported_in_json_and_text(
    api: Api, tmp_path: Path, age: int
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    before = replace(before_deploy(api), captured_at=months_ago(age))
    result = check_file(before, tmp_path)
    doc = json.loads(result.stdout)
    assert result.exit_code == 0, doc
    assert (
        doc["baseline_age_months"] == age and doc["baseline_git_sha"] == before.git_sha
    )
    (tmp_path / "baseline.json").unlink()
    text = check_file(before, tmp_path, json_output=False)
    assert text.exit_code == 0
    assert before.git_sha in text.output and "calendar month" in text.output


@pytest.mark.parametrize(
    "when,allowed",
    [("2099-01-01T00:00:00+00:00", False), ("soon", True), ("too_soon", False)],
)
def test_future_capture_times_have_only_five_minutes_of_tolerance(
    api: Api, tmp_path: Path, when: str, allowed: bool
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    captured = (
        when
        if when.startswith("2099")
        else (
            datetime.now(UTC) + timedelta(seconds=240 if when == "soon" else 360)
        ).isoformat()
    )
    before = replace(before_deploy(api), captured_at=captured)
    result = check_file(before, tmp_path)
    doc = json.loads(result.stdout)
    assert (result.exit_code == 0) is allowed
    assert doc["baseline_git_sha"] == before.git_sha
    if not allowed:
        refusal = doc["refusals"][0]
        assert (refusal["code"], refusal["field"], refusal["value"]) == (
            "verify.baseline_unreadable",
            "captured_at",
            captured,
        )
        assert "new baseline" in refusal["suggestion"]
        (tmp_path / "baseline.json").unlink()
        text = check_file(before, tmp_path, json_output=False)
        assert text.exit_code == 1 and before.git_sha in text.output
        assert captured in text.output


def test_capture_refuses_a_deploy_landing_between_metric_reads(
    api: Api, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    api.git_sha = "b" * 40
    original = api.reply

    def reply(path: str, parameters: dict[str, str]):
        if path.endswith("/values"):
            api.git_sha = SHA
        return original(path, parameters)

    monkeypatch.setattr(api, "reply", reply)
    code, doc = invoke("verify-baseline", "--out", str(tmp_path / "baseline"))
    assert code == 1 and not (tmp_path / "baseline").exists()
    refusal = doc["refusals"][0]
    assert refusal["code"] == "verify.baseline_unreadable"
    assert "b" * 40 in refusal["value"] and SHA in refusal["value"]


def test_short_day_windows_are_named_as_not_compared(api: Api, tmp_path: Path) -> None:
    api.add("other", ("2026-01-01", "100"))
    api.metrics["short"] = Metric([("2026-10-01", "111", True)], ["7d", "28d"])
    before = before_deploy(api)
    # Longer than any part of the timestamps the output holds.
    moved = "987654321"
    api.metrics["short"] = Metric([("2026-10-01", moved, True)], ["7d", "28d"])
    result = check_file(before, tmp_path)
    doc = json.loads(result.stdout)
    assert result.exit_code == 0
    assert (
        "short" in doc["not_compared"]
        and "closed month" in doc["not_compared"]["short"]
    )
    assert moved not in result.stdout
    (tmp_path / "baseline.json").unlink()
    text = check_file(before, tmp_path, json_output=False)
    assert "short" in text.output and "closed month" in text.output
    (tmp_path / "baseline.json").unlink()
    api.metrics["other"] = Metric([("2026-01-01", "999", True)], ["12m"])
    result = check_file(before, tmp_path)
    doc = json.loads(result.stdout)
    assert result.exit_code == 1 and doc["compared"]["points"] == 0
    assert "short" in doc["not_compared"]


@pytest.mark.parametrize("elapsed", [0, 1])
def test_a_day_window_can_cross_a_month_without_moving_closed_values(
    api: Api, elapsed: int
) -> None:
    api.metrics["sales"] = Metric(
        [
            ("2026-08-01", "9", True),
            ("2026-09-01", "5", False),
            ("2026-10-01", "6", False),
            ("2026-11-01", "9", True),
        ],
        ["90d"],
    )
    before = replace(before_deploy(api), captured_at=months_ago(elapsed))
    api.metrics["sales"] = Metric(
        [
            ("2026-09-01", "9", True),
            ("2026-10-01", "6", False),
            ("2026-11-01", "9", True),
        ],
        ["90d"],
    )
    result = verify(api.client(), before.principal, SHA, before, frozenset(), False)
    assert result.ok, result.refusals
    assert result.details["dropped_months"] == ["sales@2026-09-01"]
    assert result.details["compared"] == {"metrics": 1, "metrics_total": 1, "points": 1}


def test_null_holes_cannot_hide_a_window_shift(api: Api) -> None:
    months = [f"2026-{m:02d}-01" for m in range(1, 13)]
    api.add("sales", *[(m, None if i < 6 else "100") for i, m in enumerate(months)])
    before = replace(before_deploy(api), captured_at=months_ago(1))
    api.add("sales", *[(m, "100") for m in months[7:]])
    result = verify(api.client(), before.principal, SHA, before, frozenset(), False)
    assert not result.ok
    assert any(refusal.code == "verify.number_moved" for refusal in result.refusals)


@pytest.mark.parametrize("sha", ["B" * 40, "b" * 7, "b" * 40 + " ", "", "HEAD"])
def test_a_saved_sha_is_exact_lowercase_hex(api: Api, tmp_path: Path, sha: str) -> None:
    api.add("sales", ("2026-01-01", "100"))
    before = replace(before_deploy(api), git_sha=sha)
    path = tmp_path / "baseline"
    write(before, path)
    with pytest.raises(RefusalError):
        read(path)


def test_a_sha256_saved_sha_is_valid(api: Api, tmp_path: Path) -> None:
    api.add("sales", ("2026-01-01", "100"))
    before = replace(before_deploy(api), git_sha="b" * 64)
    write(before, tmp_path / "baseline")
    assert read(tmp_path / "baseline").git_sha == before.git_sha


def test_a_pr_body_fifo_refuses_before_any_writer_arrives(
    api: Api, tmp_path: Path
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    write(before_deploy(api), tmp_path / "baseline")
    fifo = tmp_path / "prfifo"
    os.mkfifo(fifo, 0o600)
    results = []
    worker = threading.Thread(
        target=lambda: results.append(
            invoke(
                "verify",
                "--sha",
                SHA,
                "--baseline",
                str(tmp_path / "baseline"),
                "--pr-body",
                str(fifo),
            )
        )
    )
    worker.start()
    worker.join(60)
    blocked = worker.is_alive()
    if blocked:
        descriptor = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
        os.write(descriptor, NONE.encode())
        os.close(descriptor)
        worker.join(60)
    assert not worker.is_alive() and not blocked
    assert results[0][0] == 1
    assert results[0][1]["refusals"][0]["code"] == "verify.pr_body_unreadable"


def test_deep_json_is_a_structured_baseline_refusal(api: Api, tmp_path: Path) -> None:
    path = tmp_path / "baseline"
    path.write_text("[" * 200000)
    path.chmod(0o600)
    pr = tmp_path / "pr.md"
    pr.write_text(NONE)
    code, doc = invoke(
        "verify", "--sha", SHA, "--baseline", str(path), "--pr-body", str(pr)
    )
    assert code == 1 and doc["refusals"][0]["code"] == "verify.baseline_unreadable"


def test_an_escaped_readonly_name_still_selects_the_access_check(
    tmp_path: Path,
) -> None:
    (tmp_path / "stack.yml").write_text("format: 8\n")
    (tmp_path / "access").mkdir()
    path = tmp_path / "access/service_accounts.yml"
    path.write_text(
        '- name: "agent\\x5Freadonly"\n'
        "  owner: owner@example.com\n  roles: [admin]\n  attributes: {}\n"
        "  credential_kinds: [api_key]\n  max_key_age_days: 90\n"
    )
    assert _has_agent_readonly(path)
    assert check_root(tmp_path)[0]["code"] == "agent_readonly_writing_role"


@pytest.mark.parametrize("route", ["doctor", "check", "diff/" + SHA])
def test_operational_checks_retry_their_own_rate_limit(
    api: Api, clock: Clock, monkeypatch: pytest.MonkeyPatch, route: str
) -> None:
    original = api.reply
    api.diff = (409, "ops_no_evidence")
    refused = False

    def reply(path: str, parameters: dict[str, str]):
        nonlocal refused
        if path.endswith("/" + route) and not refused:
            refused = True
            return WireReply(429, {"error": "rate_limited"}, None, "31")
        return original(path, parameters)

    monkeypatch.setattr(api, "reply", reply)
    checks = (
        [_first_deploy(api.client(), SHA)]
        if route.startswith("diff")
        else _deployment(api.client(), SHA, False, {})
    )
    assert all(check.passed for check in checks) and 31 in clock.sleeps


def test_a_refusal_keeps_its_metric_reason(api: Api, tmp_path: Path) -> None:
    api.add("sales", ("2026-01-01", "123456.78"))
    api.refuse_values["sales"] = [(400, None)]
    code, doc = invoke("verify-baseline", "--out", str(tmp_path / "baseline"))
    assert code == 1 and "invalid_query" in doc["unanswered_reasons"]["sales"]
    assert "123456.78" not in json.dumps(doc)


@pytest.mark.parametrize("captured", ["not a date", "2026-99-01T00:00:00Z", ""])
def test_captured_at_is_validated_by_the_file_reader(
    api: Api, tmp_path: Path, captured: str
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    before = replace(before_deploy(api), captured_at=captured)
    write(before, tmp_path / "baseline")
    with pytest.raises(RefusalError):
        read(tmp_path / "baseline")


def test_a_file_planted_after_preflight_never_receives_numbers(
    api: Api, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    api.add("sales", ("2026-01-01", "123456.78"))
    before = before_deploy(api)
    original = baseline_module.check_destination

    def plant(path: Path) -> None:
        original(path)
        path.write_text("planted")
        path.chmod(0o644)

    monkeypatch.setattr(baseline_module, "check_destination", plant)
    path = tmp_path / "baseline"
    with pytest.raises(RefusalError):
        write(before, path)
    assert path.read_text() == "planted" and path.stat().st_mode & 0o777 == 0o644


def test_clock_skew_within_five_minutes_can_cross_a_calendar_boundary(
    api: Api, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.verify import checks as checks_module

    class ClockDate(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 10, 31, 23, 59, tzinfo=UTC)

    api.add("sales", ("2026-01-01", "100"))
    before = replace(before_deploy(api), captured_at="2026-11-01T00:02:00+00:00")
    monkeypatch.setattr(checks_module, "datetime", ClockDate)
    result = check_file(before, tmp_path)
    assert result.exit_code == 0, result.stdout


def test_a_fresh_refusal_keeps_its_metric_reason(api: Api, tmp_path: Path) -> None:
    api.add("sales", ("2026-01-01", "123456.78"))
    before = before_deploy(api)
    api.refuse_values["sales"] = [(400, None)]
    result = check_file(before, tmp_path)
    doc = json.loads(result.stdout)
    assert result.exit_code == 1
    assert "invalid_query" in doc["unanswered_reasons"]["sales"]
    assert "123456.78" not in result.stdout


def test_a_fifo_containing_a_valid_pr_body_is_still_refused(
    api: Api, tmp_path: Path
) -> None:
    api.add("sales", ("2026-01-01", "100"))
    write(before_deploy(api), tmp_path / "baseline")
    fifo = tmp_path / "prfifo"
    os.mkfifo(fifo, 0o600)
    reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
    try:
        writer = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
        try:
            assert os.write(writer, NONE.encode()) == len(NONE.encode())
        finally:
            os.close(writer)
        code, doc = invoke(
            "verify",
            "--sha",
            SHA,
            "--baseline",
            str(tmp_path / "baseline"),
            "--pr-body",
            str(fifo),
        )
        assert code == 1 and doc["refusals"][0]["code"] == "verify.pr_body_unreadable"
    finally:
        os.close(reader)
