import json
import subprocess
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb
from runner_support import Receiver, local_operator_endpoint
from testkit.postgres import Database, container_name
from uid_boundary_security_test import WORKER_OPTIONS, jobs_network, uid_image

from metrics_book.project import Project
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner.cli import alert_lane
from metrics_book_runner.protection import SyncObservation
from metrics_book_runner.records import Connection
from metrics_book_runner.report import Outcome, metrics, report
from metrics_book_runner.sync_control import RunFact
from metrics_book_runner.sync_monitoring import (
    SyncHealth,
    due_deadline,
    health_metrics,
    observe_syncs,
    read_facts,
    report_sync_health,
    unresolved,
)

NOW = datetime(2026, 11, 15, tzinfo=UTC)
EMPTY = SyncObservation(False, 0, 0, 0, 0, False)
__all__ = ["jobs_network", "uid_image"]


def test_another_sync_cannot_clear_failure_or_pending_work() -> None:
    failed = (RunFact("failed", "failed", attempted_requests=0),)
    passed = (RunFact("passed", "passed"),)
    assert unresolved(failed, EMPTY)
    assert not unresolved(passed, EMPTY)
    assert unresolved(passed, SyncObservation(True, 0, 1, 0, 42, False))
    assert unresolved((), SyncObservation(False, 0, 0, 1, 42, True))


def test_resume_and_discard_resolve_only_their_own_delivery() -> None:
    failed = RunFact("failed", "failed", started_at=1)
    assert not unresolved(
        (failed, RunFact("resume", "passed", mode="resume", started_at=2)), EMPTY
    )
    assert not unresolved(
        (
            failed,
            RunFact("discard", "passed", mode="discard", failed_run_id="failed"),
        ),
        EMPTY,
    )
    assert unresolved(
        (failed, RunFact("preview", "passed", mode="preview", started_at=2)), EMPTY
    )


def test_observations_expire_and_never_publish_identifiers() -> None:
    health = SyncHealth(NOW, NOW, True, 1, 1, 1, 2, NOW - timedelta(seconds=1))
    text = health_metrics(health, NOW)
    assert 'job_exit_code{job="sync"} 1' in text
    assert 'metrics_book_sync_quota_refusals{job="sync"} 2' in text
    assert all('{job="sync"}' in line for line in text.splitlines())
    stale = health_metrics(health, NOW + timedelta(seconds=121))
    assert 'job_exit_code{job="sync"} NaN' in stale
    assert 'job_next_deadline_timestamp_seconds{job="sync"} NaN' in stale
    assert 'metrics_book_sync_observer_failed{job="sync"} 1' in stale


def test_individual_sync_success_cannot_overwrite_the_aggregate() -> None:
    text = metrics(Outcome("sync", "private-run", "passed", NOW, NOW, None))
    assert "job_exit_code" not in text
    assert "job_last_success_timestamp_seconds" not in text
    assert "private-run" not in text
    assert "job_exit_code" in metrics(
        Outcome("publish", "private-run", "passed", NOW, NOW, None)
    )


