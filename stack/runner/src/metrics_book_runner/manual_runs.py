"""What the build worker keeps true so that a person can start a run
(docs/specs/2026-12-18-run-now.md, S3 and S4b)."""

import time
from collections.abc import Callable

import psycopg

from metrics_book.project import StackConfig
from metrics_book.project.warehouse_spend import manual_run_limit
from metrics_book_runner import records

CHECK_SECONDS = 60.0


def write_limit(connection: records.Connection, stack: StackConfig) -> None:
    """Writes the day's limit, which request_chain holds every start to."""
    connection.execute(
        "insert into chain_limit (manual_runs, setting) values (%s, %s)"
        " on conflict (singleton) do update"
        " set manual_runs = excluded.manual_runs, setting = excluded.setting",
        manual_run_limit(stack),
    )


def due_upkeep(
    stack: StackConfig, clock: Callable[[], float] = time.monotonic
) -> Callable[[records.Connection], None]:
    """What the worker calls when it starts and while it is idle: at most once a
    minute it closes runs whose runner died, so their open request stops refusing
    a new one, and it writes the limit once."""
    checked = float("-inf")
    written = False

    def upkeep(connection: records.Connection) -> None:
        nonlocal checked, written
        if clock() - checked < CHECK_SECONDS:
            return
        checked = clock()
        if not written:
            try:
                write_limit(connection, stack)
                written = True
            except psycopg.errors.UndefinedTable:
                # An upgrade whose api has not migrated yet: the next minute.
                pass
        records.fail_dead_runs(connection)

    return upkeep
