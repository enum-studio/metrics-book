import base64
import contextlib
import subprocess
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING
from uuid import uuid4

import psycopg
import pytest
import typer
from runner_support import GIT_SHA, Receiver, mbr, wait_until, write_project
from testkit import runner
from testkit.postgres import Database

from metrics_book.project import Project, Schedule, load_project
from metrics_book_runner import cli, records, schedule
from metrics_book_runner.cli import enqueue_deploy_catalog
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.schedule import render_crontab

TEST_OBSERVE_SECONDS = 2
FAST_OBSERVER = ("--test-observe-seconds", str(TEST_OBSERVE_SECONDS))

if TYPE_CHECKING:
    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_unpublished_deploy_anchor_preserves_schedule_deadline_across_restarts(
    database: Database, receiver: Receiver
) -> None:
    observed = datetime(2026, 1, 15, tzinfo=UTC)
    monthly = Schedule("chain", "0 0 1 * *", 600)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        assert connection.execute("select job from job_request").fetchall() == [
            ("noop",)
        ]
        with psycopg.connect(database.url("migrator")) as fixture:
            fixture.execute("update job_request set requested_at=%s", (observed,))
        for now in (observed, observed + timedelta(days=50)):
            enqueue_deploy_catalog(connection, GIT_SHA)
            schedule.report_schedules(
                connection,
                (monthly,),
                GIT_SHA,
                {"VICTORIAMETRICS_URL": receiver.url},
                now,
                serving_catalog_missing=True,
            )
        assert connection.execute(
            "select job,requested_at from job_request"
        ).fetchall() == [("noop", observed)]
        assert connection.execute("select count(*) from run").fetchone() == (0,)
    due = schedule.next_job_deadline(monthly.cron, observed, 600)
    assert len(receiver.received) == 2
    for _, _, body in receiver.received:
        assert (
            f'job_next_deadline_timestamp_seconds{{job="chain"}} {due.timestamp():.3f}'
            in body
        )
        assert 'job_schedule_observed_timestamp_seconds{job="chain"}' in body
        assert "metrics_book_serving_catalog_missing 1" in body


@pytest.mark.parametrize("trigger", ["manual", "schedule"])
@pytest.mark.parametrize("taken", [False, True])
def test_scheduled_chain_accepts_an_existing_chain(
    database: Database, trigger: records.Trigger, taken: bool
) -> None:
    # macOS's socket path limit is shorter than pytest's default temp path.
    with (
        TemporaryDirectory(prefix="mb-schedule-", dir="/tmp") as folder,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection,
    ):
        path = str(Path(folder) / "request.sock")
        records.request_job(connection, "chain", {}, by="schedule", trigger=trigger)
        if taken:
            assert records.take_request(connection, GIT_SHA) is not None
        with schedule.scheduled_requests(path, database.url("jobs_rw"), {"chain": 600}):
            assert schedule.request_scheduled_job(path, "chain") == ""
        assert connection.execute("select count(*) from job_request").fetchone() == (1,)


def test_an_entry_with_sources_asks_for_them_and_waits_for_no_other_load(
    database: Database,
) -> None:
    schedules = (
        Schedule("load", "0 2 * * *", 600),
        Schedule("load", "5 * * * *", 60, ("shop",)),
    )
    # The worker reads the sources from stack.yml: the request only numbers them.
    assert [name for name, _ in schedule.scheduled_names(schedules)][:2] == [
        "load",
        "load:1",
    ]
    lines = render_crontab(schedules).splitlines()
    assert "0 2 * * * mbr request load --trigger schedule --by schedule" in lines
    assert "5 * * * * mbr request load:1 --trigger schedule --by schedule" in lines
    with (
        TemporaryDirectory(prefix="mb-schedule-", dir="/tmp") as folder,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection,
    ):
        path = str(Path(folder) / "request.sock")
        with schedule.scheduled_requests(
            path,
            database.url("jobs_rw"),
            {"load": 600, "load:1": 60},
            {"load:1": ("shop",)},
        ):
            assert schedule.request_scheduled_job(path, "load")
            assert schedule.request_scheduled_job(path, "load:1")
            # Each waits for one of its own only.
            for name in ("load", "load:1"):
                with pytest.raises(ValueError, match="scheduled request refused"):
                    schedule.request_scheduled_job(path, name)
        assert connection.execute(
            "select job, args from job_request order by requested_at"
        ).fetchall() == [("load", {}), ("load", {"sources": ["shop"]})]