def test_only_aggregate_observations_update_gatus(
    receiver: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    environ = {"GATUS_URL": receiver.url, "GATUS_TOKEN": "synthetic-heartbeat"}
    monkeypatch.setenv("GATUS_URL", receiver.url)
    monkeypatch.setenv("GATUS_TOKEN", "synthetic-heartbeat")
    report(Outcome("sync", "private-run", "passed", NOW, NOW, None), environ)
    assert receiver.received == []
    report_sync_health(SyncHealth(NOW, NOW, True, failures=1), environ, NOW)
    report_sync_health(SyncHealth(NOW, NOW, True), environ, NOW)
    alert_lane("sync")
    assert [item[0] for item in receiver.received] == [
        "/api/v1/endpoints/jobs_sync/external?success=false",
        "/api/v1/endpoints/jobs_sync/external?success=true",
        "/api/v1/endpoints/jobs_sync/external?success=false",
    ]


def test_private_observer_failure_reaches_alert_receiver(
    receiver: Receiver, database: Database
) -> None:
    definition = SyncDefinition(
        "orders",
        "@owner",
        "sync_orders",
        "model.project.fct_orders",
        {"id": "external_id"},
        ("id",),
        SyncDestination("fixture", "https://public.test", ("DESTINATION__TOKEN",)),
        "manual",
        SyncLimits(),
    )
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        now = datetime.now(UTC)
        health = observe_syncs(
            connection,
            [definition],
            state_uri="file:///private/missing-state",
            definition_digest="b" * 64,
            git_sha="a" * 40,
            now=now,
            dispatcher_observed_at=now,
        )
    assert not health.available
    report_sync_health(
        health,
        {"GATUS_URL": receiver.url, "GATUS_TOKEN": "synthetic-heartbeat"},
        now,
    )
    assert [item[0] for item in receiver.received] == [
        "/api/v1/endpoints/jobs_sync/external?success=false"
    ]


def test_failed_observer_and_stale_dispatcher_cannot_send_healthy_heartbeats(
    receiver: Receiver,
) -> None:
    environ = {"GATUS_URL": receiver.url, "GATUS_TOKEN": "synthetic-heartbeat"}
    for health in (
        SyncHealth(NOW, NOW, False),
        SyncHealth(NOW, NOW - timedelta(seconds=121), True),
        SyncHealth(NOW, NOW, True, next_deadline=NOW - timedelta(seconds=1)),
    ):
        report_sync_health(health, environ, NOW)
    assert len(receiver.received) == 3
    assert all("success=false" in item[0] for item in receiver.received)


def test_run_facts_are_rebuilt_and_isolated_by_sync(database: Database) -> None:
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection,
        psycopg.connect(database.url("migrator"), autocommit=True) as migrator,
    ):
        run = connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values('sync','manual',%s,'failed') returning id",
            ("a" * 40,),
        ).fetchone()[0]
        source = connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values('publish','manual',%s,'passed') returning id",
            ("a" * 40,),
        ).fetchone()[0]
        migrator.execute(
            "insert into job_request(job,args,requested_by,run_id) "
            "values('sync',%s,'synthetic',%s)",
            (
                Jsonb(
                    {
                        "sync_name": "orders",
                        "source_run_id": str(source),
                        "definition_digest": "b" * 64,
                    }
                ),
                run,
            ),
        )
        connection.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values(%s,'delivery','sync_send',now(),0,'failed',%s)",
            (run, Jsonb({"code": "sync.quota_exceeded", "attempted_requests": 16})),
        )
        facts, refusals = read_facts(connection, "orders")
        assert facts[0].attempted_requests == 16
        assert refusals == 1 and unresolved(facts, EMPTY)
        assert read_facts(connection, "customers") == ((), 0)
        inspection = connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values('sync','manual',%s,'passed') returning id",
            ("a" * 40,),
        ).fetchone()[0]
        migrator.execute(
            "insert into job_request(job,args,requested_by,run_id) "
            "values('sync',%s,'synthetic',%s)",
            (
                Jsonb(
                    {
                        "sync_name": "orders",
                        "source_run_id": str(source),
                        "definition_digest": "b" * 64,
                        "mode": "discard",
                        "failed_run_id": str(run),
                        "dry_run": True,
                    }
                ),
                inspection,
            ),
        )
        facts, _ = read_facts(connection, "orders")
        assert facts[-1].mode == "preview" and unresolved(facts, EMPTY)
        connection.execute("update run set status='passed' where id=%s", (run,))
        facts, _ = read_facts(connection, "orders")
        assert not unresolved(facts, EMPTY)


@dataclass
class Quotas:
    database: Database
    jobs: Connection
    api: Connection
    maintenance: Connection
    consumer: Connection
    source: str
    invocation: str
    ordinal: int = 0

    def grant(
        self,
        operation: str,
        *,
        size: int = 1024,
        requests: int = 1,
        lease: int = 90,
        hard: bool = False,
        callback_requests: int = 1,
    ) -> str:
        self.maintenance.execute(
            "update sync_admission set last_admitted_at="
            "clock_timestamp()-interval '1 second'"
        )
        request = str(uuid4())
        self.jobs.execute(
            "select sync_admit(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            (
                "orders",
                self.source,
                self.invocation,
                "b" * 64,
                self.ordinal,
                operation,
                1,
                size,
                requests,
                callback_requests,
                request,
            ),
        )
        self.ordinal += 1
        quotas = {"max_bytes": 524288, "max_requests": 32} if hard else {}
        row = self.api.execute(
            "select sync_decide(%s,true,'example/repository','main',%s,%s,%s,"
            "'sync_orders',%s,'https://public.test',%s,%s,%s)",
            (
                request,
                "a" * 40,
                "b" * 64,
                "c" * 64,
                ["id"],
                "d" * 64,
                lease,
                Jsonb(quotas),
            ),
        ).fetchone()
        assert row is not None and row[0] is not None
        return str(row[0])

    def consume(self, grant: str) -> None:
        self.consumer.execute("select sync_consume(%s)", (grant,))


