import time
from datetime import UTC, datetime

from metrics_book_runner.context import JobContext


def run(context: JobContext) -> None:
    context._confirm_locks("anonymous_prune")
    started_at, start = datetime.now(UTC), time.monotonic()
    deleted, status = None, "failed"
    try:
        with context.connection.transaction():
            row = context.connection.execute(
                "select prune_anonymous_history()"
            ).fetchone()
            assert row is not None
            deleted = int(row[0])
        status = "passed"
    finally:
        context.record_step(
            "anonymous_prune",
            "ops",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=deleted,
        )
