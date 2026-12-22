import json
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path

import pytest
from typer.testing import CliRunner
from verify_support import OLD_RUN, ORIGIN, READER, RUN, SHA, Api

from metrics_book.cli import app
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.output.result import Result
from metrics_book.verify import checks
from metrics_book.verify.baseline import Baseline, Point, capture
from metrics_book.verify.checks import same, verify

JAN = ("2026-01-01", "123.45")
FEB = ("2026-02-01", "50")


def run(
    api: Api,
    before: Baseline | None,
    expected: frozenset[str] = frozenset(),
    sha: str = SHA,
    without_host_inventory: bool = False,
) -> Result:
    return verify(api.client(), READER, sha, before, expected, without_host_inventory)


def codes(result: Result) -> list[tuple[str, str]]:
    return [(r.code, r.field) for r in result.refusals]


def detail(result: Result, key: str) -> list[object]:
    value = result.details[key]
    assert isinstance(value, list)
    return value


def baseline_of(api: Api) -> Baseline:
    original = api.git_sha
    api.git_sha = "b" * 40
    before = capture(api.client(), READER)
    api.git_sha = original
    return before


def test_an_unchanged_deployment_passes_and_counts_what_it_compared(api: Api) -> None:
    api.add("sales", JAN, FEB)
    api.add("orders", JAN)
    api.hide("quiet")
    before = baseline_of(api)
    result = run(api, before)
    assert result.ok, result.refusals
    assert result.details["compared"] == {"metrics": 2, "metrics_total": 3, "points": 3}
    assert "123.45" not in json.dumps(result.document("verify"))


def test_a_moved_number_fails_with_both_values_unless_listed(api: Api) -> None:
    api.add("net_sales", JAN)
    before = baseline_of(api)
    api.add("net_sales", ("2026-01-01", "124.45"))
    failed = run(api, before)
    assert codes(failed) == [("verify.number_moved", "net_sales@2026-01-01")]
    assert failed.refusals[0].value == "123.45 -> 124.45"
    assert "mb ops rollback" in str(failed.refusals[0].suggestion)
    listed = run(api, before, frozenset({"net_sales", "unmoved"}))
    assert listed.ok
    assert listed.details["expected_moved"] == ["net_sales"]
    assert listed.details["expected_not_moved"] == ["unmoved"]
    assert "124.45" not in json.dumps(listed.document("verify"))


@pytest.mark.parametrize(
    "old,new,equal",
    [
        ("123.45", "123.450000001", True),
        ("123.45", "123.4500001", False),
        ("1000000000.00", "1000000000.00001", True),
        ("1000000000.00", "1000000000.90", False),
        ("100000000000", "100000000050", False),
        ("100000000000", "100000000000.005", True),
        ("0", "0.0000000005", True),
        ("0", "0.00001", False),
        ("1", None, False),
        ("1", "NaN", False),
        ("1", "Infinity", False),
        ("1", "not a number", False),
    ],
)
def test_the_tolerance_covers_float_noise_and_not_money(
    old: str, new: str | None, equal: bool
) -> None:
    assert same(old, new) is equal


def test_a_non_finite_baseline_value_never_matches() -> None:
    assert same("NaN", "NaN") is False


def test_a_gone_month_counts_as_moved(api: Api) -> None:
    api.add("sales", JAN, FEB)
    before = baseline_of(api)
    api.add("sales", ("2026-01-01", None), FEB)
    assert codes(run(api, before)) == [("verify.number_moved", "sales@2026-01-01")]


def test_a_backfilled_month_needs_the_pull_request_to_say_so(api: Api) -> None:
    api.add("sales", JAN, ("2026-02-01", None), ("2026-03-01", "7"))
    before = baseline_of(api)
    api.add("sales", JAN, ("2026-02-01", "777"), ("2026-03-01", "7"))
    failed = run(api, before)
    assert codes(failed) == [("verify.number_moved", "sales@2026-02-01")]
    assert failed.refusals[0].value == "None -> 777"
    assert run(api, before, frozenset({"sales"})).ok


def test_a_month_after_the_latest_held_one_is_new(api: Api) -> None:
    api.add("sales", JAN, ("2026-02-01", "5"))
    before = baseline_of(api)
    api.add("sales", JAN, ("2026-02-01", "5"), ("2026-03-01", "9"))
    assert run(api, before).ok