@pytest.fixture
def quotas(database: Database) -> Iterator[Quotas]:
    with (
        local_operator_endpoint(database) as port,
        psycopg.connect(database.url("postgres"), port=port, autocommit=True) as admin,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs,
        psycopg.connect(database.url("api_rw"), autocommit=True) as api,
        psycopg.connect(database.url("migrator"), autocommit=True) as maintenance,
    ):
        admin.execute(
            "alter role sync_grant_consumer login password 'synthetic_consumer'"
        )
        consumer_url = database.url("jobs_rw").replace(
            "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
        )
        with psycopg.connect(consumer_url, autocommit=True) as consumer:
            source, invocation = str(uuid4()), str(uuid4())
            jobs.execute(
                "insert into run(id,job,trigger,git_sha,status) "
                "values(%s,'publish','manual',%s,'passed'),"
                "(%s,'sync','schedule',%s,'running')",
                (source, "a" * 40, invocation, "a" * 40),
            )
            jobs.execute(
                "insert into run_step(run_id,name,kind,started_at,wall_ms,status) "
                "values(%s,'publish','publish',now(),0,'passed')",
                (source,),
            )
            api.execute(
                "select sync_verify(true,'example/repository','main',%s,%s,%s,300)",
                ("a" * 40, "b" * 64, "c" * 64),
            )
            try:
                yield Quotas(
                    database, jobs, api, maintenance, consumer, source, invocation
                )
            finally:
                admin.execute("alter role sync_grant_consumer nologin password null")


@pytest.mark.parametrize("hard,lease", [(False, 90), (True, 150)])
def test_actual_reservations_count_split_and_replayed_requests_after_reconnect(
    quotas: Quotas,
    hard: bool,
    lease: int,
) -> None:
    ceiling, fresh, payload = (32, 24, 524288) if hard else (16, 12, 262144)
    grant = quotas.grant("read", size=payload, requests=fresh, lease=lease, hard=hard)
    quotas.consume(grant)
    with pytest.raises(psycopg.Error):
        quotas.consume(grant)
    assert quotas.api.execute(
        "select extract(epoch from expires_at-issued_at)::int from sync_grant "
        "where id=%s",
        (grant,),
    ).fetchone() == (lease,)
    quotas.consumer.execute("select sync_release_read(%s)", (grant,))
    consumer_url = quotas.database.url("jobs_rw").replace(
        "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
    )
    for _ in range(ceiling):
        # Split parts and replayed parts both consume one committed request.
        with psycopg.connect(consumer_url, autocommit=True) as restarted_consumer:
            restarted_consumer.execute(
                "select sync_consume(%s)", (quotas.grant("send", hard=hard),)
            )
    with pytest.raises(psycopg.errors.CheckViolation) as refused:
        quotas.consume(quotas.grant("send", hard=hard))
    assert refused.value.diag.constraint_name == "sync_quota_consumption_check"
    with psycopg.connect(quotas.database.url("api_rw"), autocommit=True) as restarted:
        assert restarted.execute(
            "select attempted_requests,reserved_bytes from sync_quota"
        ).fetchone() == (ceiling, payload)


def test_actual_selection_keeps_replay_headroom_and_refuses_oversized_payload(
    quotas: Quotas,
) -> None:
    for hard, requests, payload in ((False, 13, 262144), (True, 25, 524288)):
        with pytest.raises(psycopg.errors.CheckViolation) as refused:
            quotas.consume(
                quotas.grant("read", requests=requests, size=payload, hard=hard)
            )
        assert refused.value.diag.constraint_name == "sync_selection_bounds_check"
    for hard, requests, callback in ((False, 12, 5), (True, 24, 9)):
        with pytest.raises(psycopg.errors.CheckViolation) as refused:
            quotas.consume(
                quotas.grant(
                    "read", requests=requests, callback_requests=callback, hard=hard
                )
            )
        assert refused.value.diag.constraint_name == "sync_selection_bounds_check"
    with pytest.raises(psycopg.errors.CheckViolation):
        quotas.grant("read", size=524289, hard=True)
    assert quotas.api.execute("select count(*) from sync_quota").fetchone() == (0,)


