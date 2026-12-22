from collections.abc import Callable
from datetime import UTC, date, datetime
from decimal import Decimal, localcontext

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Check, Result
from metrics_book.remote import JsonValue
from metrics_book.remote.client import ApiClient
from metrics_book.result_values import calendar_date
from metrics_book.verify.baseline import (
    Baseline,
    Principal,
    call,
    capture,
    finite,
    served_run,
    unreadable,
    validate_periods,
)

RECAPTURE = (
    "Capture a baseline with mb verify-baseline before the rollback, "
    "or before merging for a deploy."
)
UPGRADE = (
    "Upgrade the deployment so GET /api/v1/ops/runs/{id} returns started_at; "
    "mb verify needs it to confirm a rollback."
)
RECOVERY = (
    "A person rolls back with mb ops rollback for marts, "
    "or opens a revert pull request for code"
)
LIMITS = (
    "Datasets this key cannot read (including restricted datasets for the "
    "default viewer), and months before the 12 the baseline covers, "
    "are not compared."
)
DOCTOR_CHECKS = (
    "deployment",
    "catalog",
    "first_job",
    "queue",
    "postgres",
    "anfra",
    "containers",
    "crash_dumps",
    "sizing",
)
# Host facts a person fixes on the host; a rollback cannot change them.
HOST_CODES = {
    "crash_dumps": codes.VERIFY_HOST_CRASH_DUMPS,
    "sizing": codes.VERIFY_SIZING_DRIFT,
}
# Float noise in a sum, not money: 1,000,000,000.00 to .90 is a change.
FLOOR = Decimal("1e-9")
RELATIVE = Decimal("1e-13")


def _check(
    code: str,
    field: str,
    value: str | None,
    passed: bool,
    rule: str = "The deployment verification check must pass.",
    suggestion: str = RECOVERY,
) -> Check:
    return Check(code, field, value, rule, passed, suggestion)


def same(old: str, new: str | None) -> bool:
    if new is None:
        return False
    if not (finite(old) and finite(new)):
        return False
    a, b = Decimal(old), Decimal(new)
    with localcontext() as context:
        context.prec = max(50, len(old) + len(new) + 10)
        return abs(a - b) <= max(FLOOR, abs(a) * RELATIVE)


