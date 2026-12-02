"""Run observation probes through testkit's real jobs identity and Postgres."""

import json
from pathlib import Path

from testkit.postgres import Database, container_name
from testkit.runner import PYTHON, runner


def run_sync_observation_probe(
    image: str,
    database: Database,
    network: str,
    tmp_path: Path,
    script: str,
    *,
    scenario: str,
    project: Path | None = None,
) -> None:
    with runner(
        image,
        tmp_path / "observer",
        name=container_name() + "_sync_observation",
        network=network,
        environment={},
        sync_state=True,
    ) as instance:
        if project is not None:
            instance.load(project)
        result = instance.identity(
            PYTHON,
            "-I",
            "-c",
            script,
            input=json.dumps(
                {
                    "jobs_rw": database.container_url("jobs_rw"),
                    "scenario": scenario,
                    "state_uri": "file:///data/sync",
                }
            ),
            timeout=60,
        )
        assert result.returncode == 0, result.stderr


PER_SYNC_OBSERVATION_PROBE = """
import json, sys, time
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
import psycopg
from metrics_book.definition_digest import definition_digest
from metrics_book.project import load_project
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner import records, sync_monitoring, sync_worker
from metrics_book_runner.lock import SYNC_LOCK, take_sync_lock
from metrics_book_runner.protection import SyncObservation, protect_process
protect_process()
payload = json.load(sys.stdin)
mode, scenario = payload['scenario'].split(':')
names = ('orders', 'customers', 'products')
project = replace(load_project(Path('/project')), syncs=tuple(SyncDefinition(
    name, '@owner', 'sync_' + name, 'model.project.' + name, {'id':'id'}, ('id',),
    SyncDestination('fixture', 'https://public.test', ('DESTINATION__TOKEN',)),
    'after_publish' if mode == 'worker' else 'manual', SyncLimits()) for name in names))
seen, attempted, between, sections = [], [], [], []
poll_started = None
monotonic = time.monotonic
class Finished(Exception):
    pass
with (
    psycopg.connect(payload['jobs_rw'], autocommit=True) as peer,
    psycopg.connect(payload['jobs_rw'], autocommit=True) as reader,
):
    def held(connection):
        return peer.execute(
            "select exists(select from pg_locks where pid=%s "
            "and locktype='advisory' and granted and objsubid=1 "
            "and classid::bigint = ((hashtext(%s)::bigint >> 32) & 4294967295) "
            "and objid::bigint = (hashtext(%s)::bigint & 4294967295))",
            (connection.info.backend_pid, SYNC_LOCK, SYNC_LOCK),
        ).fetchone() == (True,)
    def unlock_peer():
        peer.execute('select pg_advisory_unlock_all()')
    def profile(frame, event, argument):
        global poll_started
        if event != 'call':
            return
        if frame.f_code is psycopg.Connection.notifies.__code__:
            assert frame.f_locals['timeout'] == 2
            assert frame.f_locals['stop_after'] == 1
            raise Finished()
        caller = frame.f_back
        if frame.f_code is take_sync_lock.__code__:
            connection = frame.f_locals['connection']
            if caller.f_code not in (sync_worker.work.__code__,
                                     sync_monitoring.observe_syncs.__code__):
                return
            if poll_started is None:
                poll_started = monotonic()
            assert not held(connection), 'lane held across units of work'
            if 'definition' not in caller.f_locals:
                return
            name = caller.f_locals['definition'].name
            attempted.append(name)
            if scenario == 'held':
                return
            if scenario == 'middle_busy' and name == 'customers':
                assert take_sync_lock(peer)
            else:
                unlock_peer()
                assert take_sync_lock(peer), 'peer cannot enter between syncs'
                unlock_peer()
            if seen:
                between.append(name)
        elif (mode == 'worker' and frame.f_code in
              (records.begin_run.__code__, records.take_request.__code__)):
            assert held(frame.f_locals['connection'])
            sections.append(frame.f_code.co_name)
    def observe(uri, name, facts):
        connection = sys._getframe(1).f_locals['connection']
        assert held(connection), 'private state read outside the lane'
        assert not take_sync_lock(peer), 'private state read races a peer'
        seen.append(name)
        return SyncObservation(name == 'orders', 0, 0, 0, 0, name == 'customers')
    sync_monitoring.observe_private_state = observe
    if scenario == 'held':
        assert take_sync_lock(peer)
    sys.setprofile(profile)
    try:
        if mode == 'worker':
            source = reader.execute(
                "insert into run(job,trigger,git_sha,status) "
                "values('chain','manual',%s,'passed') returning id::text",
                ('a'*40,),
            ).fetchone()[0]
            records.insert_step(reader, run_id=source, name='publish', kind='publish',
                started_at=datetime.now(UTC), wall_ms=0, status='passed')
            # Keep the health cadence out of this one dispatcher poll.
            time.monotonic = lambda: 1.0
            try:
                sync_worker.work(project, payload['state_uri'],
                                 payload['jobs_rw'], 'a'*40)
            except Finished:
                pass
            else:
                raise AssertionError('worker did not finish its poll')
            queued = reader.execute(
                "select args->>'sync_name' from job_request where job='sync' "
                "and taken_at is null order by args->>'sync_name'",
            ).fetchall()
            expected = [] if scenario == 'held' else [('products',)]
            if scenario == 'available':
                expected.insert(0, ('customers',))
            assert queued == expected, queued
            if scenario != 'held':
                assert sections == ['begin_run', 'take_request'], sections
        else:
            now = datetime.now(UTC)
            health = sync_monitoring.observe_syncs(reader, project.syncs,
                state_uri=payload['state_uri'], definition_digest='b'*64,
                git_sha='a'*40, now=now, dispatcher_observed_at=now)
            assert not held(reader), 'health retained its lane lock'
            if scenario == 'available':
                assert health == sync_monitoring.SyncHealth(now, now, True, 2, 1, 1)
            else:
                assert health == sync_monitoring.SyncHealth(now, now, False)
                metrics = sync_monitoring.health_metrics(health, now)
                assert 'job_exit_code{job="sync"} NaN' in metrics
                assert 'metrics_book_sync_observer_failed{job="sync"} 1' in metrics
    finally:
        sys.setprofile(None)
    if scenario == 'held':
        assert seen == []
        assert poll_started is not None and monotonic() - poll_started < 1
        if mode == 'health':
            assert attempted == list(names)
        unlock_peer()
        if mode == 'worker':
            # The seed really is eligible; contention, not a missing publish,
            # prevented the worker from enqueuing all three syncs.
            digest = definition_digest(project.root)
            for definition in project.syncs:
                assert sync_worker.enqueue_publish(reader, definition, digest, 'a'*40)
    else:
        assert attempted == list(names), attempted
        assert seen == (list(names) if scenario == 'available'
                        else ['orders', 'products']), seen
        assert between == ['customers', 'products'], between
    unlock_peer()
    assert take_sync_lock(peer), 'observation leaked the lane lock'
"""