def test_actual_concurrent_reservations_and_manual_retry_rolling_boundary(
    quotas: Quotas,
) -> None:
    first = quotas.grant("read")
    second = quotas.grant("read")
    url = quotas.database.url("jobs_rw").replace(
        "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
    )

    def reserve(grant: str) -> bool:
        with psycopg.connect(url, autocommit=True) as connection:
            try:
                connection.execute("select sync_consume(%s)", (grant,))
                return True
            except psycopg.Error as error:
                assert error.sqlstate == "55P03"
                return False

    with ThreadPoolExecutor(max_workers=2) as threads:
        assert sorted(threads.map(reserve, (first, second))) == [False, True]
    quotas.jobs.execute(
        "update run set status='failed',finished_at=now() where id=%s",
        (quotas.invocation,),
    )
    quotas.invocation = str(uuid4())
    quotas.jobs.execute(
        "insert into run(id,job,trigger,git_sha,status) "
        "values(%s,'sync','manual',%s,'running')",
        (quotas.invocation, "a" * 40),
    )
    with pytest.raises(psycopg.errors.CheckViolation) as refused:
        quotas.consume(quotas.grant("read"))
    assert refused.value.diag.constraint_name == "sync_quota_reservation_check"
    quotas.maintenance.execute(
        "update sync_quota set started_at=started_at-interval '24 hours',"
        "deadline=deadline-interval '24 hours'"
    )
    quotas.consume(quotas.grant("read"))
    assert quotas.api.execute("select count(*) from sync_quota").fetchone() == (2,)


def test_actual_verification_expiry_during_work_refuses_before_another_send(
    quotas: Quotas,
) -> None:
    grant = quotas.grant("read")
    quotas.consume(grant)
    quotas.maintenance.execute(
        "update sync_verification set "
        "verified_at=clock_timestamp()-interval '2 minutes',"
        "expires_at=clock_timestamp()-interval '1 minute'"
    )
    with pytest.raises(psycopg.Error):
        quotas.consumer.execute("select sync_release_read(%s)", (grant,))
    with pytest.raises(psycopg.Error):
        quotas.grant("send")
    assert quotas.api.execute(
        "select attempted_requests from sync_quota"
    ).fetchone() == (0,)


def test_jobs_observer_rebuilds_due_publish_after_later_chain_failure(
    quotas: Quotas,
    receiver: Receiver,
) -> None:
    quotas.jobs.execute(
        "update run set job='chain',status='failed' where id=%s", (quotas.source,)
    )
    published = quotas.jobs.execute(
        "select started_at from run_step where run_id=%s and kind='publish'",
        (quotas.source,),
    ).fetchone()[0]
    definition = SyncDefinition(
        "orders",
        "@owner",
        "sync_orders",
        "model.project.fct_orders",
        {"id": "external_id"},
        ("id",),
        SyncDestination("fixture", "https://public.test", ("DESTINATION__TOKEN",)),
        "after_publish",
        SyncLimits(),
    )
    assert due_deadline(
        quotas.jobs, definition, "b" * 64, "a" * 40
    ) == published + timedelta(seconds=360)
    quotas.jobs.execute(
        "insert into job_request(job,args,requested_by,run_id,trigger) "
        "values('sync',%s,'schedule',%s,'schedule')",
        (
            Jsonb(
                {
                    "sync_name": "orders",
                    "definition_digest": "b" * 64,
                    "source_run_id": quotas.source,
                }
            ),
            quotas.invocation,
        ),
    )
    quotas.consume(quotas.grant("read"))
    started = quotas.jobs.execute(
        "select started_at from run where id=%s",
        (quotas.invocation,),
    ).fetchone()[0]
    assert due_deadline(
        quotas.jobs, definition, "b" * 64, "a" * 40
    ) <= started + timedelta(seconds=360)
    assert not observe_syncs(
        quotas.jobs,
        [definition],
        state_uri="file:///missing-private-state",
        definition_digest="b" * 64,
        git_sha="a" * 40,
        now=NOW,
        dispatcher_observed_at=NOW,
    ).available
    quotas.jobs.execute(
        "update run set status='passed' where id=%s", (quotas.invocation,)
    )
    assert due_deadline(quotas.jobs, definition, "b" * 64, "a" * 40) is None
    from metrics_book_runner.sync_worker import enqueue_publish

    now = published + timedelta(hours=2)
    for sha, healthy in (("a" * 40, False), ("c" * 40, True)):
        deadline = due_deadline(quotas.jobs, definition, "d" * 64, sha)
        assert (deadline is None) == healthy
        report_sync_health(
            SyncHealth(now, now, True, next_deadline=deadline),
            {"GATUS_URL": receiver.url, "GATUS_TOKEN": "synthetic-heartbeat"},
            now,
        )
        assert receiver.received[-1][0].endswith(f"success={str(healthy).lower()}")
    assert not enqueue_publish(quotas.jobs, definition, "d" * 64, "c" * 40)