def _deployment(
    client: ApiClient,
    sha: str,
    without_host_inventory: bool,
    details: dict[str, object],
) -> list[Check]:
    doctor = call(client, "ops_doctor")
    assert isinstance(doctor, dict) and isinstance(doctor["git_sha"], str)
    checks = [
        _check(
            codes.VERIFY_SHA_MISMATCH,
            "git_sha",
            doctor["git_sha"],
            doctor["git_sha"] == sha,
            "Deployed SHA must equal --sha.",
        )
    ]
    reported = doctor["checks"]
    assert isinstance(reported, list)
    evidence: list[JsonValue] = []
    for field in DOCTOR_CHECKS:
        found = [
            item
            for item in reported
            if isinstance(item, dict) and item["field"] == field
        ]
        if (
            field in {"containers", "crash_dumps", "sizing"}
            and without_host_inventory
            and not any(
                isinstance(item, dict) and item["evidence"] == "measured"
                for item in found
            )
        ):
            # The api reads the kernel's own setting, so a fault can be known
            # here without the host inventory this flag does without.
            known = next(
                (
                    item
                    for item in found
                    if isinstance(item, dict)
                    and field == "crash_dumps"
                    and item["value"] is not None
                    and item["passed"] is not True
                ),
                None,
            )
            limits = details.setdefault("limits", [LIMITS])
            assert isinstance(limits, list)
            if known is not None:
                limits.append(
                    "The host hands crash dumps to another program or socket "
                    f"({known['value']}); not enforced with "
                    "--without-host-inventory. Fix it where the host is yours."
                )
                found = [
                    {
                        **known,
                        "passed": True,
                        "rule": "The host hands crash dumps to another program or "
                        "socket; not enforced with --without-host-inventory.",
                    }
                ]
            else:
                subject = {
                    "containers": "Host container health and inventory",
                    "crash_dumps": "Crash dump settings",
                    "sizing": "The host's memory and CPUs against its sizing",
                }[field]
                limits.append(f"{subject} were not checked (--without-host-inventory).")
                found = [
                    {
                        "code": field,
                        "field": field,
                        "value": "no_evidence",
                        "rule": "Host inventory was not checked.",
                        "passed": True,
                        "suggestion": "mb ops doctor",
                        "evidence": "no_evidence",
                    }
                ]
        if field == "sizing" and any(
            isinstance(item, dict) and item["evidence"] == "no_evidence"
            for item in found
        ):
            limits = details.setdefault("limits", [LIMITS])
            assert isinstance(limits, list)
            if not without_host_inventory:
                limits.append(
                    "The host's memory and CPUs were not compared with its "
                    "sizing: the host collector has no sized file "
                    "(mb host-metrics install --sized-file)."
                )
        code = HOST_CODES.get(field, codes.VERIFY_DOCTOR)
        if not found:
            checks.append(
                _check(
                    code,
                    field,
                    None,
                    False,
                    "Doctor must provide this check.",
                    "Deploy the api of this core version; its doctor reports "
                    "this host check"
                    if field in HOST_CODES
                    else RECOVERY,
                )
            )
        for item in found:
            assert isinstance(item, dict)
            checks.append(
                _check(
                    code,
                    str(item["field"]),
                    str(item["value"]),
                    item["passed"] is True,
                    str(item["rule"]),
                    str(item["suggestion"]) if field in HOST_CODES else RECOVERY,
                )
            )
            evidence.append(item)
    budgets = call(client, "ops_check")
    assert isinstance(budgets, dict) and isinstance(budgets["checks"], list)
    for budget in budgets["checks"]:
        assert isinstance(budget, dict)
        checks.append(
            _check(
                codes.VERIFY_BUDGET,
                str(budget["code"]),
                str(budget["value"]),
                budget["passed"] is True,
                str(budget["rule"]),
            )
        )
        evidence.append(budget)
    details["evidence"] = evidence
    return checks


def _first_deploy(client: ApiClient, sha: str) -> Check:
    first = False
    try:
        call(client, "ops_diff", path={"sha": sha})
    except RefusalError as error:
        first = (
            error.details.get("http_status") == 409
            and error.details.get("api_error") == "ops_no_evidence"
        )
    return _check(
        codes.VERIFY_NOT_FIRST_DEPLOY,
        "--first-deploy",
        sha,
        first,
        "First deployment must have no previous evidence.",
    )


def month_number(value: date) -> int:
    return value.year * 12 + value.month


def baseline_details(baseline: Baseline | None) -> dict[str, object]:
    if baseline is None:
        return {"baseline_age_months": None, "baseline_git_sha": None}
    captured = datetime.fromisoformat(baseline.captured_at)
    captured = (
        captured.replace(tzinfo=UTC)
        if captured.tzinfo is None
        else captured.astimezone(UTC)
    )
    current = datetime.now(UTC)
    return {
        "baseline_git_sha": baseline.git_sha,
        "baseline_age_months": month_number(current) - month_number(captured),
        "baseline_captured_at": baseline.captured_at,
        "baseline_ahead_seconds": (captured - current).total_seconds(),
    }