def test_a_window_that_slid_drops_its_oldest_month_without_failing(api: Api) -> None:
    api.add("sales", ("2026-01-01", "4"), ("2026-02-01", "5"), ("2026-03-01", "6"))
    before = baseline_of(api)
    now = datetime.now(UTC)
    before = replace(
        before,
        captured_at=now.replace(
            year=now.year - (now.month == 1), month=(now.month - 2) % 12 + 1, day=1
        ).isoformat(),
    )
    api.add("sales", ("2026-02-01", "5"), ("2026-03-01", "6"), ("2026-04-01", "8"))
    result = run(api, before)
    assert result.ok, result.refusals
    assert result.details["dropped_months"] == ["sales@2026-01-01"]
    assert result.details["compared"] == {"metrics": 1, "metrics_total": 1, "points": 2}
    api.add("sales", ("2026-02-01", "5"), ("2026-03-01", "60"), ("2026-04-01", "8"))
    assert codes(run(api, before)) == [("verify.number_moved", "sales@2026-03-01")]


def test_a_window_that_grew_is_not_a_backfill(api: Api) -> None:
    api.add("sales", ("2026-02-01", "5"), ("2026-03-01", "6"))
    before = baseline_of(api)
    api.add("sales", ("2026-01-01", "4"), ("2026-02-01", "5"), ("2026-03-01", "6"))
    assert run(api, before).ok


def test_a_verify_that_compared_nothing_fails(api: Api) -> None:
    api.add("sales", ("2026-01-01", "4"))
    before = baseline_of(api)
    api.add("sales", ("2026-02-01", "5"), ("2026-03-01", "6"))
    result = run(api, before)
    assert ("verify.metric_unanswered", "compared") in codes(result)
    assert ("verify.number_moved", "sales@2026-01-01") in codes(result)
    assert result.details["compared"] == {"metrics": 0, "metrics_total": 1, "points": 0}


def test_a_series_appearing_or_vanishing_is_a_change(api: Api) -> None:
    api.add("sales", JAN)
    api.hide("quiet")
    before = baseline_of(api)
    api.add("quiet", ("2026-01-01", "1"))
    assert codes(run(api, before)) == [("verify.number_moved", "quiet")]
    assert run(api, before, frozenset({"quiet"})).ok
    api.add("quiet", ("2026-01-01", "1"))
    api.hide("quiet")
    api.hide("sales")
    assert codes(run(api, before)) == [
        ("verify.number_moved", "sales@2026-01-01"),
        ("verify.metric_unanswered", "compared"),
    ]


def test_every_metric_must_answer_now(api: Api) -> None:
    api.add("sales", JAN)
    api.add("gone", JAN)
    before = baseline_of(api)
    del api.metrics["gone"]
    api.add("fresh", JAN)
    api.refuse_values["fresh"] = [(403, None)]
    result = run(api, before)
    assert sorted(codes(result)) == [
        ("verify.metric_unanswered", "fresh"),
        ("verify.metric_unanswered", "gone"),
    ]
    assert result.details["new_metrics"] == ["fresh"]


def test_the_deployed_sha_must_equal_the_merged_one(api: Api) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    result = run(api, before, sha="c" * 40)
    assert codes(result) == [("verify.sha_mismatch", "git_sha")]
    assert result.refusals[0].value == SHA


def test_each_failing_doctor_check_is_reported_by_name(api: Api) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    api.failing_doctor = {"queue", "anfra"}
    assert sorted(codes(run(api, before))) == [
        ("verify.doctor", "anfra"),
        ("verify.doctor", "queue"),
    ]


def test_a_missing_doctor_check_fails(api: Api) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    api.missing_doctor = {"catalog"}
    assert codes(run(api, before)) == [("verify.doctor", "catalog")]


def test_budgets_fail_unless_there_is_no_evidence(api: Api) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    base = {"rule": "r", "suggestion": "s"}
    api.budgets = [
        {**base, "code": "transform", "field": "f", "value": 9, "passed": False,
         "evidence": "measured"},
        {**base, "code": "quiet", "field": "f", "value": None, "passed": True,
         "evidence": "no_evidence"},
    ]  # fmt: skip
    result = run(api, before)
    assert codes(result) == [("verify.budget", "transform")]
    last = detail(result, "evidence")[-1]
    assert isinstance(last, dict) and last["evidence"] == "no_evidence"


@pytest.mark.parametrize(
    "diff,first",
    [
        ((409, "ops_no_evidence"), True),
        ((409, "something_else"), False),
        ((404, "ops_no_evidence"), False),
        ((200, "ok"), False),
    ],
)
def test_first_deploy_needs_the_no_evidence_conflict(
    api: Api, diff: tuple[int, str], first: bool
) -> None:
    api.diff = diff
    result = run(api, None)
    assert result.ok is first
    assert codes(result) == (
        [] if first else [("verify.not_first_deploy", "--first-deploy")]
    )
    assert "compared" not in result.details


