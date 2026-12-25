import time
from datetime import UTC, datetime

from metrics_book_runner.context import JobContext
from metrics_book_runner.ops.results import record_result


def run(context: JobContext) -> None:
    context._confirm_locks("retention")
    started_at, start = datetime.now(UTC), time.monotonic()
    status, deleted = "failed", None
    try:
        with context.connection.transaction():
            deleted = context.connection.execute(
                "delete from query_execution where at < now() - interval '30 days'"
            ).rowcount
            # What each Ask AI call cost, kept 90 days; the function removes
            # nothing younger, so the job cannot open a limit.
            forgotten = context.connection.execute(
                "select ask_in_search_forget()"
            ).fetchone()
            assert forgotten is not None
            asks = forgotten[0]
            plans = context.connection.execute(
                """with expired as (
                    select step.id from run_step step join run on run.id=step.run_id
                    where run.job='ops_explain'
                        and step.started_at < now() - interval '30 days'
                        and step.detail <> '{}'::jsonb
                    order by step.started_at, step.id limit 1000
                    for update of step skip locked
                ) update run_step set detail='{}'::jsonb
                    from expired where run_step.id=expired.id"""
            ).rowcount
            remaining = context.connection.execute(
                """select exists (select 1 from run_step step
                    join run on run.id=step.run_id where run.job='ops_explain'
                    and step.started_at < now() - interval '30 days'
                    and step.detail <> '{}'::jsonb)"""
            ).fetchone()
            assert remaining is not None
        status = "passed"
    finally:
        context.record_step(
            "retention",
            "ops",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=deleted,
        )
    redaction_started_at, redaction_start = datetime.now(UTC), time.monotonic()
    redaction_status, anonymized = "failed", None
    try:
        with context.connection.transaction():
            redacted = context.connection.execute(
                "select anonymize_refused_sign_ins()"
            ).fetchone()
            assert redacted is not None
            anonymized = int(redacted[0])
        redaction_status = "passed"
    finally:
        context.record_step(
            "sign_in_retention",
            "ops",
            started_at=redaction_started_at,
            wall_ms=round((time.monotonic() - redaction_start) * 1000),
            status=redaction_status,
            rows=anonymized,
        )
    callers_started_at, callers_start = datetime.now(UTC), time.monotonic()
    callers_status, callers = "failed", None
    try:
        with context.connection.transaction():
            pruned = context.connection.execute("select sync_caller_prune()").fetchone()
            assert pruned is not None
            callers = int(pruned[0])
        callers_status = "passed"
    finally:
        context.record_step(
            "sync_caller_retention",
            "ops",
            started_at=callers_started_at,
            wall_ms=round((time.monotonic() - callers_start) * 1000),
            status=callers_status,
            rows=callers,
        )
    visits_started_at, visits_start = datetime.now(UTC), time.monotonic()
    visits_status, visits = "failed", None
    try:
        with context.connection.transaction():
            gone = context.connection.execute("select app_visit_prune()").fetchone()
            assert gone is not None
            visits = int(gone[0])
        visits_status = "passed"
    finally:
        context.record_step(
            "app_visit_retention",
            "ops",
            started_at=visits_started_at,
            wall_ms=round((time.monotonic() - visits_start) * 1000),
            status=visits_status,
            rows=visits,
        )
    record_result(
        context,
        [
            {
                "kind": "retention",
                "name": "query_execution",
                "values": {
                    "deleted": deleted,
                    "sign_in_addresses_hashed": anonymized,
                    "sync_callers_deleted": callers,
                    "app_visits_deleted": visits,
                    "ask_uses_deleted": asks,
                    "plans_cleared": plans,
                    "plan_batch_limit": 1000,
                    "plans_remaining": remaining[0],
                },
            }
        ],
    )
