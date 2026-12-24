"""The run, run_step and job_request rows, read and written as jobs_rw.

Every connection here is in autocommit, with a transaction only where writes
must land together: a run's rows are seen by the api as they are written, and
the build and run locks are held by the session, not by a transaction.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Literal

import psycopg
from psycopg.rows import TupleRow
from psycopg.types.json import Jsonb

Connection = psycopg.Connection[TupleRow]
Trigger = Literal["schedule", "manual", "deploy", "bench"]
Finished = Literal["passed", "failed", "skipped"]

# The lock each runner holds on its run's id, in the two-key space, which
# never meets the build lock's one-key space.
RUN_LOCK = "metrics_book.run"
STOPPED_MID_RUN = "the runner stopped mid-run"
# How the error of a run a signal ended starts (cli.Stopped).
STOPPED_BY = "stopped by "
ROLLBACK_SWITCH_UNCERTAIN = "rollback_switch_uncertain: switch may have landed"

# What a job may get wrong through record_step; the database refuses it, and
# this says which rule in words. Every other refusal is a bug in the runner.
REFUSALS = {
    "run_step_kind_check": (
        "kind {kind!r} is not one of dlt_pipeline, dlt_resource, dbt_build, "
        "dbt_model, publish, rollback, prepare_serving, lineage, embed "
        "and expire_results"
    ),
    "run_step_status_check": (
        "status {status!r} is not one of passed, failed and skipped"
    ),
}


class RecordError(Exception):
    pass


class ChainPendingError(RecordError):
    pass


@dataclass(frozen=True)
class Request:
    id: str
    job: str
    args: Mapping[str, object]
    trigger: Trigger
    run_id: str
    queued_seconds: float


def start_run(
    connection: Connection,
    *,
    job: str,
    trigger: Trigger,
    git_sha: str,
    scale: Decimal | None = None,
) -> str:
    """Records a running run, its run lock taken before anyone can see it.

    The runner holds the run lock, keyed by the run's id, until it finishes
    the run or its session ends, so a running run whose lock is free has no
    runner left.
    """
    with connection.transaction():
        row = connection.execute(
            "insert into run (job, trigger, git_sha, scale, status) "
            "values (%s, %s, %s, %s, 'running') returning id",
            (job, trigger, git_sha, scale),
        ).fetchone()
        assert row is not None
        run_id = str(row[0])
        connection.execute(
            "select pg_advisory_lock(hashtext(%s), hashtext(%s))", (RUN_LOCK, run_id)
        )
    return run_id


def fail_dead_runs(
    connection: Connection, run_id: str | None = None, *, sync_only: bool = False
) -> None:
    """Fails abandoned runs in one lane, excluding run_id when supplied.

    A running run in this lane whose run lock is free was left by a runner that
    lost its session, so it is failed even if its process is still alive.
    One still waiting for the build lock in a live session keeps its lock,
    and stays running.

    The update checks the status again: the snapshot may still show running
    a run its runner has just finished and let go of, and only the update
    reads that run's current row.
    """
    connection.execute(
        "with running as materialized ("
        "  select id from run where status = 'running' "
        "  and id is distinct from %(run)s::uuid"
        " and ((job = 'sync') = %(sync)s)"
        ") update run set status = 'failed', error = case "
        "when run.job='rollback' and run.error=%(uncertain)s then run.error "
        "else %(error)s end, finished_at = now()"
        " from running where run.id = running.id and"
        " pg_try_advisory_xact_lock(hashtext(%(lock)s), hashtext(running.id::text))"
        " and run.status = 'running'",
        {
            "run": run_id,
            "error": STOPPED_MID_RUN,
            "lock": RUN_LOCK,
            "uncertain": ROLLBACK_SWITCH_UNCERTAIN,
            "sync": sync_only,
        },
    )


def begin_run(connection: Connection, run_id: str, *, sync_only: bool = False) -> None:
    """Marks the run started, once its runner holds its lane lock."""
    fail_dead_runs(connection, run_id, sync_only=sync_only)
    connection.execute("update run set started_at = now() where id = %s", (run_id,))


def finish_run(
    connection: Connection,
    run_id: str,
    status: Finished,
    error: str | None,
    *,
    release_locks: bool = True,
) -> None:
    """Records how the run ended, then lets go of the session's locks, the
    build lock among them, so the same session may take the next run. A run
    that failed containment keeps them, so that no other runner starts a step
    beside its survivors; they go when the session closes."""
    connection.execute(
        "update run set status = %s, error = %s, finished_at = now() where id = %s",
        (status, error, run_id),
    )
    if release_locks:
        connection.execute("select pg_advisory_unlock_all()")


def insert_step(
    connection: Connection,
    *,
    run_id: str,
    name: str,
    kind: str,
    started_at: datetime,
    wall_ms: int,
    status: str,
    cpu_ms: int | None = None,
    peak_rss_bytes: int | None = None,
    rows: int | None = None,
    bytes: int | None = None,
    detail: Mapping[str, object] | None = None,
    log_tail: str | None = None,
) -> None:
    try:
        connection.execute(
            "insert into run_step (run_id, name, kind, started_at, wall_ms, cpu_ms, "
            "peak_rss_bytes, rows, bytes, status, detail, log_tail) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (
                run_id,
                name,
                kind,
                started_at,
                wall_ms,
                cpu_ms,
                peak_rss_bytes,
                rows,
                bytes,
                status,
                Jsonb(dict(detail or {})),
                log_tail,
            ),
        )
    except psycopg.errors.CheckViolation as error:
        refusal = REFUSALS.get(error.diag.constraint_name or "")
        if refusal is None:
            raise
        raise RecordError(
            f"step {name}: " + refusal.format(kind=kind, status=status)
        ) from error


@dataclass(frozen=True)
class DbtTestResult:
    """A dbt test's result in one build, as dbt_test_result holds it."""

    test_id: str
    model_id: str
    status: str
    failures: int | None
    message: str | None
    execution_ms: int