def test_without_host_inventory_reports_the_limit_and_passes_containers(
    api: Api,
) -> None:
    api.diff = (409, "ops_no_evidence")
    api.missing_doctor = {"containers", "crash_dumps"}
    result = run(api, None, without_host_inventory=True)
    assert result.ok, result.refusals
    assert any(
        "--without-host-inventory" in str(line) for line in detail(result, "limits")
    )
    assert {
        c.field for c in result.checks if c.value == "no_evidence" and c.passed
    } == {"containers", "crash_dumps"}
    assert not run(api, None).ok


def test_without_host_inventory_names_an_unsafe_crash_handler_the_api_saw(
    api: Api,
) -> None:
    api.diff = (409, "ops_no_evidence")
    api.missing_doctor = {"containers"}
    api.failing_doctor = {"crash_dumps"}
    api.doctor_evidence = {"crash_dumps": "failed"}
    result = run(api, None, without_host_inventory=True)
    assert result.ok, result.refusals
    (check,) = (c for c in result.checks if c.field == "crash_dumps")
    assert check.value == "bad"
    assert any("(bad)" in str(line) for line in detail(result, "limits"))
    assert not any(
        "Crash dump settings were not checked" in str(line)
        for line in detail(result, "limits")
    )
    # The flag excuses what was not checked; without it the fault refuses.
    assert not run(api, None).ok


@pytest.mark.parametrize("passed", [True, False])
def test_crash_dumps_refuse_with_the_host_fix_not_a_rollback(
    api: Api, passed: bool
) -> None:
    api.diff = (409, "ops_no_evidence")
    api.failing_doctor = set() if passed else {"crash_dumps", "containers"}
    result = run(api, None)
    assert result.ok is passed
    if passed:
        return
    refusals = {r.field: r for r in result.refusals}
    assert codes(result) == [
        ("verify.doctor", "containers"),
        ("verify.host_crash_dumps", "crash_dumps"),
    ]
    assert refusals["crash_dumps"].value == "bad"
    assert refusals["crash_dumps"].suggestion == "mb ops doctor"
    assert refusals["containers"].suggestion == checks.RECOVERY


def test_an_api_without_the_crash_dump_check_asks_for_its_upgrade(api: Api) -> None:
    api.diff = (409, "ops_no_evidence")
    api.missing_doctor = {"crash_dumps"}
    [refusal] = run(api, None).refusals
    assert (refusal.code, refusal.field) == ("verify.host_crash_dumps", "crash_dumps")
    assert "api of this core version" in refusal.suggestion


def test_the_limits_name_what_is_not_compared(api: Api) -> None:
    api.diff = (409, "ops_no_evidence")
    limits = " ".join(map(str, detail(run(api, None), "limits")))
    assert "cannot read" in limits and "before the 12" in limits


@pytest.mark.parametrize("expected,exit_code", [("none", 1), ("- net_sales: fixed", 0)])
def test_closed_number_requires_pr_declaration(
    api: Api, tmp_path: Path, expected: str, exit_code: int
) -> None:
    api.add("net_sales", JAN)
    baseline = tmp_path / "baseline.json"
    arguments = ["--url", ORIGIN, "--json"]
    api.git_sha = "b" * 40
    taken = CliRunner().invoke(
        app, ["verify-baseline", "--out", str(baseline), *arguments]
    )
    assert taken.exit_code == 0, taken.output
    api.git_sha = SHA
    api.add("net_sales", ("2026-01-01", "124.45"))
    (tmp_path / "pr.md").write_text("## expected_changes\n" + expected)
    result = CliRunner().invoke(
        app,
        [
            "verify",
            "--sha",
            SHA,
            "--baseline",
            str(baseline),
            "--pr-body",
            str(tmp_path / "pr.md"),
            *arguments,
        ],
    )
    document = json.loads(result.stdout)
    assert result.exit_code == exit_code, document
    assert document["expected_moved"] == (["net_sales"] if exit_code == 0 else [])
    assert [r["code"] for r in document["refusals"]] == (
        [] if exit_code == 0 else ["verify.number_moved"]
    )


@pytest.mark.parametrize("number", ["NaN", "Infinity", "-Infinity"])
def test_a_nonfinite_answer_fails_even_when_the_metric_is_expected(
    api: Api, number: str
) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    api.add("sales", ("2026-01-01", number))
    assert not run(api, before, frozenset({"sales"})).ok


def test_tolerance_uses_the_baseline_value() -> None:
    assert same("1000000000", "1000000000.000100000000000000001") is False


