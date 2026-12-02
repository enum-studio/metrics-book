"""Real builds and recorded failures for rollback state transitions."""

from datetime import UTC, datetime

from jobs_support import Runs, set_net_sales
from runner_support import GIT_SHA

from metrics_book_runner import records
from metrics_book_runner.cli import take_and_run
from metrics_book_runner.jobs import publish, transform
from metrics_book_runner.lock import take_build_lock

UNKNOWN_RUN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"


def three_runs(runs: Runs) -> tuple[str, str, str]:
    rows = runs.connection.execute(
        "select id::text from run where job='chain' order by started_at"
    ).fetchall()
    assert len(rows) == 3
    return str(rows[0][0]), str(rows[1][0]), str(rows[2][0])


def build_run(runs: Runs, value: str) -> str:
    set_net_sales(runs.project, value)
    assert take_build_lock(runs.connection, 0)
    context = runs.start("transform")
    transform.run(context)
    publish.run(context)
    records.finish_run(runs.connection, context.run_id, "passed", None)
    return context.run_id


def save_intent(runs: Runs, current: str, target: str) -> str:
    assert take_build_lock(runs.connection, 0)
    context = runs.start("noop")
    context.record_step(
        "rollback_target",
        "ops",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
        detail={"current": current, "target": target},
    )
    records.finish_run(runs.connection, context.run_id, "failed", "pre-switch failure")
    return context.run_id


def attempt(runs: Runs, expected: str | None) -> tuple[str, dict[str, object], str]:
    request = records.request_job(
        runs.connection,
        "rollback",
        {"expected_run_id": expected},
        by="rollback_test",
        trigger="manual",
    )
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    row = runs.connection.execute(
        "select r.status,r.error,r.id::text from job_request j "
        "join run r on r.id=j.run_id where j.id=%s",
        (request,),
    ).fetchone()
    assert row is not None
    result = runs.connection.execute(
        "select detail->'result' from run_step "
        "where run_id=%s and name='result' and kind='ops'",
        (row[2],),
    ).fetchone()
    return row[0] if row[0] == "passed" else row[1], result[0] if result else {}, row[2]


def assert_changed(
    result: tuple[str, dict[str, object], str], value: str | None
) -> dict[str, object]:
    status, detail, _ = result
    assert status == "RollbackError: rollback_run_changed", result
    checks = detail["checks"]
    assert isinstance(checks, list) and len(checks) == 1
    check = checks[0]
    assert isinstance(check, dict)
    assert (
        check.items()
        >= {
            "code": "rollback_run_changed",
            "field": "expected_run_id",
            "value": value,
            "passed": False,
            "evidence": "failed",
        }.items()
    )
    assert check["rule"] and check["suggestion"]
    return check