def test_a_load_of_one_source_does_not_hide_that_the_whole_load_is_overdue(
    database: Database, receiver: Receiver
) -> None:
    observed = datetime(2026, 1, 15, tzinfo=UTC)
    schedules = (
        Schedule("load", "0 2 * * *", 600),
        Schedule("load", "0 * * * *", 600, ("shop",)),
    )
    now = observed + timedelta(days=2)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        request_id = records.request_job(
            connection, "load", {"sources": ["shop"]}, by="schedule", trigger="schedule"
        )
        run_id = records.start_run(
            connection, job="load", trigger="schedule", git_sha=GIT_SHA
        )
        with psycopg.connect(database.url("migrator"), autocommit=True) as fixture:
            fixture.execute("update job_request set requested_at = %s", (observed,))
            fixture.execute(
                "update job_request set requested_at = %s, taken_at = %s, run_id = %s "
                "where id = %s",
                (now, now, run_id, request_id),
            )
        records.finish_run(connection, run_id, "passed", None)
        schedule.report_schedules(
            connection,
            schedules,
            GIT_SHA,
            {"VICTORIAMETRICS_URL": receiver.url},
            now,
        )
    due = datetime(2026, 1, 15, 2, 11, tzinfo=UTC)
    assert (
        f'job_next_deadline_timestamp_seconds{{job="load"}} {due.timestamp():.3f}'
        in receiver.received[0][2]
    )


def test_a_run_waits_as_long_as_the_entry_for_its_sources_says(tmp_path: Path) -> None:
    root = write_project(
        tmp_path / "project",
        schedules=[
            {"job": "load", "cron": "0 2 * * *", "max_wait_seconds": 600},
            {
                "job": "load",
                "cron": "5 * * * *",
                "max_wait_seconds": 60,
                "sources": ["shop"],
            },
        ],
    )
    project = load_project(root)
    assert cli.max_wait(project, "load") == 600
    assert cli.max_wait(project, "load", {"sources": ["shop"]}) == 60
    assert cli.max_wait(project, "load", {"sources": ["other"]}) == 600
    assert cli.max_wait(project, "chain", {}) == cli.DEFAULT_MAX_WAIT_SECONDS
    # What the worker lets the crontab ask for.
    waits, sources = cli.socket_names(project)
    assert (waits["load"], waits["load:1"]) == (600, 60)
    assert sources == {"load:1": ("shop",)}


def test_schedule_logs_record_errors_and_keeps_handlers_available(
    database: Database, capsys: pytest.CaptureFixture[str]
) -> None:
    with TemporaryDirectory(prefix="mb-schedule-", dir="/tmp") as folder:
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
            records.request_job(
                connection, "restore_test", {}, by="schedule", trigger="schedule"
            )
        with psycopg.connect(database.url("migrator"), autocommit=True) as fixture:
            fixture.execute(
                "update job_request set requested_at=now()-interval '1 day'"
            )
        path = str(Path(folder) / "request.sock")
        with schedule.scheduled_requests(
            path, database.url("jobs_rw"), {"restore_test": 600, "chain": 600}
        ):
            for _ in range(5):
                with pytest.raises(ValueError, match="scheduled request refused"):
                    schedule.request_scheduled_job(path, "restore_test")
            assert schedule.request_scheduled_job(path, "chain")
        assert (
            "scheduled request refused or unanswered count=1" in capsys.readouterr().err
        )