def test_backfilling_the_last_closed_null_month_is_not_a_new_period(api: Api) -> None:
    api.add("sales", JAN, ("2026-02-01", None))
    before = baseline_of(api)
    api.add("sales", JAN, ("2026-02-01", "777"))
    assert codes(run(api, before)) == [("verify.number_moved", "sales@2026-02-01")]
    assert run(api, before, frozenset({"sales"})).ok


def test_closed_periods_compare_calendar_dates_without_rewriting_capture(
    api: Api,
) -> None:
    api.add("sales", JAN, FEB)
    before = baseline_of(api)
    api.add("sales", (JAN[0] + "T00:00:00Z", JAN[1]), (FEB[0] + "T00:00:00Z", FEB[1]))
    fresh = capture(api.client(), READER)
    assert fresh.metrics["sales"].points[0].start == "2026-01-01T00:00:00Z"
    result = run(api, before)
    assert result.ok, result.refusals
    assert result.details["compared"]["points"] == 2


@pytest.mark.parametrize(
    "periods",
    [
        ["not-a-date"],
        ["2026-02-30"],
        ["2026-09-01T00:00:01Z"],
        ["2026-01-01", "2026-01-01T00:00:00Z"],
    ],
)
def test_verify_refuses_malformed_or_duplicate_calendar_periods(
    api: Api, periods: list[str]
) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    api.add("sales", *((period, "123.45") for period in periods))
    with pytest.raises(RefusalError) as failure:
        run(api, before)
    assert failure.value.refusals[0].code.startswith("verify.")
    assert failure.value.refusals[0].field == "sales.points"


@pytest.mark.parametrize(
    "periods",
    [
        ["2026-02-30"],
        ["2026-09-01T00:00:01Z"],
        ["2026-01-01", "2026-01-01T00:00:00Z"],
    ],
)
def test_verify_refuses_invalid_baseline_periods_before_comparison(
    api: Api, periods: list[str]
) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    old = before.metrics["sales"]
    before = replace(
        before,
        metrics={
            "sales": replace(
                old, points=tuple(Point(period, "123.45") for period in periods)
            )
        },
    )
    with pytest.raises(RefusalError) as failure:
        run(api, before)
    assert failure.value.refusals[0].code == "verify.baseline_unreadable"
    assert failure.value.refusals[0].field == "sales.points"


@pytest.mark.parametrize("window_field", ["window_start", "window_end"])
def test_verify_refuses_invalid_baseline_windows(api: Api, window_field: str) -> None:
    api.add("sales", JAN)
    before = baseline_of(api)
    before = replace(
        before,
        metrics={
            "sales": replace(before.metrics["sales"], **{window_field: "2026-02-30"})
        },
    )
    with pytest.raises(RefusalError) as failure:
        run(api, before)
    assert failure.value.refusals[0].code == "verify.baseline_unreadable"
    assert failure.value.refusals[0].field == f"sales.{window_field}"


@pytest.mark.parametrize("expected,exit_code", [("none", 1), ("- net_sales: undo", 0)])
def test_a_rollback_at_the_same_sha_compares_closed_months(
    api: Api, tmp_path: Path, expected: str, exit_code: int
) -> None:
    api.add("net_sales", JAN)
    baseline = tmp_path / "baseline.json"
    arguments = ["--url", ORIGIN, "--json"]
    taken = CliRunner().invoke(
        app, ["verify-baseline", "--out", str(baseline), *arguments]
    )
    assert taken.exit_code == 0, taken.output
    api.served = [OLD_RUN]
    api.add("net_sales", ("2026-01-01", "120.00"))
    (tmp_path / "note.md").write_text("## expected_changes\n" + expected)
    result = CliRunner().invoke(
        app,
        [
            "verify",
            "--sha",
            SHA,
            "--baseline",
            str(baseline),
            "--pr-body",
            str(tmp_path / "note.md"),
            *arguments,
        ],
    )
    document = json.loads(result.stdout)
    assert result.exit_code == exit_code, document
    assert document["change"] == "rollback"
    assert document["baseline_served_run_id"] == RUN
    assert document["served_run_id"] == OLD_RUN
    assert {f"/api/v1/ops/runs/{RUN}", f"/api/v1/ops/runs/{OLD_RUN}"} <= set(api.paths)
    assert [(r["code"], r["field"]) for r in document["refusals"]] == (
        [] if exit_code == 0 else [("verify.number_moved", "net_sales@2026-01-01")]
    )