# How long a test's results are kept; its newest result is kept longer.
TEST_RESULT_RETENTION = "90 days"


def insert_test_results(
    connection: Connection, *, run_id: str, results: Sequence[DbtTestResult]
) -> None:
    """Records the run's test results and, in the same transaction, deletes
    results older than 90 days except the newest result of each test. The
    database stamps recorded_at, so no writer ages a result into retention."""
    with connection.transaction(), connection.cursor() as cursor:
        cursor.executemany(
            "insert into dbt_test_result (run_id, test_id, model_id, status, "
            "failures, message, execution_ms) values (%s, %s, %s, %s, %s, %s, %s)",
            [
                (
                    run_id,
                    result.test_id,
                    result.model_id,
                    result.status,
                    result.failures,
                    result.message,
                    result.execution_ms,
                )
                for result in results
            ],
        )
        cursor.execute(
            "delete from dbt_test_result expired "
            "where expired.recorded_at < now() - %s::interval "
            "and exists (select 1 from dbt_test_result newer "
            "where newer.test_id = expired.test_id "
            "and (newer.recorded_at, newer.run_id) "
            "> (expired.recorded_at, expired.run_id))",
            (TEST_RESULT_RETENTION,),
        )


def last_step_status(connection: Connection, run_id: str, name: str) -> str | None:
    """The status of the run's latest step named name; None when it has none."""
    row = connection.execute(
        "select status from run_step where run_id = %s and name = %s"
        " order by id desc limit 1",
        (run_id, name),
    ).fetchone()
    return None if row is None else str(row[0])


def is_paused(connection: Connection, name: str) -> bool:
    """Whether a person paused the app or the connection of this name."""
    row = connection.execute(
        "select exists(select from paused where name=%s)", (name,)
    ).fetchone()
    # No answer is no yes: what cannot be asked about is not called.
    return row is None or row[0] is not False


def request_job(
    connection: Connection,
    job: str,
    args: Mapping[str, object],
    *,
    by: str,
    trigger: Trigger,
) -> str:
    """Enqueue on a request-only connection, without live run locks."""
    try:
        with connection.transaction():
            if job == "chain":
                fail_dead_runs(connection)
            row = connection.execute(
                "insert into job_request (job, args, requested_by, trigger) "
                "values (%s, %s, %s, %s) returning id",
                (job, Jsonb(dict(args)), by, trigger),
            ).fetchone()
        assert row is not None
        return str(row[0])
    except psycopg.errors.CheckViolation as error:
        if error.diag.constraint_name != "job_request_ops_args_check":
            raise
        raise RecordError(
            "ops_invalid_input: use mbr run bench --args scale=1, "
            "a scheduled restore_test, or a manual rollback."
        ) from error
    except psycopg.errors.UniqueViolation as error:
        if error.diag.constraint_name == "job_request_pending_chain_uidx":
            raise ChainPendingError from error
        if error.diag.constraint_name not in {
            "job_request_pending_rollback_uidx",
            "job_request_pending_maintenance_uidx",
        }:
            raise
        pending = connection.execute(
            "select id from job_request where job=%s and completed_at is null", (job,)
        ).fetchone()
        if pending is None:
            raise RecordError(
                "ops_busy: the competing request finished; inspect recent requests "
                "before enqueueing again"
            ) from error
        raise RecordError(
            f"ops_busy: {job} request {pending[0]} is pending; "
            f"inspect with mb ops request {pending[0]} and wait for it to finish"
        ) from error


def take_request(
    connection: Connection,
    git_sha: str,
    *,
    restore_only: bool = False,
    sync_only: bool = False,
    feeds: bool | None = None,
) -> Request | None:
    """Takes rollback first, otherwise the oldest request, and records its run running.

    feeds is for a project whose feeds have a worker of their own: that one takes
    their requests alone (True) and the build worker leaves them (False).

    Both happen in one transaction, so a taken request always has a run.
    skip locked lets two workers each take a different row at the same moment
    instead of one waiting for the other's and then finding it taken.
    """
    with connection.transaction():
        row = connection.execute(
            "select id, job, args, trigger, extract(epoch from now() - requested_at),"
            " args->>'scale'"
            " from job_request where taken_at is null and completed_at is null"
            " and ((job = 'restore_test') = %s)"
            " and ((job = 'sync') = %s)"
            " and (%s::boolean is null or (job = 'feeds') = %s::boolean)"
            # A saved target waits on its run, so it goes before older work.
            " order by (job = 'rollback') desc, (job = 'records_refresh') desc,"
            " requested_at, id"
            " limit 1 for update skip locked",
            (restore_only, sync_only, feeds, feeds),
        ).fetchone()
        if row is None:
            return None
        request_id, job, arguments, trigger, queued_seconds, scale_text = row
        scale = Decimal(scale_text) if job == "bench" else None
        if scale is not None:
            arguments["scale"] = str(scale)
        run_id = start_run(
            connection, job=job, trigger=trigger, git_sha=git_sha, scale=scale
        )
        connection.execute(
            "update job_request set taken_at = now(), run_id = %s where id = %s",
            (run_id, request_id),
        )
    return Request(
        str(request_id), job, arguments, trigger, run_id, float(queued_seconds)
    )