def test_failed_monthly_run_does_not_advance_the_overdue_deadline(
    database: Database,
    receiver: Receiver,
) -> None:
    observed = datetime(2026, 1, 15, tzinfo=UTC)
    monthly = Schedule("chain", "0 0 1 * *", 600)
    environment = {"VICTORIAMETRICS_URL": receiver.url}
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        with psycopg.connect(database.url("migrator"), autocommit=True) as fixture:
            fixture.execute("update job_request set requested_at = %s", (observed,))
        schedule.report_schedules(
            connection, (monthly,), GIT_SHA, environment, observed
        )
        request_id = records.request_job(
            connection, "chain", {}, by="schedule", trigger="schedule"
        )
        run_id = records.start_run(
            connection, job="chain", trigger="schedule", git_sha=GIT_SHA
        )
        with psycopg.connect(database.url("migrator"), autocommit=True) as fixture:
            fixture.execute(
                "update job_request set requested_at = %s, taken_at = %s, run_id = %s "
                "where id = %s",
                (datetime(2026, 2, 1, tzinfo=UTC), observed, run_id, request_id),
            )
        records.finish_run(connection, run_id, "failed", "synthetic failure")
    restarted = observed + timedelta(days=50)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        schedule.report_schedules(
            connection, (monthly,), GIT_SHA, environment, restarted
        )
        records.finish_run(connection, run_id, "skipped", None)
        schedule.report_schedules(
            connection, (monthly,), GIT_SHA, environment, restarted
        )
        records.finish_run(connection, run_id, "passed", None)
        schedule.report_schedules(
            connection, (monthly,), GIT_SHA, environment, restarted
        )
    due = datetime(2026, 2, 1, 0, 11, tzinfo=UTC)
    assert schedule.next_job_deadline(monthly.cron, observed, 600) == due
    sample = f'job_next_deadline_timestamp_seconds{{job="chain"}} {due.timestamp():.3f}'
    assert all(sample in body for _, _, body in receiver.received[:3])
    assert (
        'job_schedule_observed_timestamp_seconds{job="chain"} '
        f"{restarted.timestamp():.3f}" in receiver.received[1][2]
    )
    next_due = datetime(2026, 3, 1, 0, 11, tzinfo=UTC)
    assert (
        f'job_next_deadline_timestamp_seconds{{job="chain"}} {next_due.timestamp():.3f}'
        in receiver.received[3][2]
    )


@pytest.mark.parametrize(
    ("cron", "start", "due", "heartbeat"),
    [
        (
            "0 0 1 * 1",
            datetime(2026, 10, 2, tzinfo=UTC),
            datetime(2026, 10, 5, 0, 2, tzinfo=UTC),
            7 * 86400 + 120,
        ),
        (
            "0 0 29 2 *",
            datetime(2026, 10, 2, tzinfo=UTC),
            datetime(2028, 2, 29, 0, 2, tzinfo=UTC),
            1461 * 86400 + 120,
        ),
        (
            "* * * * *",
            datetime(2026, 10, 2, tzinfo=UTC),
            datetime(2026, 10, 2, 0, 3, tzinfo=UTC),
            180,
        ),
    ],
)
def test_exact_deadlines_and_maximum_heartbeat(
    cron: str, start: datetime, due: datetime, heartbeat: int
) -> None:
    assert schedule.next_job_deadline(cron, start, 60) == due
    assert schedule.schedule_heartbeat_seconds(cron, start, 60) == heartbeat
    assert schedule.effective_schedules([Schedule("chain", cron, 60)])[0] == Schedule(
        "chain", cron, 60
    )


