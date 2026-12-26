import json
import os
import pkgutil
import selectors
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from signal import SIGINT, SIGTERM
from types import SimpleNamespace
from typing import cast

import psycopg
import pytest
from lane_environment_support import embedded_lane_entry
from psycopg.rows import dict_row
from runner_support import GIT_SHA, Receiver, mbr, wait_until, write_job, write_project
from testkit import runner
from testkit.postgres import Database
from typer.testing import CliRunner

from metrics_book.dev.process import SubprocessExecutor
from metrics_book.ops import CHAIN_PENDING
from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project, load_project
from metrics_book_runner import cli, descendants, jobs, records
from metrics_book_runner.cli import (
    app,
    build_lane_quiet,
    enqueue_deploy_catalog,
    execute,
    supervise,
    take_and_run,
)
from metrics_book_runner.descendants import LaneCleanup
from metrics_book_runner.jobs import JobError, find_job
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal

# Every job the runner ships, found as it finds them, so a new core job
# changes no assertion here.
CORE_JOBS = sorted(module.name for module in pkgutil.iter_modules(jobs.__path__))


def runs(database: Database) -> list[dict[str, object]]:
    with (
        psycopg.connect(database.url("jobs_rw")) as connection,
        connection.cursor(row_factory=dict_row) as cursor,
    ):
        cursor.execute("select * from run order by status")
        return cursor.fetchall()


def run_of(database: Database, request_id: str) -> dict[str, object]:
    with (
        psycopg.connect(database.url("jobs_rw")) as connection,
        connection.cursor(row_factory=dict_row) as cursor,
    ):
        cursor.execute(
            "select run.* from job_request join run on run.id = job_request.run_id "
            "where job_request.id = %s",
            (request_id,),
        )
        run = cursor.fetchone()
    assert run is not None, f"request {request_id} has no run"
    return run


def request(*arguments: str) -> str:
    result = CliRunner().invoke(app, ["request", *arguments])
    assert result.exit_code == 0, result.output
    return result.stdout.strip()


def take_all(database: Database, project: Project) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        while take_and_run(connection, project, GIT_SHA):
            pass


def published_build(database: Database) -> None:
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute("""with built as (
            insert into run(job,trigger,git_sha,status,finished_at)
            values ('chain','deploy','published-image','passed',now()) returning id
        ) insert into run_step(run_id,name,kind,status,started_at,wall_ms)
            select id,'publish','publish','passed',now(),0 from built""")


@pytest.mark.parametrize("published", [False, True])
def test_concurrent_deploy_starts_enqueue_once_per_image(
    database: Database, published: bool
) -> None:
    if published:
        published_build(database)

    def enqueue(sha: str) -> None:
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
            enqueue_deploy_catalog(connection, sha)

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(enqueue, [GIT_SHA] * 4))
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        rows = connection.execute(
            "select job, trigger, args from job_request"
        ).fetchall()
        assert rows == [
            ("catalog" if published else "noop", "deploy", {"git_sha": GIT_SHA})
        ]
        if published:
            # Past the time it leaves to the deploy's own chain.
            with psycopg.connect(database.url("migrator")) as owner:
                owner.execute(
                    "update job_request set requested_at=now()-interval '1 hour'"
                )
        # A taken request still counts for this image, even before its sync passes.
        assert records.take_request(connection, GIT_SHA) is not None
    enqueue(GIT_SHA)
    enqueue("next-image")
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select args->>'git_sha' from job_request order by requested_at"
        ).fetchall() == [(GIT_SHA,), ("next-image",)]


def test_deploy_skips_a_passed_image_or_an_already_queued_catalog(
    database: Database,
) -> None:
    published_build(database)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="catalog", trigger="manual", git_sha=GIT_SHA
        )
        connection.execute(
            "insert into catalog_sync (run_id, git_sha, status, input_hash) "
            "values (%s, %s, 'passed', %s)",
            (run_id, GIT_SHA, "unchanged"),
        )
        enqueue_deploy_catalog(connection, GIT_SHA)
        assert connection.execute("select count(*) from job_request").fetchone() == (0,)
        records.request_job(connection, "catalog", {}, by="api", trigger="manual")
        enqueue_deploy_catalog(connection, "next-image")
        assert connection.execute("select count(*) from job_request").fetchone() == (1,)


