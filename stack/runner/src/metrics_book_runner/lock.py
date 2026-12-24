"""The build lock: one run at a time, across every runner on the app database."""

import time
from collections.abc import Iterator
from contextlib import contextmanager

from metrics_book_runner.records import RUN_LOCK, Connection

# Keyed by hashtext of a name, as the api's migration lock is.
BUILD_LOCK = "metrics_book.build"
SYNC_LOCK = "metrics_book.sync_lane"
FEEDS_LOCK = "metrics_book.feeds_lane"
ACTION_LOCK = "metrics_book.action_lane"
POLL_SECONDS = 0.25
# pg_locks shows a one-key lock's bigint split across classid and objid with
# objsubid 1, and a two-key lock's keys as classid and objid with objsubid 2.
HOLDS_RUN_LOCKS = (
    "select count(*) = 2 and (not %(build_only)s or"
    " (select job from run where id=%(run)s) not in ('sync','model_profiles'))"
    " from pg_locks"
    " where locktype = 'advisory' and granted and pid = pg_backend_pid() and ("
    "  (objsubid = 1 and"
    "   mode = case when (select job from run where id=%(run)s)='model_profiles'"
    "               then 'ShareLock' else 'ExclusiveLock' end and"
    "   ((classid::bigint << 32) | objid::bigint) = hashtext("
    "    case when (select job from run where id=%(run)s)='sync'"
    "    then %(sync)s when %(fetching)s then %(feeds)s else %(build)s end))"
    "  or (objsubid = 2 and"
    "   (classid::int, objid::int) = (hashtext(%(lock)s), hashtext(%(run)s::text))))"
)


def take_build_lock(connection: Connection, max_wait_seconds: float) -> bool:
    """Polls for the lock until max_wait_seconds have passed; True once held.

    The lock belongs to the connection's session, so it is released when the
    run's connection closes, also when the runner dies mid-run.
    """
    return _take_lock(connection, BUILD_LOCK, max_wait_seconds)


def take_model_profile_lock(connection: Connection, max_wait_seconds: float) -> bool:
    """The profile job reads the serving generation and writes profile state only."""
    return _take_lock(connection, BUILD_LOCK, max_wait_seconds, shared=True)


def _take_lock(
    connection: Connection, name: str, max_wait_seconds: float, *, shared: bool = False
) -> bool:
    deadline = time.monotonic() + max_wait_seconds
    statement = (
        "select pg_try_advisory_lock_shared(hashtext(%s))"
        if shared
        else "select pg_try_advisory_lock(hashtext(%s))"
    )
    while True:
        row = connection.execute(statement, (name,)).fetchone()
        if row is not None and row[0]:
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(POLL_SECONDS, remaining))


def holds_run_locks(
    connection: Connection,
    run_id: str,
    *,
    build_only: bool = False,
    fetching: bool = False,
) -> bool:
    """True while the session holds its recorded lane and run_id's run lock.

    fetching asks for the feeds lane instead: a feeds run holds that one while it
    reads its apps, and a step of it still needs the build lock like any other.

    A session that ends, as every one does when Postgres restarts, lets go of
    both while its job runs on, and the next runner takes the build lock.
    """
    keys = {"build": BUILD_LOCK, "sync": SYNC_LOCK, "lock": RUN_LOCK, "run": run_id}
    row = connection.execute(
        HOLDS_RUN_LOCKS,
        {
            **keys,
            "feeds": FEEDS_LOCK,
            "build_only": build_only,
            "fetching": fetching,
        },
    ).fetchone()
    return row is not None and bool(row[0])


def take_sync_lock(connection: Connection, max_wait_seconds: float = 0) -> bool:
    return _take_lock(connection, SYNC_LOCK, max_wait_seconds)


def take_action_lock(connection: Connection) -> bool:
    """One worker sends actions at a time. It never waits for a sync, nor a sync for
    it."""
    return _take_lock(connection, ACTION_LOCK, 0)


def take_feeds_lock(connection: Connection, max_wait_seconds: float) -> bool:
    """One feeds run at a time. It never keeps a build from starting."""
    return _take_lock(connection, FEEDS_LOCK, max_wait_seconds)


@contextmanager
def build_lock(connection: Connection, max_wait_seconds: float) -> Iterator[bool]:
    """Holds the build lock for one load inside a longer run; False if it stayed
    held. A run that lost a step's containment never gets here again: its locks
    stay with the session, so nothing builds beside the survivors."""
    if not take_build_lock(connection, max_wait_seconds):
        yield False
        return
    try:
        yield True
    except Exception:
        _release_build_lock(connection)
        raise
    _release_build_lock(connection)


def _release_build_lock(connection: Connection) -> None:
    if not connection.broken:
        connection.execute("select pg_advisory_unlock(hashtext(%s))", (BUILD_LOCK,))
