"""The feeds worker beside the builds: its own lock, its own requests and only the
secrets it needs."""

from pathlib import Path

import psycopg
import pytest
from feed_support import TOKEN_NAME, declare
from runner_support import GIT_SHA, SECRET_NAME, write_project
from testkit.postgres import Database

from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.lane_environment import lane_environment, lane_of
from metrics_book_runner.lock import (
    build_lock,
    holds_run_locks,
    take_build_lock,
    take_feeds_lock,
)
from metrics_book_runner.schedule import render_crontab


def test_a_feeds_run_holds_its_lane_and_a_step_of_it_needs_the_build_lock(
    database: Database,
) -> None:
    url = database.url("jobs_rw")
    with (
        psycopg.connect(url, autocommit=True) as feeds,
        psycopg.connect(url, autocommit=True) as build,
    ):
        run_id = records.start_run(
            feeds, job="feeds", trigger="manual", git_sha=GIT_SHA
        )
        assert take_feeds_lock(feeds, 0)
        assert not take_feeds_lock(build, 0)
        # Reading: a build may start, and a step of the feeds run may not.
        assert holds_run_locks(feeds, run_id, fetching=True)
        assert not holds_run_locks(feeds, run_id)
        with build_lock(build, 0) as held:
            assert held
            with build_lock(feeds, 0) as busy:
                assert not busy
        with build_lock(feeds, 0) as held:
            assert held
            assert holds_run_locks(feeds, run_id)
            assert not take_build_lock(build, 0)
        assert take_build_lock(build, 0)
        assert holds_run_locks(feeds, run_id, fetching=True)
        records.finish_run(feeds, run_id, "passed", None)
        assert not holds_run_locks(feeds, run_id, fetching=True)


def test_an_error_inside_a_load_lets_go_of_the_build_lock(database: Database) -> None:
    url = database.url("jobs_rw")
    with (
        psycopg.connect(url, autocommit=True) as feeds,
        psycopg.connect(url, autocommit=True) as build,
    ):
        with pytest.raises(ValueError, match="load"), build_lock(feeds, 0):
            raise ValueError("load")
        assert take_build_lock(build, 0)


def test_each_worker_takes_its_own_requests(database: Database) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:

        def ask(job: str) -> str:
            return records.request_job(connection, job, {}, by="test", trigger="manual")

        feeds, build = ask("feeds"), ask("noop")
        taken = records.take_request(connection, GIT_SHA, feeds=False)
        assert taken is not None and taken.id == build
        assert records.take_request(connection, GIT_SHA, feeds=False) is None
        taken = records.take_request(connection, GIT_SHA, feeds=True)
        assert taken is not None and taken.id == feeds
        assert records.take_request(connection, GIT_SHA, feeds=True) is None
        # A project whose apps declare no feed has one worker, which takes both.
        again = ask("feeds")
        taken = records.take_request(connection, GIT_SHA)
        assert taken is not None and taken.id == again


def test_the_feeds_job_is_hourly_only_where_an_app_declares_a_feed() -> None:
    line = "0 * * * * mbr request feeds --trigger schedule --by schedule"
    assert line in render_crontab((), feeds=True).splitlines()
    assert line not in render_crontab(()).splitlines()


def test_the_feeds_worker_gets_the_apps_credentials_and_no_other_source(
    tmp_path: Path,
) -> None:
    root = write_project(tmp_path / "project")
    declare(root)
    project = load_project(root)
    names = (
        "PATH",
        "DATABASE_URL",
        "MARTS_URI",
        "LOAD_SCRATCH_URI",
        "APP_ORIGINS",
        "PUBLIC_BASE_URL",
        TOKEN_NAME,
        SECRET_NAME,
        "BACKUP_DATABASE_URL",
        "OPENAI_API_KEY",
        "PIPELINES_PSEUDONYMIZE_KEY",
        "REPORT_PREVIEW_PRIVATE_JWK",
        "AUTH_SECRET",
        "SYNC_GRANT_DATABASE_URL",
        "UNDECLARED_SECRET",
    )
    source = dict.fromkeys(names, "synthetic")
    assert lane_of(("mbr", "feeds-worker")) == "feeds"
    assert set(lane_environment("feeds", project, source)) == {
        "PATH",
        "DATABASE_URL",
        "MARTS_URI",
        "LOAD_SCRATCH_URI",
        "APP_ORIGINS",
        "PUBLIC_BASE_URL",
        TOKEN_NAME,
        "MB_LANE",
    }
    for lane in ("sync", "actions", "observer", "scheduler"):
        assert TOKEN_NAME not in lane_environment(lane, project, source)