def same_sha_refusal(api: Api, baseline_run: str | None) -> Refusal:
    api.add("net_sales", JAN)
    before = replace(capture(api.client(), READER), served_run_id=baseline_run)
    api.paths.clear()
    with pytest.raises(RefusalError) as failure:
        run(api, before)
    assert not any("/metrics/" in path for path in api.paths)
    return failure.value.refusals[0]


@pytest.mark.parametrize("baseline_run", [RUN, None])
def test_a_same_sha_baseline_on_the_same_or_no_run_keeps_the_old_refusal(
    api: Api, baseline_run: str | None
) -> None:
    refusal = same_sha_refusal(api, baseline_run)
    assert (refusal.code, refusal.field, refusal.value) == (
        "verify.baseline_unreadable",
        "git_sha",
        f"baseline={SHA}, --sha={SHA}",
    )


UNKNOWN_RUN = "33333333-3333-4333-8333-333333333333"


@pytest.mark.parametrize(
    "baseline_run,served_now,runs,hint",
    [
        # The hole: a publish after capture moved the served run forward.
        (OLD_RUN, RUN, {}, "before the rollback"),
        (UNKNOWN_RUN, OLD_RUN, {}, "before the rollback"),
        (RUN, OLD_RUN, {OLD_RUN: "2026-11-02T10:00:00.000Z"}, "before the rollback"),
        (RUN, OLD_RUN, {OLD_RUN: None}, "Upgrade the deployment"),
        (RUN, OLD_RUN, {RUN: None}, "Upgrade the deployment"),
    ],
)
def test_a_same_sha_baseline_on_another_run_needs_a_confirmed_rollback(
    api: Api,
    baseline_run: str,
    served_now: str,
    runs: dict[str, str | None],
    hint: str,
) -> None:
    api.runs |= runs
    api.served = [served_now]
    refusal = same_sha_refusal(api, baseline_run)
    assert (refusal.code, refusal.field) == (
        "verify.baseline_unreadable",
        "served_run_id",
    )
    assert refusal.value == f"{baseline_run} -> {served_now}"
    assert hint in str(refusal.suggestion)


@pytest.mark.parametrize("started_at", ["last tuesday", "2026-11-01T10:00:00", 7])
def test_a_started_at_that_is_not_a_zoned_time_asks_for_an_upgrade(
    api: Api, monkeypatch: pytest.MonkeyPatch, started_at: object
) -> None:
    monkeypatch.setattr(
        checks, "call", lambda client, name, **kwargs: {"started_at": started_at}
    )
    with pytest.raises(RefusalError) as failure:
        checks._confirm_rollback(api.client(), RUN, OLD_RUN)
    refusal = failure.value.refusals[0]
    assert (refusal.code, refusal.field) == (
        "verify.baseline_unreadable",
        "served_run_id",
    )
    assert "Upgrade the deployment" in str(refusal.suggestion)


def test_a_publish_during_a_rollback_verify_is_refused(api: Api) -> None:
    api.add("net_sales", JAN)
    before = capture(api.client(), READER)
    # The rollback to OLD_RUN is confirmed; a publish then serves RUN again.
    api.served = [OLD_RUN, RUN]
    with pytest.raises(RefusalError) as failure:
        run(api, before)
    refusal = failure.value.refusals[0]
    assert (refusal.code, refusal.field, refusal.value) == (
        "verify.baseline_unreadable",
        "served_run_id",
        f"{OLD_RUN} -> {RUN}",
    )
    assert refusal.suggestion == "Run mb verify again once no build is publishing."


def test_a_host_resized_since_its_sizing_refuses_with_the_host_fix(api: Api) -> None:
    api.diff = (409, "ops_no_evidence")
    api.failing_doctor = {"sizing"}
    [refusal] = run(api, None).refusals
    assert (refusal.code, refusal.field) == ("verify.sizing_drift", "sizing")
    # It points at mb ops doctor, which names the host's fix, never a rollback.
    assert refusal.suggestion == "mb ops doctor"


def test_a_host_without_a_sized_file_passes_and_says_it_was_not_compared(
    api: Api,
) -> None:
    api.diff = (409, "ops_no_evidence")
    api.doctor_evidence = {"sizing": "no_evidence"}
    result = run(api, None)
    assert result.ok, result.refusals
    assert any("--sized-file" in str(line) for line in detail(result, "limits"))


def test_an_api_without_the_sizing_check_asks_for_its_upgrade(api: Api) -> None:
    api.diff = (409, "ops_no_evidence")
    api.missing_doctor = {"sizing"}
    [refusal] = run(api, None).refusals
    assert (refusal.code, refusal.field) == ("verify.sizing_drift", "sizing")
    assert "api of this core version" in refusal.suggestion