def test_fresh_deploy_anchor_passes_and_does_not_suppress_catalog_after_publish(
    database: Database, project: Project
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        assert connection.execute(
            "select count(*) from job_request where job='catalog'"
        ).fetchone() == (0,)
    take_all(database, project)
    assert [(row["job"], row["status"]) for row in runs(database)] == [
        ("noop", "passed")
    ]
    published_build(database)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        for _ in range(2):
            enqueue_deploy_catalog(connection, GIT_SHA)
        assert connection.execute(
            "select job, count(*) from job_request group by job order by job"
        ).fetchall() == [("catalog", 1), ("noop", 1)]


@pytest.mark.parametrize("catalog_passed", [True, False])
def test_observer_leaves_the_live_publish_to_its_chain(
    database: Database, catalog_passed: bool
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as observer:
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
            run_id = records.start_run(
                worker, job="chain", trigger="manual", git_sha=GIT_SHA
            )
            worker.execute(
                "insert into run_step(run_id,name,kind,status,started_at,wall_ms) "
                "values(%s,'publish','publish','passed',now(),0)",
                (run_id,),
            )
            enqueue_deploy_catalog(observer, GIT_SHA, periodic_observation=True)
            assert observer.execute("select job from job_request").fetchall() == []
            if catalog_passed:
                worker.execute(
                    "insert into catalog_sync(run_id,git_sha,status,input_hash) "
                    "values(%s,%s,'passed','ready')",
                    (run_id, GIT_SHA),
                )
                records.finish_run(worker, run_id, "passed", None)
        # Closing a worker that never finished leaves its status running but
        # releases the run lock. The observer must recover that catalog.
        for _ in range(2):
            enqueue_deploy_catalog(observer, GIT_SHA, periodic_observation=True)
        assert observer.execute("select job from job_request").fetchall() == (
            [] if catalog_passed else [("catalog",)]
        )


def test_benchmark_publication_does_not_start_a_live_deploy_catalog(
    database: Database,
) -> None:
    published_build(database)
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute("update run set job='bench',trigger='bench',scale=1")
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        assert connection.execute("select job from job_request").fetchall() == [
            ("noop",)
        ]


def test_worker_start_as_jobs_rw_runs_a_queued_job(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        connection.execute(
            "insert into catalog_sync(git_sha,status,input_hash) "
            "values(%s,'passed','ready')",
            (GIT_SHA,),
        )
        asked = records.request_job(connection, "noop", {}, by="test", trigger="manual")
    jobs_runner.load(project.root)
    worker = jobs_runner.console("worker")
    try:
        wait_until(
            lambda: any(
                run["job"] == "noop" and run["status"] == "passed"
                for run in runs(database)
            )
        )
    finally:
        worker.send_signal(SIGTERM)
        output = worker.communicate(timeout=15)[0]
    assert worker.returncode == 128 + SIGTERM, output
    assert run_of(database, asked)["status"] == "passed"


@pytest.mark.parametrize("appears", [True, False])
def test_migration_wait_is_bounded_and_has_no_traceback(
    database: Database, appears: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    import typer

    from metrics_book_runner.cli import wait_for_migrations

    said = threading.Event()
    echo = typer.echo

    def echo_and_say(message: object, *, err: bool = False) -> None:
        echo(message, err=err)
        said.set()

    monkeypatch.setattr(typer, "echo", echo_and_say)
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute("create schema migration_wait")
        owner.execute("grant usage on schema migration_wait to jobs_rw")
        try:
            with psycopg.connect(
                database.url("jobs_rw"),
                autocommit=True,
                options="-c search_path=migration_wait",
            ) as connection:
                probe = typer.Typer()

                @probe.command()
                def wait() -> None:
                    wait_for_migrations(connection, timeout_seconds=3)

                with ThreadPoolExecutor(max_workers=1) as threads:
                    future = threads.submit(CliRunner().invoke, probe, [])
                    if appears:
                        # Only once it waits: on a busy host its first look is late.
                        assert said.wait(timeout=10)
                        owner.execute(
                            "create table migration_wait.job_request(id integer)"
                        )
                    result = future.result(timeout=6)
                assert result.exit_code == (0 if appears else 1), result.output
                assert result.output.count("Waiting for the api's migrations") == 1
                assert "Traceback" not in result.output
                if not appears:
                    assert "300" not in result.output
                    assert "migrations did not finish" in result.output
        finally:
            owner.execute("drop schema migration_wait cascade")


def test_worker_waits_before_enqueueing_on_first_start(
    database: Database, project: Project
) -> None:
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute("alter table job_request rename to migration_pending_request")
        worker = mbr("worker")
        try:
            assert worker.stdout is not None
            first_lines = ""
            deadline = time.monotonic() + 15
            with selectors.DefaultSelector() as ready:
                ready.register(worker.stdout, selectors.EVENT_READ)
                while "Waiting for the api's migrations" not in first_lines:
                    assert time.monotonic() < deadline
                    if ready.select(0.2):
                        first_lines += worker.stdout.readline()
            # Remaining blocked while migrations are absent is the subject.
            time.sleep(2.5)
            assert worker.poll() is None
        finally:
            owner.execute("alter table migration_pending_request rename to job_request")
            worker.send_signal(SIGTERM)
            output = first_lines + worker.communicate(timeout=15)[0]
    assert "UndefinedTable" not in output
    assert "Traceback" not in output
    assert "Waiting for the api's migrations" in output


def test_restore_worker_waits_for_api_migrations(
    database: Database,
    project: Project,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from contextlib import nullcontext

    import metrics_book_runner.cli as runner_cli
    import metrics_book_runner.restore as restore

    class RestoreRequestsReachedError(Exception):
        pass

    ready = tmp_path / "restore-ready"
    original_path = Path
    monkeypatch.setattr(
        runner_cli,
        "Path",
        lambda path: ready if path == "/tmp/restore-ready" else original_path(path),
    )
    monkeypatch.setattr(runner_cli, "stoppable", nullcontext)
    monkeypatch.setattr(restore, "terminate", lambda: None)
    monkeypatch.setattr(restore, "target", lambda: (nullcontext(), None))
    monkeypatch.setattr(restore, "end_other_sessions", lambda _: None)
    for name in (
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
    ):
        monkeypatch.setenv(name, "test-only")
    monkeypatch.setenv("RESTORE_REQUEST_DATABASE_URL", database.url("jobs_rw"))

    waiting = threading.Event()
    original_echo = runner_cli.typer.echo

    def observe_wait(message: object, **kwargs: object) -> None:
        original_echo(message, **kwargs)
        if message == "Waiting for the api's migrations":
            waiting.set()

    monkeypatch.setattr(runner_cli.typer, "echo", observe_wait)
    entered_requests = threading.Event()
    continue_worker = threading.Event()

    def take_requests(*_: object, **__: object) -> bool:
        entered_requests.set()
        assert continue_worker.wait(timeout=10)
        raise RestoreRequestsReachedError

    monkeypatch.setattr(runner_cli, "take_and_run", take_requests)

    def run_restore_worker() -> None:
        try:
            runner_cli.restore_worker()
        except RestoreRequestsReachedError:
            return

    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute("alter table job_request rename to migration_pending_request")
        try:
            with ThreadPoolExecutor(max_workers=1) as threads:
                future = threads.submit(run_restore_worker)
                assert waiting.wait(timeout=5)
                # Remaining blocked while migrations are absent is the subject.
                time.sleep(2.5)
                assert not entered_requests.is_set()
                assert not ready.exists()
                owner.execute(
                    "alter table migration_pending_request rename to job_request"
                )
                assert entered_requests.wait(timeout=5)
                assert ready.is_file()
                continue_worker.set()
                future.result(timeout=5)
        finally:
            continue_worker.set()
            owner.execute(
                "alter table if exists migration_pending_request rename to job_request"
            )


def test_catalog_inserts_and_worker_start_share_an_advisory_lock(
    database: Database,
) -> None:
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as writer,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as starter,
        writer.transaction(),
    ):
        records.request_job(writer, "catalog", {}, by="test", trigger="manual")
        starter.execute("set lock_timeout='100ms'")
        with pytest.raises(psycopg.errors.LockNotAvailable):
            enqueue_deploy_catalog(starter, GIT_SHA)


def test_of_two_runs_at_once_one_runs_and_one_is_skipped(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    schedule = {"job": "noop", "cron": "0 * * * *", "max_wait_seconds": 2}
    write_project(project.root, schedules=[schedule])
    # Each holds the lock for longer than the other may wait for it.
    holding = json.dumps({"seconds": 5})

    jobs_runner.load(project.root)
    both = [jobs_runner.console("run", "noop", "--args", holding) for _ in range(2)]
    output = [process.communicate(timeout=30)[0] for process in both]

    assert sorted(process.returncode for process in both) == [0, 75], output
    passed, skipped = runs(database)
    assert (passed["status"], skipped["status"]) == ("passed", "skipped")
    assert passed["trigger"] == skipped["trigger"] == "manual"
    assert passed["error"] is None
    assert skipped["error"] == "another run held the build lock for all of 2 seconds"


def test_a_job_that_raises_is_recorded_failed_with_its_error(
    database: Database, project: Project
) -> None:
    write_job(project.root, "explode", 'raise ValueError("scale 0 is too small")')

    outcome = execute(project, "explode", trigger="deploy", arguments={})

    assert (outcome.status, outcome.exit_code) == ("failed", 1)
    (run,) = runs(database)
    assert (run["job"], run["trigger"]) == ("explode", "deploy")
    assert run["status"] == "failed"
    assert run["error"] == "ValueError: scale 0 is too small"
    assert run["finished_at"] is not None


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [("pass\n", "passed", 0), ('raise RuntimeError("no rows")\n', "failed", 1)],
)
def test_run_with_json_prints_one_document_apart_from_the_job_s_output(
    database: Database, project: Project, body: str, status: str, code: int
) -> None:
    write_job(project.root, "talks", 'print("from the job")\n' + body)
    with embedded_lane_entry():
        result = CliRunner().invoke(app, ["run", "talks", "--json"])

    assert result.exit_code == code, result.output
    document = json.loads(result.stdout)
    assert document["command"] == "mbr run"
    assert document["ok"] is (status == "passed")
    assert (document["job"], document["status"]) == ("talks", status)
    assert document["run_id"] == str(runs(database)[0]["id"])
    assert [refusal["code"] for refusal in document["refusals"]] == (
        [] if status == "passed" else ["run.failed"]
    )
    assert "from the job" in result.stderr


def test_run_with_json_keeps_a_child_s_output_off_stdout(
    database: Database, project: Project, capfd: pytest.CaptureFixture[str]
) -> None:
    write_job(project.root, "shell", 'os.system("echo from a child")\n')
    capfd.readouterr()
    with embedded_lane_entry():
        result = CliRunner().invoke(app, ["run", "shell", "--json"])

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["status"] == "passed"
    written = capfd.readouterr()
    assert "from a child" in written.err
    assert "from a child" not in written.out


@pytest.mark.parametrize(
    ("arguments", "said"),
    [
        (["nope"], "there is no job 'nope'"),
        (["noop", "--args", "not json"], "--args is not JSON"),
        (["noop", "--trigger", "cron"], "--trigger is one of"),
    ],
)
def test_run_with_json_answers_an_exit_before_the_run_in_json_too(
    project: Project, arguments: list[str], said: str
) -> None:
    with embedded_lane_entry():
        result = CliRunner().invoke(app, ["run", *arguments, "--json"])

    assert result.exit_code == 2, result.output
    document = json.loads(result.stdout)
    assert (document["ok"], document["run_id"]) == (False, None)
    (refusal,) = document["refusals"]
    assert refusal["code"] == "run.failed"
    assert said in refusal["rule"]


def test_an_unknown_job_is_refused_naming_the_known_ones(project: Project) -> None:
    write_job(project.root, "load_shop", "pass")

    result = CliRunner().invoke(app, ["request", "lod_shop"])

    assert result.exit_code == 2
    known = ", ".join(sorted([*CORE_JOBS, "load_shop"]))
    assert f"there is no job 'lod_shop'; the jobs are: {known}" in result.output


def test_a_project_job_may_not_take_a_core_job_s_name(project: Project) -> None:
    write_job(project.root, "noop", "pass")

    with pytest.raises(JobError, match=r"jobs/noop\.py takes the name of a core job"):
        find_job("noop", project.root)


def test_a_run_takes_its_request_s_trigger_never_its_requester_s_name(
    database: Database, project: Project
) -> None:
    by_schedule = request("noop", "--by", "schedule")
    deploy = request("noop", "--trigger", "deploy", "--by", "martin")

    take_all(database, project)

    asked = run_of(database, by_schedule)
    assert (asked["trigger"], asked["status"]) == ("manual", "passed")
    assert run_of(database, deploy)["trigger"] == "deploy"


@pytest.mark.usefixtures("signal_handlers")
def test_a_worker_without_git_sha_refuses_to_start_and_takes_nothing(
    database: Database, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    request("noop")
    monkeypatch.delenv("GIT_SHA")

    with embedded_lane_entry():
        result = CliRunner().invoke(app, ["worker"])

    assert result.exit_code == 2
    assert "GIT_SHA is not set" in result.output
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute("select taken_at from job_request").fetchall() == [
            (None,)
        ]


@pytest.mark.usefixtures("signal_handlers")
@pytest.mark.parametrize(
    ("raised", "expected"),
    [
        (
            WarehouseError(
                "export_permissions",
                field="/store/marts",
                value=1000,
                suggestion="set the ACL",
            ),
            {
                "code": "export_permissions",
                "field": "/store/marts",
                "value": 1000,
                "suggestion": "set the ACL",
            },
        ),
        (
            WarehouseRefusal(
                "export_copy_failed",
                field="bytes",
                value=7,
                rule="a copy must fit",
                suggestion="free disk",
            ),
            {
                "code": "export_copy_failed",
                "field": "bytes",
                "value": 7,
                "rule": "a copy must fit",
                "suggestion": "free disk",
            },
        ),
    ],
)
def test_a_sync_startup_refusal_names_what_it_measured(
    database: Database,
    project: Project,
    monkeypatch: pytest.MonkeyPatch,
    raised: WarehouseError,
    expected: dict[str, object],
) -> None:
    def refuse(_project: Project) -> list[list[str]]:
        raise raised

    monkeypatch.setattr("metrics_book_runner.sync_startup.delivery_commands", refuse)

    result = CliRunner().invoke(app, ["worker", "--with-scheduler"])

    assert result.exit_code == 1
    assert json.loads(result.output) == {"stage": "sync_startup_refused", **expected}


def test_a_worker_stopped_while_waiting_for_the_lock_records_its_run_skipped(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    def taken() -> bool:
        with psycopg.connect(database.url("jobs_rw")) as connection:
            row = connection.execute(
                "select taken_at from job_request where id = %s", (asked,)
            ).fetchone()
        return row is not None and row[0] is not None

    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as holder:
        assert take_build_lock(holder, 0)
        asked = request("noop")
        jobs_runner.load(project.root)
        worker = jobs_runner.console("worker")
        wait_until(taken)
        # Taken; a moment more and it is polling for the lock.
        time.sleep(0.5)
        worker.send_signal(SIGTERM)
        output = worker.communicate(timeout=30)[0]

    assert worker.returncode == 128 + SIGTERM, output
    run = run_of(database, asked)
    assert (run["status"], run["error"]) == (
        "skipped",
        "stopped while waiting for the lock",
    )
    assert run["finished_at"] is not None
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select job, trigger, args from job_request where trigger = 'deploy'"
        ).fetchall() == [("noop", "deploy", {"git_sha": GIT_SHA})]


def test_the_next_run_to_hold_the_lock_fails_a_run_whose_runner_was_killed(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    write_job(
        project.root,
        "hang",
        'import signal\nopen(context.args["mark"], "w").close()\nsignal.pause()',
    )
    mark = jobs_runner.folder() / "running"
    jobs_runner.load(project.root)
    killed = jobs_runner.console(
        "run", "hang", "--args", json.dumps({"mark": str(mark)})
    )
    wait_until(mark.exists)
    (lane,) = killed.children()
    jobs_runner.signal(lane, signal.SIGKILL)
    assert killed.wait(timeout=20) == 137

    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as waiter:
        # A live runner still waiting for the lock keeps its run.
        waiting = records.start_run(
            waiter, job="noop", trigger="manual", git_sha=GIT_SHA
        )
        outcome = execute(
            project, "noop", trigger="manual", arguments={}, max_wait_seconds=10
        )
        statuses = {str(run["id"]): run for run in runs(database)}

    assert outcome.status == "passed"
    assert statuses[waiting]["status"] == "running"
    (dead,) = [run for run in statuses.values() if run["job"] == "hang"]
    assert (dead["status"], dead["error"]) == ("failed", "the runner stopped mid-run")
    assert dead["finished_at"] is not None


@pytest.mark.parametrize("work", ["job", "step"])
def test_killing_the_console_stops_its_lane_and_releases_the_run(
    database: Database, project: Project, jobs_runner: runner.Runner, work: str
) -> None:
    step = """import os, pathlib, signal, subprocess, sys
child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()'])
pathlib.Path(sys.argv[1]).write_text(str(child.pid))
signal.pause()
"""
    body = (
        'import signal\nopen(context.args["mark"], "w").close()\nsignal.pause()'
        if work == "job"
        else 'import sys\ncontext.run_step("hang", "dlt_pipeline", '
        f'[sys.executable, "-c", {step!r}, context.args["mark"]])'
    )
    write_job(
        project.root,
        "hang",
        body,
    )
    mark = jobs_runner.folder() / "running"
    jobs_runner.load(project.root)
    console = jobs_runner.console(
        "run", "hang", "--args", json.dumps({"mark": str(mark)})
    )
    wait_until(mark.exists)
    descendant = None
    if work == "step":
        wait_until(lambda: bool(mark.read_text()))
        descendant = int(mark.read_text())
    (lane,) = console.children()
    console.kill()
    assert console.wait(timeout=20) == -signal.SIGKILL
    jobs_runner.wait_gone(lane, timeout=20)
    # Live, not a zombie, in the console's session after it died.
    assert not console.session()
    if descendant is not None:
        assert not jobs_runner.processes("alive", descendant)
    (failed,) = runs(database)
    assert (failed["status"], failed["error"]) == ("failed", "stopped by SIGTERM")
    assert failed["finished_at"] is not None
    outcome = execute(
        project, "noop", trigger="manual", arguments={}, max_wait_seconds=10
    )
    assert outcome.status == "passed"


def test_a_run_stopped_mid_job_is_recorded_and_reported_failed(
    database: Database,
    project: Project,
    jobs_runner: runner.Runner,
    container_receiver: Receiver,
) -> None:
    write_job(
        project.root,
        "hang",
        'import signal\nopen(context.args["mark"], "w").close()\nsignal.pause()',
    )
    mark = jobs_runner.folder() / "running"
    jobs_runner.load(project.root)
    stopped = jobs_runner.console(
        "run",
        "hang",
        "--args",
        json.dumps({"mark": str(mark)}),
        environment={
            "VICTORIAMETRICS_URL": (
                f"http://victoriametrics:{container_receiver.server_port}"
            )
        },
    )
    wait_until(mark.exists)
    stopped.send_signal(SIGTERM)
    output = stopped.communicate(timeout=30)[0]

    assert stopped.returncode == 128 + SIGTERM, output
    (run,) = runs(database)
    assert (run["status"], run["error"]) == ("failed", "stopped by SIGTERM")
    ((_, _, body),) = container_receiver.received
    assert 'job_exit_code{job="hang"} 1' in body


# Between its steps the job hands the test its database session, which the
# test ends as a Postgres restart would, taking the run's locks with it.
BETWEEN_STEPS = """import pathlib, sys, time
mark = pathlib.Path(context.args["mark"])
context.run_step("first", "dlt_pipeline", [sys.executable, "-c", "pass"])
(pid,) = context.connection.execute("select pg_backend_pid()").fetchone()
mark.write_text(str(pid))
while mark.exists():
    time.sleep(0.05)
touch = f"open({context.args['second']!r}, 'w').close()"
# A job's own except Exception must not swallow the lost lock and go on.
try:
    context.run_step("second", "dlt_pipeline", [sys.executable, "-c", touch])
except Exception:
    pass
"""


def test_a_run_that_lost_its_session_starts_no_further_step(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    write_job(project.root, "two_steps", BETWEEN_STEPS)
    marks = jobs_runner.folder()
    mark, second = marks / "between", marks / "second"
    arguments = json.dumps({"mark": str(mark), "second": str(second)})
    jobs_runner.load(project.root)
    lost = jobs_runner.console("run", "two_steps", "--args", arguments)
    wait_until(lambda: mark.exists() and mark.read_text() != "")
    with psycopg.connect(database.url("postgres"), autocommit=True) as admin:
        admin.execute("select pg_terminate_backend(%s, 5000)", (int(mark.read_text()),))
    mark.unlink()
    output = lost.communicate(timeout=30)[0]

    assert lost.returncode == 1, output
    assert "stopped before step second" in output
    assert not second.exists()
    # The next runner fails the run, which no longer runs alongside it.
    outcome = execute(
        project, "noop", trigger="manual", arguments={}, max_wait_seconds=10
    )
    assert outcome.status == "passed"
    (dead,) = [run for run in runs(database) if run["job"] == "two_steps"]
    assert (dead["status"], dead["error"]) == ("failed", "the runner stopped mid-run")
    with psycopg.connect(database.url("jobs_rw")) as connection:
        steps = connection.execute("select name from run_step").fetchall()
    assert steps == [("first",)]


def test_a_worker_fails_a_request_for_a_job_it_cannot_find_and_carries_on(
    database: Database, project: Project
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        # The api asks for jobs by name, not knowing which the project has.
        gone = records.request_job(connection, "gone", {}, by="api", trigger="manual")
        then = records.request_job(connection, "noop", {}, by="api", trigger="manual")

    take_all(database, project)

    run = run_of(database, gone)
    assert (run["status"], run["error"]) == (
        "failed",
        f"there is no job 'gone'; the jobs are: {', '.join(CORE_JOBS)}",
    )
    assert run_of(database, then)["status"] == "passed"


@pytest.mark.parametrize("job", ["noop", "gone"])
def test_a_worker_fails_a_run_whose_secrets_file_cannot_be_read_and_carries_on(
    database: Database, project: Project, job: str
) -> None:
    manifest = project.root / "secrets.yml"
    manifest.unlink()
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        broken = records.request_job(connection, job, {}, by="api", trigger="manual")
        then = records.request_job(connection, "noop", {}, by="api", trigger="manual")
        assert take_and_run(connection, project, GIT_SHA)

        failed = run_of(database, broken)
        assert failed["status"] == "failed"
        assert f"{manifest} is missing" in str(failed["error"])
        assert failed["finished_at"] is not None

        write_project(project.root)
        assert take_and_run(connection, project, GIT_SHA)
    assert run_of(database, then)["status"] == "passed"


def test_a_scheduled_request_older_than_its_max_wait_is_skipped_not_run_late(
    database: Database, project: Project
) -> None:
    schedule = {"job": "noop", "cron": "0 * * * *", "max_wait_seconds": 60}
    project = load_project(write_project(project.root, schedules=[schedule]))
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        late = records.request_job(
            connection, "noop", {}, by="schedule", trigger="schedule"
        )
        asked = records.request_job(connection, "noop", {}, by="api", trigger="manual")
        with psycopg.connect(database.url("migrator"), autocommit=True) as fixture:
            fixture.execute(
                "update job_request set requested_at = now() - interval '2 minutes'"
            )

    take_all(database, project)

    run = run_of(database, late)
    assert (run["status"], run["error"]) == (
        "skipped",
        "waited past max_wait_seconds in the queue",
    )
    assert run_of(database, asked)["status"] == "passed"


def test_a_scheduled_request_waits_for_the_lock_only_what_is_left_of_max_wait(
    database: Database, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    schedule = {"job": "noop", "cron": "0 * * * *", "max_wait_seconds": 60}
    project = load_project(write_project(project.root, schedules=[schedule]))
    waits: list[float] = []

    def observed_lock(connection: records.Connection, max_wait_seconds: float) -> bool:
        waits.append(max_wait_seconds)
        return take_build_lock(connection, max_wait_seconds)

    monkeypatch.setattr(cli, "take_build_lock", observed_lock)
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as holder,
        psycopg.connect(database.url("jobs_rw")) as requester,
        requester.transaction(),
    ):
        asked = records.request_job(holder, "noop", {}, by="cron", trigger="schedule")
        # PostgreSQL's transaction clock fixes queue age while the lock stays held.
        clock = requester.execute("select now()").fetchone()
        assert clock is not None
        with psycopg.connect(database.url("migrator"), autocommit=True) as fixture:
            fixture.execute(
                "update job_request set requested_at = %s - interval '58 seconds' "
                "where id = %s",
                (clock[0], asked),
            )
        assert take_build_lock(holder, 0)
        assert take_and_run(requester, project, GIT_SHA)
        assert not take_and_run(requester, project, GIT_SHA)

    assert waits == [2.0]
    run = run_of(database, asked)
    assert run["status"] == "skipped"
    assert str(run["error"]).startswith("another run held the build lock")


@pytest.fixture
def signal_handlers() -> Iterator[None]:
    """supervise sets the process's handlers; this puts pytest's back."""
    saved = {signum: signal.getsignal(signum) for signum in (SIGTERM, SIGINT)}
    yield
    for signum, handler in saved.items():
        signal.signal(signum, handler)


@pytest.mark.usefixtures("signal_handlers")
@pytest.mark.parametrize("quiescent", [False, True])
@pytest.mark.parametrize("broken_diagnostics", [False, True])
def test_supervise_restarts_build_only_after_proven_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    quiescent: bool,
    broken_diagnostics: bool,
) -> None:
    children: list[subprocess.Popen[bytes]] = []
    cleanups: list[str] = []
    messages: list[str] = []
    ticks, recovery_ticks = 0, 0
    echo, sleep = cli.typer.echo, time.sleep

    class ObservedProcess(subprocess.Popen[bytes]):
        def __init__(self, argv: Sequence[str], *, env: Mapping[str, str]) -> None:
            super().__init__(argv, env=env)
            children.append(self)

    def cleanup(*, lane: str) -> LaneCleanup:
        cleanups.append(lane)
        return LaneCleanup("build", quiescent, () if quiescent else (123,))

    def advance(seconds: float) -> None:
        nonlocal ticks, recovery_ticks
        ticks += 3
        if children[0].returncode is None:
            sleep(0.001)
        else:
            recovery_ticks += 1
            if recovery_ticks == 4:
                os.kill(os.getpid(), SIGTERM)

    def diagnostic(message: str, **options: object) -> None:
        messages.append(message)
        if broken_diagnostics and (
            " lane process " in message or " lane restarted " in message
        ):
            raise OSError("synthetic log pipe failure")
        echo(message, **options)

    marker = tmp_path / "first_start"
    probe = (
        "import signal,sys; from pathlib import Path\n"
        "marker = Path(sys.argv[1])\n"
        "if not marker.exists():\n"
        "    marker.touch()\n"
        "    raise SystemExit(1)\n"
        "signal.pause()\n"
    )
    monkeypatch.setattr(os, "environ", {})
    monkeypatch.setattr(cli.subprocess, "Popen", ObservedProcess)
    monkeypatch.setattr(cli, "stop_other_processes", cleanup)
    monkeypatch.setattr(
        cli, "time", SimpleNamespace(monotonic=lambda: ticks, sleep=advance)
    )
    monkeypatch.setattr(cli.typer, "echo", diagnostic)
    try:
        status = supervise([[sys.executable, "-I", "-c", probe, str(marker), "worker"]])
    finally:
        for child in children:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=30)
    assert status == 143
    assert len(children) == 1 + int(quiescent)
    assert cleanups == ["build"] * (1 if quiescent else 4)
    exited = f"mbr: build lane process {children[0].pid} exited 1"
    assert messages.index("mbr: build_lane_stopped; cleanup required") < messages.index(
        exited
    )
    restarted = [message for message in messages if " lane restarted " in message]
    assert restarted == (
        [f"mbr: build lane restarted after proven cleanup; pid={children[-1].pid}"]
        if quiescent
        else []
    )
    assert capsys.readouterr().err.count("lane restarted after proven cleanup") == (
        int(quiescent and not broken_diagnostics)
    )


@pytest.mark.usefixtures("signal_handlers")
def test_supervise_exits_as_the_first_child_to_exit_and_stops_the_other() -> None:
    sleeper = [sys.executable, "-c", "import signal; signal.pause()"]
    assert supervise([sleeper, [sys.executable, "-c", "raise SystemExit(3)"]]) == 3


@pytest.mark.usefixtures("signal_handlers")
def test_supervise_passes_sigterm_on_to_its_children() -> None:
    previous = signal.getsignal(SIGINT)
    finished = threading.Event()

    def stop_when_ready() -> None:
        while not finished.wait(0.01):
            if signal.getsignal(SIGINT) is not previous:
                os.kill(os.getpid(), SIGTERM)
                return

    stopper = threading.Thread(target=stop_when_ready)
    stopper.start()
    try:
        # Both children die of the SIGTERM it passed on: 128 + 15.
        sleeper = [sys.executable, "-c", "import signal; signal.pause()"]
        assert supervise([sleeper, sleeper]) == 143
    finally:
        finished.set()
        stopper.join(30)
    assert not stopper.is_alive()


@pytest.mark.parametrize("job", ["rollback", "restore_test"])
def test_duplicate_request_names_pending_id_without_traceback(
    database: Database, project: Project, job: str
) -> None:
    if job not in CORE_JOBS:
        (project.root / "jobs").mkdir(exist_ok=True)
        (project.root / "jobs" / "restore_test.py").write_text(
            'raise RuntimeError("enqueue must not import the job")\n'
        )
    trigger = "manual" if job == "rollback" else "schedule"
    flags = (
        ["--expect", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]
        if job == "rollback"
        else []
    )
    pending = request(job, "--trigger", trigger, *flags)
    result = CliRunner().invoke(
        app, ["request", job, "--trigger", trigger, *flags], catch_exceptions=False
    )
    assert result.exit_code == 1
    assert "ops_busy" in result.output
    assert pending in result.output
    assert "mb ops request" in result.output
    assert "Traceback" not in result.output


@pytest.mark.parametrize(
    ("job", "trigger"),
    [("bench", "manual"), ("restore_test", "manual"), ("rollback", "schedule")],
)
def test_bad_request_body_is_a_one_line_refusal(
    database: Database, project: Project, job: str, trigger: str
) -> None:
    if job not in CORE_JOBS:
        (project.root / "jobs").mkdir(exist_ok=True)
        (project.root / "jobs" / f"{job}.py").write_text(
            'raise RuntimeError("enqueue must not import the job")\n'
        )
    flags = (
        ["--expect", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]
        if job == "rollback"
        else []
    )
    result = CliRunner().invoke(
        app, ["request", job, "--trigger", trigger, *flags], catch_exceptions=False
    )
    assert result.exit_code == 1
    notice = (
        ""
        if sys.platform == "linux"
        else "mbr: prctl unavailable; process memory is not protected\n"
    )
    assert len(result.output.removeprefix(notice).splitlines()) == 1
    assert "ops_invalid_input" in result.output


def test_runner_rollback_request_requires_an_explicit_run(
    database: Database, project: Project
) -> None:
    refused = CliRunner().invoke(app, ["request", "rollback"])
    assert refused.exit_code == 1
    assert "--expect" in refused.stderr
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute("select count(*) from job_request").fetchone() == (0,)
    accepted = CliRunner().invoke(
        app, ["request", "rollback", "--expect", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]
    )
    assert accepted.exit_code == 0
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select args->>'expected_run_id' from job_request"
        ).fetchone() == ("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",)


def test_first_request_survives_concurrent_starts_and_completed_runs(
    database: Database,
    project: Project,
) -> None:
    def ask() -> str:
        child = mbr(
            "request", "noop", "--unless-passed-or-running", "--by", "mb dev up"
        )
        output = child.communicate(timeout=15)[0]
        assert child.returncode == 0, output
        return "\n".join(
            line for line in output.splitlines() if not line.startswith("mbr: prctl")
        )

    with ThreadPoolExecutor(max_workers=4) as pool:
        answers = list(pool.map(lambda _: ask(), range(4)))
    assert sum(bool(answer) for answer in answers) == 1
    take_all(database, project)
    assert ask() == ""

    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select job, requested_by from job_request"
        ).fetchall() == [("noop", "mb dev up")]
    # A direct run also means the project has already had its first run.
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute("truncate job_request,sync_caller")
    assert ask() == ""


@pytest.mark.parametrize(
    "previous", ["none", "passed", "live", "untaken", "failed", "dead"]
)
def test_dev_request_recovers_only_when_no_passed_live_or_pending_run(
    database: Database, project: Project, previous: str
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as owner:
        if previous == "untaken":
            records.request_job(owner, "noop", {}, by="test", trigger="manual")
        elif previous != "none":
            run_id = records.start_run(
                owner, job="noop", trigger="manual", git_sha=GIT_SHA
            )
            if previous in {"passed", "failed"}:
                records.finish_run(owner, run_id, previous, None)
            elif previous == "dead":
                owner.execute("select pg_advisory_unlock_all()")
        child = mbr(
            "request", "noop", "--unless-passed-or-running", "--by", "mb dev up"
        )
        output = child.communicate(timeout=15)[0]
        assert child.returncode == 0, output
        count = owner.execute(
            "select count(*) from job_request where requested_by=%s", ("mb dev up",)
        ).fetchone()
        assert count == ((1,) if previous in {"none", "failed", "dead"} else (0,))


def test_chain_request_leaves_another_jobs_live_run_running(
    database: Database, project: Project
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as owner:
        run_id = records.start_run(owner, job="noop", trigger="manual", git_sha=GIT_SHA)
        child = mbr("request", "chain")
        output = child.communicate(timeout=15)[0]
        assert child.returncode == 0, output
        assert owner.execute(
            "select status from run where id=%s", (run_id,)
        ).fetchone() == ("running",)
        assert owner.execute(
            "select job,completed_at is null from job_request"
        ).fetchall() == [("chain", True)]


@pytest.mark.parametrize(
    "flags", [[], ["--trigger", "schedule"], ["--unless-passed-or-running"]]
)
def test_chain_request_recovers_a_dead_taken_chain(
    database: Database, project: Project, flags: list[str]
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as owner:
        records.request_job(owner, "chain", {}, by="test", trigger="manual")
        dead = records.take_request(owner, GIT_SHA)
        assert dead is not None
        owner.execute("select pg_advisory_unlock_all()")
        child = mbr("request", "chain", "--by", "recovery", *flags)
        output = child.communicate(timeout=15)[0]
        assert child.returncode == 0, output
        assert output.strip()
        assert owner.execute(
            "select run.status,run.error,request.completed_at is not null "
            "from job_request request join run on run.id=request.run_id "
            "where request.id=%s",
            (dead.id,),
        ).fetchone() == ("failed", records.STOPPED_MID_RUN, True)
        assert owner.execute(
            "select count(*) from job_request where requested_by='recovery' "
            "and completed_at is null and taken_at is null"
        ).fetchone() == (1,)


@pytest.mark.parametrize(
    "flags", [[], ["--trigger", "schedule"], ["--unless-passed-or-running"]]
)
def test_chain_request_refuses_manually_and_coalesces_automatic_requests(
    database: Database, project: Project, flags: list[str]
) -> None:
    request("chain")
    result = CliRunner().invoke(app, ["request", "chain", "--json", *flags])
    assert result.exit_code == (1 if not flags else 0), result.output
    if not flags:
        (refusal,) = json.loads(result.stdout)["refusals"]
        assert refusal["code"] == "ops.chain_pending"
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute("select count(*) from job_request").fetchone() == (1,)


def test_pending_chain_refusal_is_runner_neutral(
    database: Database, project: Project
) -> None:
    request("chain")
    result = CliRunner().invoke(app, ["request", "chain", "--json"])
    assert result.exit_code == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "ops.chain_pending"
    assert refusal["field"] == "job" and refusal["value"] == "chain"
    assert refusal["rule"] and refusal["suggestion"]
    assert "mb dev" not in result.output


def test_dev_capture_preserves_the_real_runner_chain_refusal(
    database: Database, project: Project
) -> None:
    request("chain")
    command = ("mbr", "request", "chain", "--json")
    with pytest.raises(RefusalError) as caught:
        SubprocessExecutor().capture(command, project.root, refusals=(CHAIN_PENDING,))
    (refusal,) = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "ops.chain_pending",
        "job",
        "chain",
    )
    assert refusal.rule and refusal.suggestion


def test_build_lane_quiet_reads_the_lane_on_linux(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The import above holds the real function; conftest may stub cli's copy.
    quiet = [False]
    monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
    monkeypatch.setattr(cli, "lane_quiet", lambda lane: quiet[0])
    assert build_lane_quiet() is False
    quiet[0] = True
    assert build_lane_quiet() is True

    def unreadable(lane: str) -> bool:
        raise OSError("proc unreadable")

    monkeypatch.setattr(cli, "lane_quiet", unreadable)
    assert build_lane_quiet() is False


def test_a_pause_is_reported_once_across_the_quiet_moments_of_a_cleanup(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A failed run's cleanup runs one reaper per lane uid in turn, and the lane
    is quiet for moments between them. The queue stays paused through those
    moments; it is reported paused again only after the lane settled quiet, or
    after a run was taken."""
    monkeypatch.setattr(cli, "_reported_lane_pauses", set())
    monkeypatch.setattr(cli, "_lane_quiet_since", {})
    now = [100.0]
    monkeypatch.setattr(cli.time, "monotonic", lambda: now[0])
    queue: list[object] = []
    monkeypatch.setattr(
        cli.records, "take_request", lambda *a, **k: queue.pop() if queue else None
    )
    connection = cast(records.Connection, None)
    project = cast(Project, None)

    def poll(quiet: bool, at: float) -> None:
        now[0] = at
        monkeypatch.setattr(cli, "build_lane_quiet", lambda *, wait=0: quiet)
        assert take_and_run(connection, project, GIT_SHA) is False

    def reported() -> int:
        return capsys.readouterr().err.count("queue paused")

    # Busy, a moment's quiet between two reapers, busy again: one report.
    for quiet, at in [(False, 100), (False, 102), (True, 102.01), (False, 102.02)]:
        poll(quiet, at)
    assert reported() == 1
    # Quiet, but not yet for the settle time: still the same pause.
    poll(True, 104)
    poll(False, 104.5)
    assert reported() == 0
    # Settled quiet, then busy again: a new pause, reported.
    poll(True, 110)
    poll(True, 110 + cli.PAUSE_SETTLE_SECONDS)
    poll(False, 120)
    assert reported() == 1

    # A run taken in a moment's quiet ends the pause at once. The request is a
    # bare object, so taking it stops at its first use, after the note cleared.
    poll(True, 121)
    queue.append(object())
    with pytest.raises(AttributeError):
        take_and_run(connection, project, GIT_SHA)
    poll(False, 121.1)
    assert reported() == 1


def fake_proc(tmp_path: Path, last_pid: str | None, forks: str | None) -> Path:
    proc = tmp_path / "proc"
    (proc / "sys/kernel").mkdir(parents=True)
    if last_pid is not None:
        (proc / "sys/kernel/ns_last_pid").write_text(last_pid)
    if forks is not None:
        (proc / "stat").write_text(f"cpu  1 2 3\nprocesses {forks}\nprocs_running 1\n")
    return proc


@pytest.mark.parametrize(
    ("last_pid", "forks", "taken"),
    [
        ("4242\n", "99", ("ns_last_pid", 4242)),
        (None, "99", ("forks", 99)),
        ("junk", "99", ("forks", 99)),
        (None, None, None),
    ],
)
def test_pids_taken_reads_the_namespace_then_the_hosts_forks(
    tmp_path: Path,
    last_pid: str | None,
    forks: str | None,
    taken: tuple[str, int] | None,
) -> None:
    proc = fake_proc(tmp_path, last_pid, forks)
    assert descendants.pids_taken(proc) == taken
    # A pinned source never falls back to the other counter.
    if last_pid is None and forks is not None:
        assert descendants.pids_taken(proc, "ns_last_pid") is None


def test_an_empty_scan_counts_as_quiet_only_when_no_pid_was_taken_during_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A chain that forks and exits in a loop can slip past one scan of /proc;
    the pid it takes to do so shows, and the lane stays busy."""
    proc = fake_proc(tmp_path, "100", None)
    last_pid = proc / "sys/kernel/ns_last_pid"
    scans: list[int] = []

    def chain_slips_past(lane: str) -> set[int]:
        # Each scan finds nothing, while the chain forks beside it.
        scans.append(1)
        last_pid.write_text(str(100 + len(scans)))
        return set()

    monkeypatch.setattr(descendants, "lane_processes", chain_slips_past)
    assert descendants.lane_quiet("build", proc) is False
    assert len(scans) == 2 * descendants.QUIET_SCANS

    # The chain is gone: the next scan sees no pid taken and the lane is quiet.
    monkeypatch.setattr(descendants, "lane_processes", lambda lane: set())
    assert descendants.lane_quiet("build", proc) is True

    # One fork during the first scan only: the second, undisturbed, decides.
    scans.clear()

    def one_fork(lane: str) -> set[int]:
        scans.append(1)
        if len(scans) == 1:
            last_pid.write_text("200")
        return set()

    monkeypatch.setattr(descendants, "lane_processes", one_fork)
    assert descendants.lane_quiet("build", proc) is True
    assert len(scans) == 4

    # The kernel takes a child's pid before /proc lists it: the counter is
    # still while the first scan misses the child, and the second finds it.
    scans.clear()

    def listed_late(lane: str) -> set[int]:
        scans.append(1)
        return set() if len(scans) == 1 else {4322}

    monkeypatch.setattr(descendants, "lane_processes", listed_late)
    assert descendants.lane_quiet("build", proc) is False

    # A lane process found is busy at once, and an unreadable count never quiet.
    monkeypatch.setattr(descendants, "lane_processes", lambda lane: {4321})
    assert descendants.lane_quiet("build", proc) is False
    monkeypatch.setattr(descendants, "lane_processes", lambda lane: set())
    assert (
        descendants.lane_quiet("build", fake_proc(tmp_path / "bare", None, None))
        is False
    )
