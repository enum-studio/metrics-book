"""serving_tables: write the served run's marts as the tables anfra reads fastest.

Publish serves a large run from views over its Parquet, so new numbers do not wait
for a second copy of every mart (docs/decisions/serve_storage.md). A chain writes
the tables right after. When it could not, or a run without tables is served again,
the worker asks for this job once it has nothing else to do. Both give way to a run
that waits: the run is then served as it was, and the worker asks again later.
"""

import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Protocol, runtime_checkable

from metrics_book_runner import records
from metrics_book_runner.context import JobContext

JOB = "serving_tables"
WATCH_SECONDS = 2.0
# A worker stopped by a deploy fails its run too, so one failure is not the end.
ATTEMPTS = 3
# One at a time: an idle worker whose lane is paused asks again every moment.
ASK = (
    "insert into job_request (job, args, requested_by, trigger)"
    " select %(job)s, jsonb_build_object('run_id', %(run)s::text), %(job)s, 'schedule'"
    " where not exists (select 1 from job_request"
    "  where job = %(job)s and completed_at is null)"
    " and (select count(*) from job_request q join run r on r.id = q.run_id"
    "  where q.job = %(job)s and q.args->>'run_id' = %(run)s"
    "  and r.status = 'failed') < %(attempts)s returning id"
)
# Other lanes have their own worker. A run started by hand waits for the build lock
# without a request, so it counts from its own row.
WAITING = (
    "select 1 from job_request where taken_at is null and completed_at is null"
    " and job not in ('sync', 'restore_test')"
    " union all select 1 from run where status = 'running' and started_at > %s"
    " and job not in ('sync', 'restore_test') and id <> %s limit 1"
)


@runtime_checkable
class ServesTables(Protocol):
    def tables_wanted(self) -> str | None: ...
    def write_tables(self, run: str, watch: Callable[[], None]) -> bool: ...


class RunWaitingError(Exception):
    """Another run is waiting."""


def request_due(connection: records.Connection, warehouse: object) -> bool:
    """Asks for the job when the served run has no tables and no request for it
    waits, and says whether it did.
    A run whose tables failed ATTEMPTS times stays on its views until the next
    publish."""
    if not isinstance(warehouse, ServesTables):
        return False
    run = warehouse.tables_wanted()
    if run is None:
        return False
    asked = {"job": JOB, "run": run, "attempts": ATTEMPTS}
    return connection.execute(ASK, asked).fetchone() is not None


def run(context: JobContext) -> None:
    run_id = context.args.get("run_id")
    if not isinstance(run_id, str) or not isinstance(context.warehouse, ServesTables):
        raise ValueError("serving_tables takes the served run's run_id, on duckdb")
    write(context, context.warehouse, run_id)


def after_publish(context: JobContext) -> None:
    """Writes the tables of the run a chain just published. The marts are served
    already, so a failure is recorded and the chain goes on: the idle worker tries
    again."""
    started_at, start = datetime.now(UTC), time.monotonic()
    run_id = None
    try:
        warehouse = context.warehouse
        if not isinstance(warehouse, ServesTables):
            return
        run_id = warehouse.tables_wanted()
        if run_id is not None:
            write(context, warehouse, run_id)
    except Exception as error:
        code = getattr(error, "code", None)
        context.record_step(
            JOB,
            "ops",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status="failed",
            detail={
                "run_id": run_id,
                "outcome": "failed",
                "error": {"code": code if isinstance(code, str) else "unexpected"},
            },
        )


def write(context: JobContext, warehouse: ServesTables, run_id: str) -> None:
    started_at, start = datetime.now(UTC), time.monotonic()
    looked = start

    def give_way() -> None:
        nonlocal looked
        if time.monotonic() - looked < WATCH_SECONDS:
            return
        looked = time.monotonic()
        if context.connection.execute(WAITING, (started_at, context.run_id)).fetchone():
            raise RunWaitingError

    try:
        written = warehouse.write_tables(run_id, give_way)
        outcome = "written" if written else "another_run_served"
    except RunWaitingError:
        outcome = "gave_way"
    context.record_step(
        JOB,
        "ops",
        started_at=started_at,
        wall_ms=round((time.monotonic() - start) * 1000),
        status="passed" if outcome == "written" else "skipped",
        detail={"run_id": run_id, "outcome": outcome},
    )
