import time
from collections.abc import Callable

import psycopg
import pytest
from testkit.postgres import Database

from metrics_book_runner.lock import (
    holds_run_locks,
    take_build_lock,
    take_model_profile_lock,
    take_sync_lock,
)
from metrics_book_runner.records import Connection, start_run


@pytest.mark.parametrize("take_lock", [take_build_lock, take_sync_lock])
def test_a_second_session_waits_out_max_wait_then_gives_up(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    take_lock: Callable[[Connection, float], bool],
) -> None:
    url = database.url("jobs_rw")
    with (
        psycopg.connect(url, autocommit=True) as holder,
        psycopg.connect(url, autocommit=True) as waiter,
    ):
        assert take_lock(holder, 0)
        ticks = iter([0.0, 0.25, 0.999, 1.0])
        sleeps: list[float] = []
        with monkeypatch.context() as clock:
            clock.setattr(time, "monotonic", lambda: next(ticks))
            clock.setattr(time, "sleep", sleeps.append)
            assert not take_lock(waiter, 1)
        assert sleeps == pytest.approx([0.25, 0.001])


@pytest.mark.parametrize("take_lock", [take_build_lock, take_sync_lock])
def test_the_lock_is_free_once_its_session_ends(
    database: Database, take_lock: Callable[[Connection, float], bool]
) -> None:
    url = database.url("jobs_rw")
    with psycopg.connect(url, autocommit=True) as waiter:
        with psycopg.connect(url, autocommit=True) as holder:
            assert take_lock(holder, 0)
            assert not take_lock(waiter, 0)

        assert take_lock(waiter, 1)


def test_sync_lock_defaults_to_one_try_without_sleeping(
    database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = database.url("jobs_rw")
    with (
        psycopg.connect(url, autocommit=True) as holder,
        psycopg.connect(url, autocommit=True) as waiter,
    ):
        assert take_sync_lock(holder)
        sleeps: list[float] = []
        with monkeypatch.context() as clock:
            clock.setattr(time, "monotonic", lambda: 0.0)
            clock.setattr(time, "sleep", sleeps.append)
            assert not take_sync_lock(waiter)
        assert sleeps == []


def test_profile_lock_allows_readers_but_never_allows_publish(
    database: Database,
) -> None:
    url = database.url("jobs_rw")
    with (
        psycopg.connect(url, autocommit=True) as profiler,
        psycopg.connect(url, autocommit=True) as publisher,
    ):
        run = start_run(
            profiler, job="model_profiles", trigger="manual", git_sha="f" * 40
        )
        assert take_model_profile_lock(profiler, 0)
        assert holds_run_locks(profiler, run)
        assert not holds_run_locks(profiler, run, build_only=True)
        with publisher.transaction():
            assert publisher.execute(
                "select pg_try_advisory_xact_lock_shared(hashtext(%s))",
                ("metrics_book.build",),
            ).fetchone() == (True,)
        assert not take_build_lock(publisher, 0)
    with psycopg.connect(url, autocommit=True) as after:
        assert take_build_lock(after, 0)