def _numbers(
    client: ApiClient,
    principal: Principal,
    baseline: Baseline,
    rolled_back_to: str | None,
    expected: frozenset[str],
    details: dict[str, object],
    progress: Callable[[str], None],
) -> list[Check]:
    for name, metric in baseline.metrics.items():
        validate_periods(metric, name)
    fresh = capture(client, principal, progress=progress)
    if rolled_back_to is not None:
        if fresh.served_run_id != rolled_back_to:
            raise refuse(
                codes.VERIFY_BASELINE_UNREADABLE,
                "The numbers compared come from the run verify confirmed "
                "as the rollback.",
                field="served_run_id",
                value=f"{rolled_back_to} -> {fresh.served_run_id}",
                suggestion="Run mb verify again once no build is publishing.",
            )
        details["served_run_id"] = fresh.served_run_id
    checks: list[Check] = []
    elapsed_months = details["baseline_age_months"]
    assert isinstance(elapsed_months, int)
    elapsed_months = max(0, elapsed_months)
    details["unanswered_reasons"] = fresh.unanswered_reasons
    not_compared: dict[str, str] = {}
    details["not_compared"] = not_compared
    moved: set[str] = set()
    dropped: list[str] = []
    compared = 0
    touched: set[str] = set()
    held = set(baseline.metrics) | set(baseline.no_series)
    answering = set(fresh.metrics) | set(fresh.no_series)
    details["new_metrics"] = sorted((answering | set(fresh.unanswered)) - held)

    def record_move(name: str, field: str, old: str, new: str | None) -> None:
        moved.add(name)
        if name not in expected:
            checks.append(
                _check(
                    codes.VERIFY_NUMBER_MOVED,
                    field,
                    f"{old} -> {new}",
                    False,
                    "Closed-period changes require the metric in expected_changes.",
                    RECOVERY + "; or list the metric under expected_changes "
                    "if the change was meant",
                )
            )

    for name in sorted(held | answering | set(fresh.unanswered)):
        if name not in answering:
            checks.append(
                _check(
                    codes.VERIFY_METRIC_UNANSWERED,
                    name,
                    "unanswered",
                    False,
                    "Every baseline and new metric must answer.",
                )
            )
            continue
        before, after = baseline.metrics.get(name), fresh.metrics.get(name)
        if before is None or not before.points:
            not_compared[name] = "No complete closed month in the baseline."
        elif after is None or not after.points:
            not_compared[name] = "No complete closed month in the fresh answer."
        if after is not None and any(not finite(point.value) for point in after.points):
            checks.append(
                _check(
                    codes.VERIFY_METRIC_UNANSWERED,
                    name,
                    "non-finite",
                    False,
                    "Every metric number must be finite.",
                )
            )
            continue
        if before is None:
            if name in baseline.no_series and after is not None:
                record_move(name, name, "no series", "series")
            continue
        now = (
            {calendar_date(point.start): point.value for point in after.points}
            if after
            else {}
        )
        window = (
            calendar_date(after.window_start) if after and after.window_start else ""
        )
        latest = calendar_date(before.window_end) if before.window_end else ""
        if after is not None and before.period != after.period:
            record_move(name, name, before.period, after.period)
        leaving = [
            point for point in before.points if calendar_date(point.start) < window
        ]
        shift = (
            month_number(date.fromisoformat(window))
            - month_number(date.fromisoformat(calendar_date(before.window_start)))
            if window and before.window_start
            else 0
        )
        # A day-based window's first incomplete month can advance within a month.
        can_drop = shift <= elapsed_months + int(before.period.endswith("d"))
        if before.points and not can_drop:
            record_move(name, name, before.window_start, window)
        if before.points and len(leaving) == len(before.points) and can_drop:
            record_move(name, name, "compared metric", "no common closed month")
        for point in before.points:
            if calendar_date(point.start) < window and can_drop:
                dropped.append(f"{name}@{point.start}")
                continue
            if calendar_date(point.start) in now:
                compared += 1
                touched.add(name)
            if not same(point.value, now.get(calendar_date(point.start))):
                record_move(
                    name,
                    f"{name}@{point.start}",
                    point.value,
                    now.get(calendar_date(point.start)),
                )
        held_months = {calendar_date(point.start) for point in before.points}
        for start in sorted(now.keys() - held_months):
            # Only a month after the baseline's latest is new; earlier is a backfill.
            if (
                before.window_start
                and calendar_date(before.window_start) <= start <= latest
            ):
                record_move(name, f"{name}@{start}", "None", now[start])
    details["compared"] = {
        "metrics": len(touched),
        "metrics_total": len(held),
        "points": compared,
    }
    details["dropped_months"] = dropped
    details["expected_moved"] = sorted(moved & expected)
    details["expected_not_moved"] = sorted(expected - moved)
    checks.append(
        _check(
            codes.VERIFY_METRIC_UNANSWERED,
            "compared",
            str(compared),
            compared > 0,
            "At least one closed month must be compared.",
            "Capture a baseline from a deployment that has closed months.",
        )
    )
    return checks


