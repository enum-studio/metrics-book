"""A deploy's own chain goes before the catalog its image asks for at the start."""

from datetime import datetime
from pathlib import Path

import psycopg
import pytest
from runner_support import GIT_SHA, Receiver, wait_until
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner import cli, records
from metrics_book_runner.cli import enqueue_deploy_catalog, take_and_run
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import Job, find_job
from metrics_book_runner.lock import take_build_lock

NEXT_SHA = "next-image"
PAST_GRACE = records.DEPLOY_CATALOG_GRACE_SECONDS + 10


@pytest.fixture(autouse=True)
def catalogs(database: Database, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """The SHAs the catalog job ran for, on a deployment that has published."""
    ran: list[str] = []

    def catalog(context: JobContext) -> None:
        ran.append(context.git_sha)
        record_catalog(context.connection, context.run_id, context.git_sha)

    def found(name: str, root: Path) -> Job:
        return catalog if name == "catalog" else find_job(name, root)

    monkeypatch.setattr(cli, "find_job", found)
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute("""with built as (
            insert into run(job,trigger,git_sha,status,finished_at)
            values ('chain','deploy','published-image','passed',now()) returning id
        ) insert into run_step(run_id,name,kind,status,started_at,wall_ms)
            select id,'publish','publish','passed',now(),0 from built""")
    return ran


def connect(database: Database) -> records.Connection:
    return psycopg.connect(database.url("jobs_rw"), autocommit=True)


def record_catalog(connection: records.Connection, run_id: str, git_sha: str) -> None:
    connection.execute(
        "insert into catalog_sync(run_id,git_sha,status,input_hash) "
        "values(%s,%s,'passed','ready')",
        (run_id, git_sha),
    )


def pass_time(database: Database, seconds: float = PAST_GRACE) -> None:
    """Makes every catalog request older, as waiting would."""
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute(
            "update job_request set requested_at = requested_at "
            "- make_interval(secs => %s) where job = 'catalog'",
            (seconds,),
        )


def catalog_runs(
    connection: records.Connection,
) -> list[tuple[str | None, str | None, object]]:
    """Each catalog request's run status, error and the outcome its step names."""
    return connection.execute(
        "select run.status, run.error, (select detail->>'outcome' from run_step "
        "where run_id = run.id and name = 'deploy_catalog') "
        "from job_request q left join run on run.id = q.run_id "
        "where q.job = 'catalog' order by q.requested_at"
    ).fetchall()


UNTAKEN = (None, None, None)


def test_without_a_chain_the_catalog_runs_once_its_grace_period_is_over(
    database: Database, project: Project, catalogs: list[str]
) -> None:
    with connect(database) as worker:
        enqueue_deploy_catalog(worker, GIT_SHA)
        pass_time(database, records.DEPLOY_CATALOG_GRACE_SECONDS - 30)
        assert not take_and_run(worker, project, GIT_SHA)
        assert catalog_runs(worker) == [UNTAKEN]
        pass_time(database, 40)
        assert take_and_run(worker, project, GIT_SHA)
        assert catalog_runs(worker) == [("passed", None, None)]
        # One catalog for each image.
        enqueue_deploy_catalog(worker, GIT_SHA)
        assert not take_and_run(worker, project, GIT_SHA)
    assert catalogs == [GIT_SHA]


@pytest.mark.parametrize("waiting", [False, True], ids=["running", "waiting"])
def test_the_catalog_leaves_the_lock_to_a_chain_of_its_image(
    database: Database, project: Project, catalogs: list[str], waiting: bool
) -> None:
    with (
        connect(database) as worker,
        connect(database) as other,
        connect(database) as deploy,
    ):
        enqueue_deploy_catalog(worker, GIT_SHA)
        chain = records.start_run(
            deploy, job="chain", trigger="deploy", git_sha=GIT_SHA
        )
        assert take_build_lock(other if waiting else deploy, 0)
        pass_time(database)
        for _ in range(2):
            assert not take_and_run(worker, project, GIT_SHA)
        assert catalog_runs(worker) == [UNTAKEN]
        other.execute("select pg_advisory_unlock_all()")
        record_catalog(deploy, chain, GIT_SHA)
        # Its prune still works.
        assert not take_and_run(worker, project, GIT_SHA)
        records.finish_run(deploy, chain, "passed", None)
        assert take_and_run(worker, project, GIT_SHA)
        assert catalog_runs(worker) == [("passed", None, "already_passed")]
        assert not take_and_run(worker, project, GIT_SHA)
    assert catalogs == []


@pytest.mark.parametrize("status", ["passed", "failed"])
def test_a_chain_that_passed_its_catalog_step_leaves_nothing_to_do(
    database: Database, project: Project, catalogs: list[str], status: records.Finished
) -> None:
    with connect(database) as worker, connect(database) as deploy:
        enqueue_deploy_catalog(worker, GIT_SHA)
        chain = records.start_run(
            deploy, job="chain", trigger="manual", git_sha=GIT_SHA
        )
        record_catalog(deploy, chain, GIT_SHA)
        records.finish_run(deploy, chain, status, None)
        pass_time(database)
        assert take_and_run(worker, project, GIT_SHA)
        # A passed deploy run is the image's deployment evidence, which a chain a
        # person started does not give.
        assert catalog_runs(worker) == [("passed", None, "already_passed")]
    assert catalogs == []


@pytest.mark.parametrize("killed", [False, True], ids=["failed", "killed"])
def test_a_chain_that_ends_before_its_catalog_leaves_it_to_the_request(
    database: Database, project: Project, catalogs: list[str], killed: bool
) -> None:
    with connect(database) as worker:
        enqueue_deploy_catalog(worker, GIT_SHA)
        pass_time(database)
        with connect(database) as deploy:
            chain = records.start_run(
                deploy, job="chain", trigger="deploy", git_sha=GIT_SHA
            )
            assert not take_and_run(worker, project, GIT_SHA)
            if not killed:
                records.finish_run(deploy, chain, "failed", "dbt build failed")
        # Postgres drops a killed runner's lock a moment after the client is gone.
        wait_until(lambda: take_and_run(worker, project, GIT_SHA))
        assert catalog_runs(worker) == [("passed", None, None)]
    assert catalogs == [GIT_SHA]


def test_a_chain_of_another_image_does_not_hold_the_catalog(
    database: Database, project: Project, catalogs: list[str]
) -> None:
    with connect(database) as worker, connect(database) as other:
        enqueue_deploy_catalog(worker, GIT_SHA)
        chain = records.start_run(
            other, job="chain", trigger="deploy", git_sha=NEXT_SHA
        )
        record_catalog(other, chain, NEXT_SHA)
        pass_time(database)
        assert take_and_run(worker, project, GIT_SHA)
        assert catalog_runs(worker) == [("passed", None, None)]
    assert catalogs == [GIT_SHA]


def test_a_restart_in_the_grace_period_keeps_the_request_and_its_time(
    database: Database, project: Project, catalogs: list[str]
) -> None:
    def asked(connection: records.Connection) -> list[tuple[datetime]]:
        return connection.execute(
            "select requested_at from job_request where job = 'catalog'"
        ).fetchall()

    with connect(database) as stopped:
        enqueue_deploy_catalog(stopped, GIT_SHA)
        first = asked(stopped)
        assert not take_and_run(stopped, project, GIT_SHA)
    with connect(database) as worker:
        enqueue_deploy_catalog(worker, GIT_SHA)
        enqueue_deploy_catalog(worker, GIT_SHA, periodic_observation=True)
        assert asked(worker) == first
        assert not take_and_run(worker, project, GIT_SHA)
        pass_time(database)
        assert take_and_run(worker, project, GIT_SHA)
    assert catalogs == [GIT_SHA]


def test_other_requests_do_not_wait_for_a_held_catalog(
    database: Database, project: Project, catalogs: list[str]
) -> None:
    with connect(database) as worker:
        enqueue_deploy_catalog(worker, GIT_SHA)
        records.request_job(worker, "noop", {}, by="api", trigger="manual")
        assert take_and_run(worker, project, GIT_SHA)
        assert worker.execute(
            "select run.status from job_request q join run on run.id = q.run_id "
            "where q.job = 'noop'"
        ).fetchall() == [("passed",)]
        assert catalog_runs(worker) == [UNTAKEN]
        # Nor does a catalog that a person asks for.
        records.request_job(worker, "catalog", {}, by="api", trigger="deploy")
        assert take_and_run(worker, project, GIT_SHA)
    assert catalogs == [GIT_SHA]


def test_a_second_deploy_asks_for_itself_and_ends_the_first_one_s_request(
    database: Database,
    project: Project,
    receiver: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    catalogs: list[str],
) -> None:
    monkeypatch.setenv("VICTORIAMETRICS_URL", receiver.url)
    with connect(database) as worker:
        enqueue_deploy_catalog(worker, GIT_SHA)
        enqueue_deploy_catalog(worker, NEXT_SHA)
        # Schedule deadlines count from each image's own request.
        assert worker.execute(
            "select args->>'git_sha' from job_request order by requested_at"
        ).fetchall() == [(GIT_SHA,), (NEXT_SHA,)]
        pass_time(database)
        assert take_and_run(worker, project, NEXT_SHA)
        superseded = ("skipped", records.NEWER_DEPLOY, "newer_deploy")
        assert catalog_runs(worker) == [superseded, UNTAKEN]
        # A skip that monitoring heard of would read as a job that failed.
        assert receiver.received == []
        assert take_and_run(worker, project, NEXT_SHA)
        assert catalog_runs(worker) == [superseded, ("passed", None, None)]
    assert catalogs == [NEXT_SHA]


@pytest.mark.parametrize("cataloged", [True, False], ids=["passed", "failed"])
def test_a_late_chain_that_wins_the_lock_leaves_only_what_it_did_not_do(
    database: Database,
    project: Project,
    monkeypatch: pytest.MonkeyPatch,
    catalogs: list[str],
    cataloged: bool,
) -> None:
    def after_a_late_chain(connection: records.Connection, wait: float) -> bool:
        with connect(database) as deploy:
            chain = records.start_run(
                deploy, job="chain", trigger="deploy", git_sha=GIT_SHA
            )
            assert take_build_lock(deploy, 0)
            if cataloged:
                record_catalog(deploy, chain, GIT_SHA)
            records.finish_run(deploy, chain, "passed" if cataloged else "failed", None)
        return take_build_lock(connection, wait)

    monkeypatch.setattr(cli, "take_build_lock", after_a_late_chain)
    with connect(database) as worker, connect(database) as other:
        enqueue_deploy_catalog(worker, GIT_SHA)
        pass_time(database)
        assert take_and_run(worker, project, GIT_SHA)
        outcome = "already_passed" if cataloged else None
        assert catalog_runs(worker) == [("passed", None, outcome)]
        # The next run gets the lock either way.
        assert take_build_lock(other, 0)
    assert catalogs == ([] if cataloged else [GIT_SHA])


def test_an_image_asks_again_after_a_rollback_took_its_request(
    database: Database, project: Project, catalogs: list[str]
) -> None:
    def asked(connection: records.Connection) -> list[tuple[str]]:
        return connection.execute(
            "select args->>'git_sha' from job_request order by requested_at"
        ).fetchall()

    with connect(database) as worker:
        older = records.start_run(
            worker, job="chain", trigger="deploy", git_sha=GIT_SHA
        )
        record_catalog(worker, older, GIT_SHA)
        records.finish_run(worker, older, "passed", None)
        enqueue_deploy_catalog(worker, NEXT_SHA)
        # The rollback: the older image's worker finds its own catalog passed.
        enqueue_deploy_catalog(worker, GIT_SHA)
        pass_time(database)
        assert take_and_run(worker, project, GIT_SHA)
        assert catalog_runs(worker) == [("passed", None, "already_passed")]
        for _ in range(2):
            enqueue_deploy_catalog(worker, NEXT_SHA)
        assert asked(worker) == [(NEXT_SHA,), (NEXT_SHA,)]
        pass_time(database)
        assert take_and_run(worker, project, NEXT_SHA)
        # Its own worker took this one, so it never asks again, passed or not.
        with psycopg.connect(database.url("migrator")) as owner:
            owner.execute("delete from catalog_sync where git_sha = %s", (NEXT_SHA,))
        enqueue_deploy_catalog(worker, NEXT_SHA)
        assert asked(worker) == [(NEXT_SHA,), (NEXT_SHA,)]
    assert catalogs == [NEXT_SHA]
