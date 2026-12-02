"""Expire stored query results through the database's restricted function."""

import time
from datetime import UTC, datetime

from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.lock import holds_run_locks


def run(context: JobContext) -> None:
    if not holds_run_locks(context.connection, context.run_id, build_only=True):
        raise LockLost("expire_query_results")
    started_at, start = datetime.now(UTC), time.monotonic()
    status, deleted = "failed", None
    try:
        with context.connection.transaction():
            row = context.connection.execute("select expire_query_results()").fetchone()
            assert row is not None
            deleted = int(row[0])
            context.connection.execute("select expire_page_exports()")
        status = "passed"
    finally:
        context.record_step(
            "expire_query_results",
            "expire_results",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=deleted,
        )