def _confirm_rollback(client: ApiClient, before: str, served: str | None) -> None:
    """Refuse unless the run served now started before the baseline's run.

    Run ids are random UUIDs, so only the API's record of each run orders them.
    """

    def refusal(suggestion: str = RECAPTURE) -> RefusalError:
        return refuse(
            codes.VERIFY_BASELINE_UNREADABLE,
            "A baseline at the target SHA passes only after a rollback: the API "
            "must know both runs and the run served now must have started first.",
            field="served_run_id",
            value=f"{before} -> {served}",
            suggestion=suggestion,
        )

    if served is None:
        raise refusal()
    started: list[datetime] = []
    for run_id in (before, served):
        try:
            report = call(client, "ops_run", path={"id": run_id})
        except RefusalError as error:
            code = error.refusals[0].code
            if code == codes.REMOTE_NOT_FOUND:
                raise refusal() from error
            if code == codes.REMOTE_PROTOCOL:
                raise refusal(UPGRADE) from error
            raise
        try:
            moment = datetime.fromisoformat(str(report["started_at"]))
        except (ValueError, TypeError) as error:
            raise refusal(UPGRADE) from error
        if moment.tzinfo is None:
            raise refusal(UPGRADE)
        started.append(moment)
    if not started[1] < started[0]:
        raise refusal()


def verify(
    client: ApiClient,
    principal: Principal,
    sha: str,
    baseline: Baseline | None,
    expected: frozenset[str],
    without_host_inventory: bool,
    progress: Callable[[str], None] = lambda message: None,
) -> Result:
    details: dict[str, object] = {
        "expected_moved": [],
        "expected_not_moved": [],
        "new_metrics": [],
        "limits": [LIMITS],
        "dropped_months": [],
        "not_compared": {},
        **baseline_details(baseline),
    }
    if baseline is not None:
        age, ahead = details["baseline_age_months"], details["baseline_ahead_seconds"]
        assert isinstance(age, int) and isinstance(ahead, float)
        if ahead > 300 or age > 1:
            error = refuse(
                codes.VERIFY_BASELINE_UNREADABLE,
                "A baseline is at most one calendar month old "
                "and at most five minutes ahead of now.",
                field="captured_at" if ahead > 300 else "baseline_age_months",
                value=baseline.captured_at if ahead > 300 else age,
                suggestion="Take a new baseline with mb verify-baseline "
                "before the deploy.",
            )
            error.details.update(details)
            raise error
    served: str | None = None
    if baseline is not None and baseline.git_sha == sha:
        before = baseline.served_run_id
        served = (
            None if before is None else served_run(call(client, "ops_rollback_current"))
        )
        if before is None or before == served:
            raise unreadable(
                "git_sha",
                f"baseline={baseline.git_sha}, --sha={sha}",
                "Capture a baseline before merging, "
                "from the deployment preceding --sha.",
            )
        _confirm_rollback(client, before, served)
        details |= {"change": "rollback", "baseline_served_run_id": before}
    checks = _deployment(client, sha, without_host_inventory, details)
    checks += (
        [_first_deploy(client, sha)]
        if baseline is None
        else _numbers(client, principal, baseline, served, expected, details, progress)
    )
    return Result(
        checks=tuple(checks),
        refusals=tuple(item.refusal() for item in checks if not item.passed),
        details=details,
    )
