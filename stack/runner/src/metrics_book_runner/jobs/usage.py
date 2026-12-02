"""Roll audit reads up into the usage tables through the database's function.

The runner's role may call `usage_rollup()` and nothing else here: it never
selects `audit_event` itself.
"""

import time
from datetime import UTC, datetime

from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.lock import holds_run_locks

# usage_rollup() reads at most this many audit rows a call; a call that read
# that many may have left more behind.
BATCH_ROWS = 200_000
# A run makes at most this many calls, so one run never runs long. The next
# hourly run continues from the watermark.
MAX_BATCHES = 20


def run(context: JobContext) -> None:
    if not holds_run_locks(context.connection, context.run_id, build_only=True):
        raise LockLost("usage")
    started_at, start = datetime.now(UTC), time.monotonic()
    status = "failed"
    batches = rows_read = upserted = days = 0
    purged = {"usage_read": 0, "usage_day": 0, "search_miss": 0}
    watermark: int | None = None
    try:
        while batches < MAX_BATCHES:
            with context.connection.transaction():
                row = context.connection.execute(
                    "select public.usage_rollup()"
                ).fetchone()
            assert row is not None
            result = row[0]
            batches += 1
            rows_read += int(result["rows_read"])
            upserted += int(result["usage_read_upserted"])
            days += int(result["days_recomputed"])
            for name in purged:
                purged[name] += int(result["purged"][name])
            watermark = int(result["watermark"])
            if int(result["rows_read"]) < BATCH_ROWS:
                break
        status = "passed"
    finally:
        context.record_step(
            "usage",
            "ops",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=rows_read,
            detail={
                "batches": batches,
                "rows_read": rows_read,
                "usage_read_upserted": upserted,
                "days_recomputed": days,
                "purged": purged,
                "watermark": watermark,
            },
        )