def test_private_observer_reopens_real_dlt_as_uid_1003(
    uid_image: str, tmp_path: Path, database: Database, jobs_network: None
) -> None:
    script = tmp_path / "observe.py"
    script.write_text('''
import json, os, subprocess, sys, psycopg
from dataclasses import replace
from datetime import UTC, datetime
from psycopg.types.json import Jsonb
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner.identity import lane_command
from metrics_book_runner.sync_monitoring import (
    observe_private_state, observe_syncs, health_metrics, SyncObservationError)
from metrics_book_runner.sync_control import RunFact
uri = 'file:///private/guard/state'
create = """
from metrics_book_runner.protection import private_sync_state
root = private_sync_state('file:///private/guard/state')
import dlt
p = dlt.pipeline(pipeline_name='orders', pipelines_dir=str(root), destination='dummy')
p.extract([{'id':'private-row-key'}], table_name='records')
"""
subprocess.run(lane_command(1003, [sys.executable, '-I', '-c', create]), check=True,
               env={'PATH':'/usr/bin:/bin','RUNTIME__DLTHUB_TELEMETRY':'false'})
facts = [RunFact('private-run-id','failed',attempted_requests=0)]
first = observe_private_state(uri, 'orders', facts)
assert first.pending and first.extracted_packages == 1 and first.bytes > 0
assert 'private-row-key' not in repr(first) and 'private-run-id' not in repr(first)
from metrics_book.ops.sync import local_observer
from metrics_book_runner.sync_monitoring import local_sync_status
from metrics_book_runner.sync_preview import SyncRefusedError
logins = json.loads(sys.stdin.read())
login, admin_login = logins['jobs_rw'], logins['migrator']
with psycopg.connect(login, autocommit=True) as connection:
    with local_sync_status(connection, uri, origin='https://public.test'):
        observed = local_observer.get()('orders', 'https://public.test')
        assert observed['observed'] and observed['pending']
        assert observed['ambiguous'] is True
        assert observed['reason'] is None
        try:
            local_observer.get()('orders', 'https://different.test')
        except SyncRefusedError as error:
            assert error.code == 'sync.unavailable'
        else:
            raise AssertionError('another deployment authorized local observation')
    assert local_observer.get() is None
with local_sync_status(connection, uri, origin='https://public.test'):
    try:
        local_observer.get()('orders', 'https://public.test')
    except SyncRefusedError as error:
        assert error.code == 'sync.unavailable'
    else:
        raise AssertionError('closed connection escaped refusal envelope')
remove = "import shutil; shutil.rmtree('/private/guard/state/orders')"
subprocess.run(lane_command(1003, [sys.executable, '-I', '-c', remove]), check=True)
assert not observe_private_state(uri, 'orders', facts).pending
definition = SyncDefinition('orders', '@owner', 'sync_orders',
    'model.project.fct_orders', {'id':'external_id'}, ('id',),
    SyncDestination('fixture', 'https://public.test', ('DESTINATION__TOKEN',)),
    'manual', SyncLimits())
with psycopg.connect(login, autocommit=True) as connection:
    source = connection.execute(
        "insert into run(job,trigger,git_sha,status) "
        "values('publish','manual',%s,'passed') returning id", ('a'*40,)
    ).fetchone()[0]
    for name, status in [('orders','failed'), ('customers','passed')]:
        run = connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values('sync','manual',%s,%s) returning id", ('a'*40,status)
        ).fetchone()[0]
        with psycopg.connect(admin_login, autocommit=True) as admin:
            admin.execute(
                "insert into job_request(job,args,requested_by,run_id) "
                "values('sync',%s,'synthetic',%s)",
                (Jsonb({'sync_name':name,'source_run_id':str(source),'definition_digest':'b'*64}),run))
        now = datetime.now(UTC)
        health = observe_syncs(connection,
            [definition, replace(definition, name='customers',
                principal='sync_customers')],
            state_uri=uri, definition_digest='b'*64, git_sha='a'*40, now=now,
            dispatcher_observed_at=now)
        assert health.available and health.failures == 1 and health.pending == 0
        assert 'job_exit_code{job="sync"} 1' in health_metrics(health, now)
try:
    observe_private_state('file:///private/missing', 'orders', facts)
except SyncObservationError as error:
    assert str(error) == 'sync_observation_unavailable'
else:
    raise AssertionError('unreadable state was accepted')
''')
    setup = """
import os, sys
from metrics_book_runner.identity import worker_command
os.execv('/usr/bin/setpriv', worker_command([sys.executable,'-I','/probe.py']))
"""
    completed = subprocess.run(
        [
            "docker",
            "run",
            "-i",
            "--rm",
            "--name=" + container_name() + "_sync_observer",
            *WORKER_OPTIONS,
            "--ulimit=core=1",
            f"--network={container_name()}_reach",
            "--memory=512m",
            "--cpus=1",
            "--read-only",
            "--tmpfs=/tmp:mode=1777",
            "--tmpfs=/private:mode=0755",
            "--tmpfs=/private/guard/state:uid=1003,gid=1003,mode=0700",
            f"--volume={script}:/probe.py:ro",
            "--entrypoint=python",
            uid_image,
            "-I",
            "-c",
            setup,
        ],
        input=json.dumps(
            {
                role: database.url(role).replace(
                    f"127.0.0.1:{database.port}", "database:5432"
                )
                for role in ("jobs_rw", "migrator")
            }
        ),
        text=True,
        capture_output=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr


@pytest.mark.parametrize("scenario", ["available", "held", "middle_busy"])
def test_health_releases_the_lane_between_syncs_and_marks_skips_unavailable(
    uid_image: str,
    database: Database,
    testkit_postgres_network: str,
    project: Project,
    tmp_path: Path,
    scenario: str,
) -> None:
    from sync_observation_support import (
        PER_SYNC_OBSERVATION_PROBE,
        run_sync_observation_probe,
    )

    run_sync_observation_probe(
        uid_image,
        database,
        testkit_postgres_network,
        tmp_path,
        PER_SYNC_OBSERVATION_PROBE,
        scenario="health:" + scenario,
        project=project.root,
    )


def test_local_status_waits_four_seconds_then_preserves_the_held_lane(
    database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time

    from metrics_book.ops.sync import local_observer
    from metrics_book_runner.lock import SYNC_LOCK, take_sync_lock
    from metrics_book_runner.sync_monitoring import local_sync_status
    from metrics_book_runner.sync_preview import SyncRefusedError

    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as holder,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as reader,
        local_sync_status(reader, "file:///unused", origin="https://public.test"),
    ):
        assert take_sync_lock(holder)
        observe = local_observer.get()
        assert observe is not None
        ticks = iter(index / 4 for index in range(17))
        sleeps: list[float] = []
        with monkeypatch.context() as clock:
            clock.setattr(time, "monotonic", lambda: next(ticks))
            clock.setattr(time, "sleep", sleeps.append)
            with pytest.raises(SyncRefusedError) as refused:
                observe("orders", "https://public.test")
        assert refused.value.code == "sync.busy"
        assert sleeps == [0.25] * 15
        assert not take_sync_lock(reader)
        assert holder.execute(
            "select pg_advisory_unlock(hashtext(%s))", (SYNC_LOCK,)
        ).fetchone() == (True,)
        assert take_sync_lock(reader)