def test_companion_observes_while_a_job_holds_the_worker(
    database: Database,
    receiver: Receiver,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = write_project(
        tmp_path / "project",
        schedules=[
            {"job": "chain", "cron": "0 0 1 * *", "max_wait_seconds": 600},
            {"job": "load", "cron": "0 0 31 2 *", "max_wait_seconds": 600},
            {"job": "transform", "cron": "0 * * * *", "max_wait_seconds": 10**100},
        ],
    )
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    monkeypatch.setenv("VICTORIAMETRICS_URL", receiver.url)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        # A catalog from the previous image must not hide this deployment.
        records.request_job(
            connection,
            "catalog",
            {"git_sha": "previous"},
            by="worker",
            trigger="deploy",
        )
        success = records.start_run(
            connection, job="chain", trigger="schedule", git_sha=GIT_SHA
        )
        request_id = records.request_job(
            connection, "chain", {}, by="schedule", trigger="schedule"
        )
        connection.execute(
            "update job_request set taken_at = now(), run_id = %s where id = %s",
            (success, request_id),
        )
        records.finish_run(connection, success, "passed", None)
        run_id = records.start_run(
            connection, job="chain", trigger="manual", git_sha=GIT_SHA
        )
        assert take_build_lock(connection, 0)
        child = mbr("observe-schedules", *FAST_OBSERVER)
        try:
            wait_until(lambda: len(receiver.received) >= 2, timeout_seconds=35)
            bodies = [body.splitlines() for _, _, body in receiver.received[:2]]
            assert bodies[0][0] == bodies[1][0]
            assert (
                float(bodies[1][1].rsplit(" ", 1)[1])
                - float(bodies[0][1].rsplit(" ", 1)[1])
                # The 30 s interval is pinned by
                # test_observer_interval_is_30_seconds_in_production.
                >= TEST_OBSERVE_SECONDS
            )
            assert connection.execute(
                "select status from run where id = %s", (run_id,)
            ).fetchone() == ("running",)
            assert connection.execute(
                "select count(*) from job_request where job = 'catalog'"
            ).fetchone() == (1,)
        finally:
            child.terminate()
            child.communicate(timeout=5)


@pytest.mark.parametrize(
    ("cron", "wait", "reason"),
    [
        ("0 0 31 2 *", 600, "CroniterBadDateError"),
        ("0 * * * *", 10**100, "OverflowError"),
    ],
)
def test_bad_schedule_does_not_hide_healthy_jobs(
    database: Database,
    receiver: Receiver,
    capsys: pytest.CaptureFixture[str],
    cron: str,
    wait: int,
    reason: str,
) -> None:
    schedules = (Schedule("chain", "0 * * * *", 600), Schedule("load", cron, wait))
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        for _ in range(2):
            schedule.report_schedules(
                connection,
                schedules,
                GIT_SHA,
                {"VICTORIAMETRICS_URL": receiver.url},
                datetime.now(UTC),
            )
    assert len(receiver.received) == 2
    assert all(
        '{job="chain"}' in body and '{job="load"}' not in body
        for _, _, body in receiver.received
    )
    assert reason in capsys.readouterr().err


def test_missing_deployment_history_is_handled(
    database: Database,
    receiver: Receiver,
    capsys: pytest.CaptureFixture[str],
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        schedule.report_schedules(
            connection,
            (Schedule("chain", "0 * * * *", 600),),
            GIT_SHA,
            {"VICTORIAMETRICS_URL": receiver.url},
            datetime.now(UTC),
        )
    assert [body for _, _, body in receiver.received] == [
        "metrics_book_serving_catalog_missing 0\n"
    ]
    assert "ScheduleHistoryMissing" in capsys.readouterr().err


def test_companion_recovers_after_database_connection_is_dropped(
    database: Database,
    project: Project,
    receiver: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    root = write_project(
        tmp_path / "scheduled",
        schedules=[
            {"job": "chain", "cron": "0 * * * *", "max_wait_seconds": 600},
        ],
    )
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    monkeypatch.setenv("VICTORIAMETRICS_URL", receiver.url)
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as probe,
    ):
        enqueue_deploy_catalog(connection, GIT_SHA)
        with connection.transaction():
            connection.execute(
                "select pg_advisory_xact_lock(hashtext(%s))",
                ("metrics_book.catalog_enqueue",),
            )
            child = mbr("observe-schedules", *FAST_OBSERVER)
            try:
                wait_until(
                    lambda: (
                        probe.execute(
                            "select pid from pg_stat_activity "
                            "where application_name = %s",
                            ("metrics_book_schedule_observer",),
                        ).fetchone()
                        is not None
                    ),
                    timeout_seconds=5,
                )
                assert probe.execute(
                    "select pg_terminate_backend(pid) from pg_stat_activity "
                    "where application_name = %s",
                    ("metrics_book_schedule_observer",),
                ).fetchall() == [(True,)]
            except BaseException:
                child.terminate()
                child.communicate(timeout=5)
                raise
        try:
            wait_until(
                lambda: bool(receiver.received) or child.poll() is not None,
                timeout_seconds=35,
            )
            assert child.poll() is None
            assert '{job="chain"}' in receiver.received[0][2]
        finally:
            child.terminate()
            output, _ = child.communicate(timeout=5)
    assert any(name in output for name in ("OperationalError", "AdminShutdown"))
    assert database.url("jobs_rw") not in output


def test_publisher_lock_wait_does_not_stall_job_requests(
    database: Database,
    project: Project,
    receiver: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VICTORIAMETRICS_URL", receiver.url)
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as holder,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as probe,
        psycopg.connect(
            database.url("jobs_rw"), autocommit=True, options="-c statement_timeout=8s"
        ) as requester,
        holder.transaction(),
    ):
        holder.execute(
            "select pg_advisory_xact_lock(hashtext(%s))",
            ("metrics_book.catalog_enqueue",),
        )
        child = mbr("observe-schedules")
        try:
            wait_until(
                lambda: (
                    probe.execute(
                        "select pid from pg_stat_activity where application_name = %s "
                        "and wait_event_type = 'Lock'",
                        ("metrics_book_schedule_observer",),
                    ).fetchone()
                    is not None
                ),
                timeout_seconds=5,
            )
            request_id = records.request_job(
                requester, "noop", {}, by="test", trigger="manual"
            )
            assert child.poll() is None
            assert requester.execute(
                "select job from job_request where id = %s", (request_id,)
            ).fetchone() == ("noop",)
            wait_until(
                lambda: (
                    probe.execute(
                        "select pid from pg_stat_activity where application_name = %s",
                        ("metrics_book_schedule_observer",),
                    ).fetchone()
                    is None
                ),
                timeout_seconds=7,
            )
        finally:
            child.terminate()
            output, _ = child.communicate(timeout=5)
    assert "LockNotAvailable" in output


def test_each_schedule_becomes_a_line_that_requests_its_job() -> None:
    schedules = (
        Schedule(job="chain", cron="0 * * * *", max_wait_seconds=600),
        Schedule(job="catalog", cron="*/15 6-22 * * 1-5", max_wait_seconds=60),
    )

    assert render_crontab(schedules).splitlines()[1:] == [
        "0 * * * * mbr request chain --trigger schedule --by schedule",
        "*/15 6-22 * * 1-5 mbr request catalog --trigger schedule --by schedule",
        "0 2 * * * mbr request backup --trigger schedule --by schedule",
        "0 3 1 * * mbr request restore_test --trigger schedule --by schedule",
        "30 2 * * * mbr request retention --trigger schedule --by schedule",
        "0 3 * * * mbr request anonymous_prune --trigger schedule --by schedule",
        "0 * * * * mbr request expire_query_results --trigger schedule --by schedule",
        "0 * * * * mbr request usage --trigger schedule --by schedule",
    ]


def test_no_project_schedules_still_expire_results_hourly() -> None:
    lines = render_crontab(()).splitlines()

    assert len(lines) == 7
    assert lines[0].startswith("#")
    assert lines[-2:] == [
        "0 * * * * mbr request expire_query_results --trigger schedule --by schedule",
        "0 * * * * mbr request usage --trigger schedule --by schedule",
    ]


def test_project_cannot_replace_or_duplicate_the_expiry_schedule(
    tmp_path: Path,
) -> None:
    root = write_project(
        tmp_path / "project",
        schedules=[
            {"job": "expire_query_results", "cron": "* * * * *", "max_wait_seconds": 0},
            {"job": "expire_query_results", "cron": "0 0 * * *", "max_wait_seconds": 0},
            {"job": "chain", "cron": "0 6 * * *", "max_wait_seconds": 60},
        ],
    )

    assert render_crontab(load_project(root).stack.schedules).splitlines()[1:] == [
        "0 6 * * * mbr request chain --trigger schedule --by schedule",
        "0 2 * * * mbr request backup --trigger schedule --by schedule",
        "0 3 1 * * mbr request restore_test --trigger schedule --by schedule",
        "30 2 * * * mbr request retention --trigger schedule --by schedule",
        "0 3 * * * mbr request anonymous_prune --trigger schedule --by schedule",
        "0 * * * * mbr request expire_query_results --trigger schedule --by schedule",
        "0 * * * * mbr request usage --trigger schedule --by schedule",
    ]


def test_maintenance_defaults_do_not_duplicate_explicit_schedules() -> None:
    defaults = (
        Schedule("backup", "0 2 * * *", 600),
        Schedule("restore_test", "0 3 1 * *", 600),
        Schedule("retention", "30 2 * * *", 600),
        Schedule("anonymous_prune", "0 3 * * *", 600),
    )
    assert schedule.effective_schedules(()) == defaults
    # An entry that would refuse every request does not take a default's place.
    for entry in defaults:
        named = Schedule(entry.job, entry.cron, 600, ("shop",))
        assert set(schedule.effective_schedules((named,))) == set(defaults)
    override = Schedule("backup", "15 4 * * *", 12)
    effective = schedule.effective_schedules((override,))
    assert effective == (override, *defaults[1:])
    lines = render_crontab((override,)).splitlines()
    assert sum("mbr request backup " in line for line in lines) == 1
    assert "15 4 * * * mbr request backup --trigger schedule --by schedule" in lines


@pytest.mark.parametrize("job", ["backup", "retention"])
@pytest.mark.parametrize("cron", ["0 2 1 1 *", "0 2 * * 1", "0 2 */2 * *", "0 2 * 1 *"])
def test_backup_and_retention_overrides_cannot_leave_daily_gaps(
    job: str, cron: str
) -> None:
    effective = schedule.effective_schedules((Schedule(job, cron, 600),))
    assert next(entry.cron for entry in effective if entry.job == job) == (
        "0 2 * * *" if job == "backup" else "30 2 * * *"
    )
    assert (
        schedule.effective_schedules((Schedule(job, "15 4 * * *", 600),))[0].cron
        == "15 4 * * *"
    )


def test_bad_maintenance_override_preserves_default_and_unrelated_runs(
    database: Database,
    project: Project,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    jobs_runner: runner.Runner,
) -> None:
    import json

    from metrics_book_runner.cli import max_wait

    root = write_project(
        tmp_path / "invalid",
        schedules=[
            {"job": "backup", "cron": "0 0 1 1 *", "max_wait_seconds": 5},
        ],
    )
    configured = load_project(root)
    assert max_wait(configured, "noop") == 600
    assert max_wait(configured, "backup") == 600
    rendered = render_crontab(configured.stack.schedules)
    assert "0 2 * * * mbr request backup" in rendered
    assert "0 0 1 1 * mbr request backup" not in rendered
    assert "maintenance_schedule_gap" in rendered
    refusals = [json.loads(line) for line in capsys.readouterr().err.splitlines()]
    assert all(item["code"] == "maintenance_schedule_gap" for item in refusals)
    jobs_runner.load(root)
    child = jobs_runner.console("run", "noop")
    output, _ = child.communicate(timeout=15)
    assert child.returncode == 0, output
    assert "maintenance_schedule_gap" in output and "Traceback" not in output


def test_refused_override_is_in_the_scheduled_run_result(
    database: Database,
    project: Project,
    tmp_path: Path,
    jobs_runner: runner.Runner,
) -> None:
    root = write_project(
        tmp_path / "bad-backup",
        schedules=[
            {"job": "backup", "cron": "0 0 1 1 *", "max_wait_seconds": 600},
        ],
    )
    jobs_runner.load(root)
    child = jobs_runner.console("run", "backup", "--trigger", "schedule")
    child.communicate(timeout=20)
    assert child.returncode == 1  # Missing backup settings fail visibly.
    with psycopg.connect(database.url("jobs_rw")) as connection:
        detail = connection.execute(
            "select detail from run_step where name='schedule'"
        ).fetchone()[0]
    assert detail["refusals"][0]["code"] == "maintenance_schedule_gap"
    assert detail["refusals"][0]["value"] == "0 0 1 1 *"
    assert "0 2 * * *" in detail["effective"]


def test_schedule_push_authenticates(
    database: Database,
    receiver: Receiver,
) -> None:
    environment = {
        "VICTORIAMETRICS_URL": receiver.url,
        "VICTORIAMETRICS_PASSWORD": "synthetic-schedule-password",
    }
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        enqueue_deploy_catalog(connection, GIT_SHA)
        schedule.report_schedules(
            connection,
            (Schedule("chain", "0 * * * *", 600),),
            GIT_SHA,
            environment,
            datetime.now(UTC),
        )
    assert len(receiver.received) == 1
    _, headers, body = receiver.received[0]
    assert (
        headers["Authorization"]
        == "Basic "
        + base64.b64encode(b"metrics_book:synthetic-schedule-password").decode()
    )
    assert 'job_next_deadline_timestamp_seconds{job="chain"}' in body
    assert 'job_schedule_observed_timestamp_seconds{job="chain"}' in body


def test_serving_catalog_loss_is_reported_and_clears_after_publish(
    database: Database,
    receiver: Receiver,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from uuid import uuid4

    from warehouses.warehouses_support import (
        PUBLISH_MANIFEST,
        orders_manifest,
        served_path,
        views_path,
        write_duckdb_run,
    )

    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

    (tmp_path / "marts").mkdir()
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb",
        marts=tmp_path / "marts",
        anfra_config=tmp_path / "config",
    )
    manifest = orders_manifest(tmp_path / "manifest.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    root = write_project(tmp_path / "project")
    for name, value in {
        "PROJECT_ROOT": str(root),
        "GIT_SHA": GIT_SHA,
        "MARTS_URI": warehouse.marts.as_uri(),
        "ANFRA_CONFIG_URI": warehouse.anfra_config.as_uri(),
        "VICTORIAMETRICS_URL": receiver.url,
    }.items():
        monkeypatch.setenv(name, value)

    def observe() -> None:
        expected = len(receiver.received) + 1
        child = mbr("observe-schedules")
        try:
            wait_until(lambda: len(receiver.received) == expected)
        finally:
            child.terminate()
            child.wait(timeout=10)

    observe()
    first = str(uuid4())
    write_duckdb_run(warehouse, first, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    # Its tables alone leave its views to answer.
    served_path(warehouse).unlink()
    views_path(warehouse, first).unlink()
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    observe()
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 11)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    observe()
    assert [
        next(
            line
            for line in body.splitlines()
            if line.startswith("metrics_book_serving_catalog_missing ")
        )
        for _, _, body in receiver.received
    ] == [
        "metrics_book_serving_catalog_missing 0",
        "metrics_book_serving_catalog_missing 1",
        "metrics_book_serving_catalog_missing 0",
    ]


def damaged_serving_state(
    tmp_path: Path, damage: str
) -> tuple["DuckdbWarehouse", Path, bytes]:
    from warehouses.warehouses_support import orders_manifest

    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb",
        marts=tmp_path / "marts",
        anfra_config=tmp_path / "config",
    )
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    manifest = warehouse.anfra_config / "data_sources.yml"
    original = manifest.read_bytes()
    if damage == "yaml":
        manifest.write_text("data_sources: [")
    elif damage == "deep_yaml":
        manifest.write_text("data_sources: " + "[" * 5000 + "0" + "]" * 5000)
    elif damage == "permissions":
        manifest.chmod(0)
    else:
        manifest.unlink()
        manifest.mkdir()
    return warehouse, manifest, original


@pytest.mark.parametrize("damage", ["yaml", "permissions"])
def test_an_unreadable_serving_state_reports_a_problem_and_observer_keeps_running(
    database: Database,
    container_receiver: Receiver,
    tmp_path: Path,
    jobs_runner: runner.Runner,
    damage: str,
) -> None:
    receiver = container_receiver
    warehouse, manifest, original = damaged_serving_state(jobs_runner.folder(), damage)
    # Production's anfra config belongs to the worker, uid 1001. The observer
    # reads a copy in the container owned so, and only the owner damages and
    # repairs it: Docker Desktop keeps a container's view of modes apart from
    # the host's, and a Linux host's own files are not the worker's.
    config = Path("/tmp") / uuid4().hex
    repaired = original.decode().replace(str(warehouse.anfra_config), str(config))
    manifest.chmod(0o644)
    if damage == "permissions":
        manifest.write_text(repaired)
    for path in (warehouse.anfra_config, *warehouse.anfra_config.rglob("*")):
        path.chmod(path.stat().st_mode | (0o555 if path.is_dir() else 0o444))
    jobs_runner.exec("cp", "-r", str(warehouse.anfra_config), str(config))
    jobs_runner.exec("chown", "-R", "1001:1000", str(config))
    if damage == "permissions":
        jobs_runner.exec("chmod", "0", str(config / manifest.name), user="1001:1000")
    jobs_runner.load(write_project(tmp_path / "project"))
    child = jobs_runner.console(
        "observe-schedules",
        *FAST_OBSERVER,
        # The observer reads only anfra's config; marts stay on the volume.
        environment={
            "ANFRA_CONFIG_URI": config.as_uri(),
            "VICTORIAMETRICS_URL": f"http://victoriametrics:{receiver.server_port}",
        },
    )
    try:
        wait_until(lambda: len(receiver.received) >= 1)
        assert child.poll() is None
        assert "metrics_book_serving_catalog_missing 1\n" in receiver.received[0][2]
        if damage == "permissions":
            jobs_runner.exec(
                "chmod", "0644", str(config / manifest.name), user="1001:1000"
            )
        else:
            manifest.write_text(repaired)
            jobs_runner.exec(
                "cp", str(manifest), str(config / manifest.name), user="1001:1000"
            )
        wait_until(
            lambda: any(
                "metrics_book_serving_catalog_missing 0\n" in report[2]
                for report in list(receiver.received)
            ),
            timeout_seconds=40,
        )
        assert child.poll() is None
    finally:
        child.terminate()
        output = child.communicate(timeout=10)[0]
    assert "schedule observation failed" in output


@pytest.mark.parametrize("damage", ["directory", "deep_yaml"])
def test_unreadable_serving_state_read_refuses_then_recovers(
    tmp_path: Path, damage: str
) -> None:
    from metrics_book_runner.warehouses import WarehouseError

    warehouse, manifest, original = damaged_serving_state(tmp_path, damage)
    try:
        with pytest.raises((WarehouseError, OSError)):
            warehouse.serving_catalog_missing()
    finally:
        if damage == "directory":
            manifest.rmdir()
        manifest.write_bytes(original)
    assert warehouse.serving_catalog_missing() is False


def test_observer_interval_is_30_seconds_in_production(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StopError(Exception):
        pass

    slept: list[float] = []

    def sleep(seconds: float) -> None:
        slept.append(seconds)
        raise StopError

    def refuse_connection(*_: object, **__: object) -> None:
        raise psycopg.OperationalError("no database in this test")

    monkeypatch.setattr(cli, "stoppable", contextlib.nullcontext)
    monkeypatch.setattr(cli, "enter_lane", lambda _: None)
    monkeypatch.setattr(cli, "load_project", lambda: None)
    monkeypatch.setattr(cli, "required", lambda name: name)
    monkeypatch.setattr(psycopg, "connect", refuse_connection)
    monkeypatch.setattr(time, "sleep", sleep)
    monkeypatch.setenv("VICTORIAMETRICS_URL", "http://receiver.invalid")
    with pytest.raises(StopError):
        cli.observe_schedules()
    assert slept == [30]


@pytest.mark.parametrize("seconds", [0, 0.5, 31, -1])
def test_observer_interval_override_refuses_values_outside_1_to_30(
    seconds: float,
) -> None:
    with pytest.raises(typer.Exit) as refused:
        cli.schedule_observe_interval(seconds)
    assert refused.value.exit_code == 2


def test_observer_interval_override_accepts_the_bounds() -> None:
    assert cli.schedule_observe_interval(1) == 1
    assert cli.schedule_observe_interval(30) == 30


def test_no_tracked_file_but_the_option_itself_names_the_test_observer_flag() -> None:
    root = Path(__file__).resolve().parents[3]
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=root, text=True
    ).split("\0")
    skipped = ("docs/", "node_modules/")
    found = [
        name
        for name in tracked
        if name
        and not name.startswith(skipped)
        and not name.endswith((".md", ".mdx"))
        and "/tests/" not in f"/{name}"
        and not Path(name).name.startswith("conftest")
        and not Path(name).name.endswith(("_test.py", "_support.py"))
        and (root / name).is_file()
        and "--test-observe-seconds" in (root / name).read_text(errors="ignore")
    ]
    assert found == ["stack/runner/src/metrics_book_runner/cli.py"]
    source = (root / found[0]).read_text()
    lines = [line for line in source.splitlines() if "--test-observe-seconds" in line]
    assert len(lines) == 2
    assert any(line.strip() == '"--test-observe-seconds",' for line in lines)
    assert any(
        line.strip().startswith('f"--test-observe-seconds {override}') for line in lines
    )
