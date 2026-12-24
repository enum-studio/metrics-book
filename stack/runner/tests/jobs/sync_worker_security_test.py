"""Separate queue claims and durable publish dispatch on real Postgres."""

import json
import subprocess
import sys
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from docker_test_support import record_resource
from lane_environment_support import embedded_lane_entry
from runner_support import GIT_SHA, REPOSITORY, sync_definition_document
from sync_adapter_test_support import (
    TEST_ADAPTER,
    register_sync_adapter,
    write_adapter_registry,
)
from sync_monitoring_security_test import Quotas, quotas
from test_secret_reach_security_test import jobs_network
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

from metrics_book.project import Project
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.lock import holds_run_locks, take_build_lock, take_sync_lock
from metrics_book_runner.sync_worker import enqueue_publish

__all__ = ["jobs_network", "quotas", "uid_image"]

DIGEST = "b" * 64
DEFINITION = SyncDefinition(
    "orders",
    "@owner",
    "sync_orders",
    "model.project.orders",
    {"order_id": "id"},
    ("order_id",),
    SyncDestination(
        "crm_contacts", "https://crm.example.com", ("DESTINATION__ORDERS__TOKEN",)
    ),
    "after_publish",
    SyncLimits(),
)


def publish(
    connection: records.Connection,
    *,
    trigger: str = "manual",
    status: str = "running",
    kind: str = "publish",
) -> str:
    row = connection.execute(
        "insert into run(job,trigger,git_sha,status,scale) "
        "values(%s,%s,%s,%s,%s) returning id::text",
        (
            "bench" if trigger == "bench" else "chain",
            trigger,
            GIT_SHA,
            status,
            1 if trigger == "bench" else None,
        ),
    ).fetchone()
    assert row is not None
    records.insert_step(
        connection,
        run_id=row[0],
        name=kind,
        kind=kind,
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    return row[0]


def queue(connection: records.Connection, source: str) -> str:
    return records.request_job(
        connection,
        "sync",
        {
            "sync_name": "orders",
            "definition_digest": DIGEST,
            "source_run_id": source,
        },
        by="test",
        trigger="schedule",
    )


def test_lanes_claim_only_their_requests_and_hold_different_locks(
    database: Database,
) -> None:
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as build,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as sync,
    ):
        source = publish(build)
        queued = queue(build, source)
        ordinary = records.request_job(build, "noop", {}, by="test", trigger="manual")
        request = records.take_request(build, GIT_SHA)
        assert request is not None and request.id == ordinary
        assert take_build_lock(build, 0)
        assert holds_run_locks(build, request.run_id)
        assert take_sync_lock(sync)
        export = records.take_request(sync, GIT_SHA, sync_only=True)
        assert export is not None and export.id == queued
        assert holds_run_locks(sync, export.run_id)
        assert records.take_request(build, GIT_SHA) is None
        assert records.take_request(sync, GIT_SHA, sync_only=True) is None
        sync.execute("select pg_advisory_unlock_all()")
        assert not holds_run_locks(sync, export.run_id)
        assert holds_run_locks(build, request.run_id)


def test_abandonment_never_changes_the_peer_lane(database: Database) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        orphan = records.start_run(
            connection, job="sync", trigger="manual", git_sha=GIT_SHA
        )
        connection.execute("select pg_advisory_unlock_all()")
        live = records.start_run(
            connection, job="noop", trigger="manual", git_sha=GIT_SHA
        )
        records.begin_run(connection, live)
        assert connection.execute(
            "select status from run where id=%s", (orphan,)
        ).fetchone() == ("running",)
        own = records.start_run(
            connection, job="sync", trigger="manual", git_sha=GIT_SHA
        )
        records.begin_run(connection, own, sync_only=True)
        assert connection.execute(
            "select status from run where id=%s", (orphan,)
        ).fetchone() == ("failed",)
        assert connection.execute(
            "select status from run where id=%s", (live,)
        ).fetchone() == ("running",)


def test_sync_locks_never_authorize_pruning(
    database: Database, tmp_path: Path, context: JobContext
) -> None:
    from metrics_book_runner.context import LockLost
    from metrics_book_runner.jobs import expire_query_results, publish
    from metrics_book_runner.warehouses import WarehouseError
    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        assert take_sync_lock(connection)
        run = records.start_run(
            connection, job="sync", trigger="manual", git_sha=GIT_SHA
        )
        warehouse = DuckdbWarehouse(build_path=tmp_path / "build", marts=tmp_path)
        warehouse.bind_run(connection, run)
        with pytest.raises(WarehouseError, match="prune_locks"):
            warehouse.confirm_prune_locks()
        context.connection, context.run_id = connection, run
        connection.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status) "
            "values(%s,'dbt build','dbt_build',now(),0,'passed')",
            (run,),
        )
        for job in (publish, expire_query_results):
            with pytest.raises(LockLost):
                job.run(context)


def test_dispatch_uses_newest_publish_even_if_catalog_failed_and_survives_restart(
    database: Database,
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        publish(connection, status="passed")
        latest = publish(connection, status="failed")
        publish(connection, trigger="bench", status="passed")
        assert enqueue_publish(connection, DEFINITION, DIGEST, GIT_SHA)
        assert not enqueue_publish(connection, DEFINITION, DIGEST, GIT_SHA)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as restarted:
        assert not enqueue_publish(restarted, DEFINITION, DIGEST, GIT_SHA)
        assert restarted.execute(
            "select args->>'source_run_id' from job_request"
        ).fetchall() == [(latest,)]
        assert restarted.execute(
            "select status from run where id=%s", (latest,)
        ).fetchone() == ("failed",)
        publish(restarted, kind="rollback")
        assert not enqueue_publish(restarted, DEFINITION, "c" * 64, GIT_SHA)


def test_catalog_process_failure_after_publish_keeps_dispatch_evidence(
    database: Database, project: Project
) -> None:
    (project.root / "syncs.yml").write_text("version: [invalid\n")
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        source = publish(connection, status="passed")
        failed_catalog = subprocess.run(
            [
                sys.executable,
                "-m",
                "metrics_book.sync_catalog",
                str(project.root),
                GIT_SHA,
            ],
            cwd=REPOSITORY,
            capture_output=True,
            timeout=10,
            check=False,
        )
        assert failed_catalog.returncode != 0
        assert enqueue_publish(connection, DEFINITION, DIGEST, GIT_SHA)
        request = connection.execute(
            "select args->>'source_run_id' from job_request where job='sync'"
        ).fetchone()
        assert request == (source,)


def test_dispatch_interval_and_manual_declarations(database: Database) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        source = publish(connection)
        assert not enqueue_publish(
            connection, replace(DEFINITION, trigger="manual"), DIGEST, GIT_SHA
        )
        queued = queue(connection, source)
        invocation = records.start_run(
            connection, job="sync", trigger="manual", git_sha=GIT_SHA
        )
        connection.execute(
            "update job_request set taken_at=now(),run_id=%s where id=%s",
            (invocation, queued),
        )
        records.finish_run(connection, invocation, "failed", "sync.unavailable")
        publish(connection)
        assert not enqueue_publish(connection, DEFINITION, DIGEST, GIT_SHA)
        connection.execute(
            "update run set started_at=started_at-interval '2 hours' where id=%s",
            (invocation,),
        )
        assert enqueue_publish(connection, DEFINITION, DIGEST, GIT_SHA)


def test_sync_definition_cannot_read_another_column(quotas: Quotas) -> None:
    from metrics_book_runner.sync_control import SyncControl
    from metrics_book_runner.sync_preview import SyncRefusedError
    from metrics_book_runner.warehouses.export import PublishedInput

    definition = replace(DEFINITION, columns={"id": "id"}, primary_key=("id",))
    grant = quotas.grant("read")
    assert quotas.maintenance.execute(
        "select fields from sync_grant where id=%s", (grant,)
    ).fetchone() == (["id"],)
    source = PublishedInput(
        quotas.source, GIT_SHA, definition.model, ("id", "amount"), ("id",), b"{}"
    )
    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed"):
        SyncControl(
            quotas.consumer,
            quotas.consumer,
            definition,
            source,
            quotas.invocation,
            DIGEST,
            ("id",),
        )


def test_dispatch_arguments_cannot_expand_the_environment(
    project: Project, database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    register_sync_adapter(monkeypatch, "crm_contacts")
    import os
    from dataclasses import replace

    import yaml

    from metrics_book_runner.context import JobContext
    from metrics_book_runner.sync_worker import child_environment

    names = (
        "DESTINATION__ORDERS__TOKEN",
        "DESTINATION__OTHER__TOKEN",
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
    )
    manifest = yaml.safe_load((project.root / "secrets.yml").read_text())
    manifest.extend(
        {
            "name": name,
            "used_by": ["jobs"],
            "description": "Test only",
            "required": False,
            "rotate_days": 90,
        }
        for name in names[:2]
    )
    (project.root / "secrets.yml").write_text(yaml.safe_dump(manifest))
    # The manifest admits a sync destination name only while syncs.yml declares it.
    declared = [
        {
            "name": name,
            "owner": "@owner",
            "principal": "sync_" + name,
            "model": "model.project.orders",
            "columns": {"order_id": "id"},
            "primary_key": ["order_id"],
            "trigger": "after_publish",
            "destination": {
                "adapter": "crm_contacts",
                "origin": "https://crm.example.com",
                "secret_names": [secret],
            },
        }
        for name, secret in zip(("orders", "other"), names[:2], strict=True)
    ]
    (project.root / "syncs.yml").write_text(
        yaml.safe_dump({"version": 1, "syncs": declared})
    )
    other = replace(
        DEFINITION,
        name="other",
        destination=replace(DEFINITION.destination, secret_names=(names[1],)),
    )
    selected = replace(project, syncs=(DEFINITION, other))
    for name in (*names, "DATABASE_URL", "OPENAI_API_KEY", "SOURCES__SHOP__TOKEN"):
        monkeypatch.setenv(name, "synthetic-" + name)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        context = JobContext(
            connection=connection,
            run_id=str(uuid4()),
            project=selected,
            git_sha=GIT_SHA,
            args={"environment": dict(os.environ), "access_names": list(names)},
            secret_values=(),
        )
        scoped = child_environment(context, "orders")
        assert names[0] in scoped and names[1] not in scoped
        assert names[0] not in child_environment(context, "orders", destination=False)
        assert set(scoped) <= {
            names[0],
            names[2],
            names[3],
            "PATH",
            "LANG",
            "TZ",
            "RUNTIME__DLTHUB_TELEMETRY",
        }
        with pytest.raises(ValueError, match="cannot receive"):
            context._step_environment("orders", "sync", {names[1]: "synthetic"})


def test_protected_sync_clears_exec_credentials_beside_real_renderer(
    uid_image: str, tmp_path: Path
) -> None:
    import json
    import subprocess

    from runner_support import REPOSITORY
    from testkit.postgres import container_name
    from uid_boundary_security_test import WORKER_OPTIONS

    folder = tmp_path / "image"
    folder.mkdir()
    core = REPOSITORY / "stack/runner/src/metrics_book_runner/jobs/sync.py"
    probe = """
def main():
    credentials = take_credentials()
    limit_resources()
    assert resource.getrlimit(resource.RLIMIT_CPU) == (120, 120)
    assert resource.getrlimit(resource.RLIMIT_AS) == (2*1024**3, 2*1024**3)
    assert resource.getrlimit(resource.RLIMIT_FSIZE) == (64*1024**2, 64*1024**2)
    assert not any(str(getattr(m, '__file__', '')).startswith('/project/')
                   for m in tuple(sys.modules.values()))
    assert credentials['DESTINATION__ORDERS__TOKEN'] == 'synthetic-token'
    import subprocess
    script = "import os; assert not any(" + (
        "k.startswith(('DESTINATION__', 'SYNC_')) for k in os.environ)"
    )
    subprocess.run([sys.executable, '-I', '-c', script], check=True)
    print('ready', flush=True)
    sys.stdin.buffer.read(1)
"""
    (folder / "sync.py").write_text(
        core.read_text().replace(
            'if __name__ == "__main__":', probe + '\nif __name__ == "__main__":'
        )
    )
    previews = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/jobs/report_previews.py"
    )
    injection = (
        REPOSITORY / "stack/runner/tests/jobs/preview_compromise_probe.txt"
    ).read_text()
    (folder / "report_previews.py").write_text(
        previews.read_text().replace(
            'if __name__ == "__main__":',
            injection.replace("PROBE_VECTOR", repr("identity"))
            + '\nif __name__ == "__main__":',
        )
    )
    policy = (
        (REPOSITORY / "apps/api/src/spa/report-frame.ts")
        .read_text()
        .split('export const REPORT_FRAME_POLICY =\n  "', 1)[1]
        .split('";', 1)[0]
    )
    (folder / "policy.json").write_text(json.dumps(policy))
    (folder / "probe.py").write_text("""
import json, subprocess, sys
from metrics_book_runner.identity import start_sync
from metrics_book_runner.descendants import stop_other_processes
from metrics_book_runner.protection import protect_process
protect_process()
child = start_sync(state_uri='file:///private/state', environment={
    'DESTINATION__ORDERS__TOKEN':'synthetic-token',
    'SYNC_GRANT_DATABASE_URL':'synthetic-consumer',
    'SYNC_RESULT_WRITER_DATABASE_URL':'synthetic-writer'})
assert child.stdout.readline() == b'ready\\n'
render = subprocess.run([sys.executable, '-I', '/render_probe.py', 'identity'],
                        capture_output=True, timeout=60)
assert render.returncode == 0, render.stderr.decode()
assert json.loads(render.stdout)['passed']
assert child.poll() is None
child.stdin.write(b'x'); child.stdin.flush()
assert child.wait(timeout=5) == 0
assert stop_other_processes(lane='sync').quiescent
""")
    name = container_name() + "_sync_dispatch"
    command = [
        "docker",
        "run",
        "--rm",
        "--name=" + name,
        *WORKER_OPTIONS,
        "--ulimit=core=1",
        "--read-only",
        "--init",
        f"--mount=type=volume,source={name}_build,target=/data/build",
        f"--mount=type=volume,source={name}_marts,target=/data/marts",
        "--network=bridge",
        "--dns=127.0.0.1",
        "--memory=2560m",
        "--cpus=2",
        "--pids-limit=512",
        "--tmpfs=/tmp:mode=1777,size=512m",
        "--tmpfs=/private:mode=0755",
        "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
        f"--volume={folder}/sync.py:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
        f"--volume={folder}/report_previews.py:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/report_previews.py:ro",
        f"--volume={folder}/policy.json:/policy.json:ro",
        f"--volume={folder}/probe.py:/probe.py:ro",
        f"--volume={REPOSITORY}/stack/runner/tests/jobs/preview_image_probe.py:/render_probe.py:ro",
        "--entrypoint=python",
        uid_image,
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "python",
        "-I",
        "/probe.py",
    ]
    for volume in (name + "_build", name + "_marts"):
        record_resource("volume", volume)
    try:
        result = subprocess.run(
            command, check=False, capture_output=True, text=True, timeout=120
        )
        assert result.returncode == 0, result.stdout + result.stderr
    except subprocess.TimeoutExpired:
        subprocess.run(
            ["docker", "rm", "--force", name],
            check=False,
            capture_output=True,
            timeout=60,
        )
        raise

    finally:
        subprocess.run(
            ["docker", "volume", "rm", name + "_build", name + "_marts"],
            capture_output=True,
            check=False,
            timeout=60,
        )


def test_consumer_commit_delayed_past_handoff_never_releases_input(
    quotas: Quotas,
) -> None:
    import hashlib
    import time

    from metrics_book_runner.warehouses import WarehouseError
    from metrics_book_runner.warehouses.export import PublishedInput, ReadLease

    source = PublishedInput(
        quotas.source, "a" * 40, "model.project.orders", ("id",), ("id",), b"{}"
    )
    grant = quotas.grant("read")
    # Run the real deferred validity checks before the last deferred trigger
    # holds COMMIT. The database cannot constrain this caller-controlled delay.
    owner = quotas.maintenance
    owner.execute(
        "create function public.delay_sync_commit() returns trigger "
        "language plpgsql as $$ begin perform pg_sleep(2.1); return new; end $$"
    )
    owner.execute(
        "create constraint trigger zzz_delay_sync_commit after update on "
        "public.sync_grant deferrable initially deferred for each row "
        "execute function public.delay_sync_commit()"
    )
    try:
        lease = ReadLease(
            quotas.consumer,
            grant,
            source,
            hashlib.sha256(b"{}").hexdigest(),
            time.monotonic() + 90,
            1,
            1024,
        )
        with pytest.raises(WarehouseError, match="export_deadline"):
            lease.start(source)
        assert quotas.maintenance.execute(
            "select consumed_at is not null from sync_grant where id=%s", (grant,)
        ).fetchone() == (True,)
    finally:
        owner.execute("drop trigger zzz_delay_sync_commit on public.sync_grant")
        owner.execute("drop function public.delay_sync_commit()")


@pytest.mark.parametrize("failed", ["worker", "helper", "uncertain"])
def test_supervisor_recovers_build_without_killing_sync_peer(
    database: Database, uid_image: str, tmp_path: Path, failed: str
) -> None:
    import subprocess

    from runner_support import wait_until
    from test_secret_reach_security_test import running_job
    from testkit.postgres import docker

    # Exercise the existing worker/supercronic supervisor. The adopted sync
    # child must remain alive while the failed build lane is cleaned and replaced.
    body = """
import os, sys, time
from pathlib import Path
from metrics_book_runner.identity import start_sync
Path('/control/build').write_text(str(os.getpid()))
peer = start_sync(state_uri='file:///private/state', environment={})
assert peer.stdout.readline() == b'ready\\n'
Path('/control/peer').write_text(str(peer.pid))
while True: time.sleep(1)
"""
    probe = tmp_path / "sync_probe.py"
    probe.write_text(
        "import os, time\nprint('ready', flush=True)\nwhile True: time.sleep(1)\n"
    )
    reaper = tmp_path / "reaper.py"
    reaper.write_text(
        "import os\nfrom pathlib import Path\n"
        "with Path('/control/reaped-'+str(os.getuid())).open('a') as f: f.write('x')\n"
        "raise SystemExit(1)\n"
    )
    with running_job(
        database,
        tmp_path,
        uid_image,
        command=("worker", "--with-scheduler"),
        body=body,
        security_options=(
            "--tmpfs=/private:mode=0755",
            "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
            f"--volume={probe}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
            *(
                [
                    f"--volume={reaper}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/lane_reaper.py:ro"
                ]
                if failed == "uncertain"
                else []
            ),
        ),
    ) as (name, connection):
        wait_until((tmp_path / "control/peer").exists, timeout_seconds=20)
        build = (tmp_path / "control/build").read_text()
        peer = (tmp_path / "control/peer").read_text()
        if failed == "helper":
            docker(
                "exec",
                name,
                "python",
                "-c",
                "from pathlib import Path; import os,signal; os.seteuid(1001); "
                "next(Path('/tmp').glob('mbr-*/crontab')).write_text("
                "'* * * * * mbr request noop --trigger schedule --by schedule\\n'); "
                "os.seteuid(0); os.kill(next(int(p.parent.name) "
                "for p in Path('/proc').glob('*/comm') "
                "if p.read_text().strip()=='supercronic'),signal.SIGKILL)",
            )
            wait_until(
                lambda: (
                    connection.execute(
                        "select id from job_request "
                        "where job='noop' and trigger='schedule'"
                    ).fetchone()
                    is not None
                ),
                timeout_seconds=75,
            )
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, check=True
            )
            assert logs.stderr.count("supervisor_helper_restarted") == 1
            docker("exec", name, "test", "-d", "/proc/" + peer)
            return

        docker(
            "exec",
            name,
            "python",
            "-c",
            "import os,signal,sys; os.kill(int(sys.argv[1]), signal.SIGKILL)",
            build,
        )
        if failed == "uncertain":
            marker = tmp_path / "control/reaped-1000"
            wait_until(
                lambda: marker.exists() and len(marker.read_text()) >= 3,
                timeout_seconds=20,
            )
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, check=True
            )
            assert logs.stderr.count("mbr: build_lane_stopped") == 1
            docker("exec", name, "test", "-d", "/proc/" + peer)
            return
        ordinary = records.request_job(
            connection, "noop", {}, by="test", trigger="manual"
        )
        wait_until(
            lambda: (
                connection.execute(
                    "select r.status from job_request j join run r on r.id=j.run_id "
                    "where j.id=%s",
                    (ordinary,),
                ).fetchone()
                == ("passed",)
            ),
            timeout_seconds=20,
        )
        docker("exec", name, "test", "-d", "/proc/" + peer)
        assert connection.execute(
            "select status from run where job='probe'"
        ).fetchall() == [("failed",)]


def test_supervisor_restarts_a_dead_worker_beside_the_live_lanes(
    database: Database, uid_image: str, tmp_path: Path, jobs_network: None
) -> None:
    import subprocess

    from runner_support import wait_until
    from testkit.postgres import container_name, docker
    from uid_boundary_security_test import WORKER_OPTIONS

    control = tmp_path / "control"
    control.mkdir()
    control.chmod(0o777)
    build = tmp_path / "build_worker.py"
    build.write_text(
        "import os,time,psycopg; from pathlib import Path; "
        "psycopg.connect(os.environ['DATABASE_URL']).execute('select 1').fetchone(); "
        "Path('/control/build').write_text(str(os.getpid())); "
        "time.sleep(120)"
    )
    sync = tmp_path / "sync_worker.py"
    sync.write_text(
        "import os,time,sys; from pathlib import Path; "
        "from metrics_book_runner.identity import start_sync; "
        "Path('/control/sync-worker').write_text(str(os.getpid())); "
        "child=start_sync(state_uri='file:///private/state',environment={}); "
        "assert child.stdout.readline()==b'ready\\n'; "
        "p=Path('/control/sync-pids'); "
        "p.open('a').write(str(child.pid)+'\\n'); time.sleep(120)"
    )
    action = tmp_path / "action_worker.py"
    action.write_text(
        "import os,time,sys; from pathlib import Path; "
        "from metrics_book_runner.identity import start_sync; "
        "Path('/control/action-worker').write_text(str(os.getpid())); "
        "child=start_sync(action=True,environment={}); "
        "assert child.stdout.readline()==b'ready\\n'; "
        "p=Path('/control/action-pids'); "
        "p.open('a').write(str(child.pid)+'\\n'); time.sleep(120)"
    )
    sync_probe = tmp_path / "sync.py"
    sync_probe.write_text(
        "import time\ndef main():\n print('ready',flush=True)\n time.sleep(120)\n"
        "if __name__ == '__main__': main()\n"
    )
    supervisor = tmp_path / "supervisor.py"
    supervisor.write_text(
        "from metrics_book_runner.protection import protect_process; "
        "protect_process(); "
        "from metrics_book_runner.cli import supervise; "
        "raise SystemExit(supervise(["
        "['/app/.venv/bin/python','/build_worker.py','worker'],"
        "['/app/.venv/bin/python','/sync_worker.py','sync-worker'],"
        "['/app/.venv/bin/python','/action_worker.py','action-worker']]))"
    )
    name = container_name() + "-sync-restart"
    jobs_url = database.url("jobs_rw").replace(
        f"127.0.0.1:{database.port}", "database:5432"
    )
    for volume in (name + "_build", name + "_marts"):
        record_resource("volume", volume)
    try:
        docker(
            "run",
            "--detach",
            "--name=" + name,
            *WORKER_OPTIONS,
            "--ulimit=core=1",
            "--network=" + container_name() + "_reach",
            "--read-only",
            "--pids-limit=512",
            "--init",
            f"--mount=type=volume,source={name}_build,target=/data/build",
            f"--mount=type=volume,source={name}_marts,target=/data/marts",
            "--tmpfs=/tmp:mode=1777",
            "--tmpfs=/private:mode=0755",
            "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
            "--volume=" + str(control) + ":/control",
            "--volume=" + str(build) + ":/build_worker.py:ro",
            "--volume=" + str(sync) + ":/sync_worker.py:ro",
            "--volume=" + str(action) + ":/action_worker.py:ro",
            "--volume=" + str(supervisor) + ":/supervisor.py:ro",
            "--volume="
            + str(sync_probe)
            + ":/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/"
            + "sync.py:ro",
            "--volume="
            + str(sync_probe)
            + ":/app/.venv/lib/python3.13/site-packages/metrics_book_runner/"
            + "action_lane.py:ro",
            "--env=DATABASE_URL=" + jobs_url,
            "--entrypoint=python",
            uid_image,
            "-I",
            "-m",
            "metrics_book_runner.identity",
            "python",
            "-I",
            "/supervisor.py",
        )
        build_pid_path = control / "build"
        wait_until(build_pid_path.exists)
        assert (
            docker("inspect", "--format={{.HostConfig.RestartPolicy.Name}}", name)
            == "no"
        )
        assert int(build_pid_path.read_text()) > 0

        def children(lane: str) -> list[str]:
            path = control / f"{lane}-pids"
            return path.read_text().splitlines() if path.exists() else []

        wait_until(lambda: bool(children("sync") and children("action")))
        # Each worker in turn: its own child goes with it, the other lane's stays.
        for lane, other in (("sync", "action"), ("action", "sync")):
            [initial], beside = children(lane), children(other)
            docker(
                "exec",
                name,
                "python",
                "-c",
                "import os,signal,sys; os.kill(int(sys.argv[1]),signal.SIGKILL)",
                (control / f"{lane}-worker").read_text(),
            )
            wait_until(lambda lane=lane: len(children(lane)) == 2)
            assert children(lane)[1] != initial
            assert children(other) == beside
            for pid in (build_pid_path.read_text(), beside[-1], children(lane)[1]):
                assert docker("exec", name, "test", "-d", "/proc/" + pid) == ""
            assert (
                docker("exec", name, "sh", "-c", f"ls -d /proc/{initial} || true") == ""
            )
    except AssertionError as error:
        logs = subprocess.run(
            ["docker", "logs", name], capture_output=True, text=True, check=False
        )
        raise AssertionError(
            f"{error}\ncontainer logs:\n{logs.stdout}\n{logs.stderr}"
        ) from error
    finally:
        subprocess.run(
            ["docker", "rm", "--force", name], capture_output=True, check=False
        )

        subprocess.run(
            ["docker", "volume", "rm", name + "_build", name + "_marts"],
            capture_output=True,
            check=False,
        )


@pytest.mark.parametrize(
    "lose_session,pending", [(False, False), (True, False), (False, True)]
)
def test_sync_worker_api_failure_leaves_build_and_publish_available(
    database: Database,
    uid_image: str,
    tmp_path: Path,
    lose_session: bool,
    pending: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    register_sync_adapter(monkeypatch, "crm_contacts")
    import yaml
    from runner_support import REPOSITORY, local_operator_endpoint, wait_until
    from test_secret_reach_security_test import running_job

    adapters = write_adapter_registry(
        tmp_path / "sync_adapters.py",
        replace(TEST_ADAPTER, name="crm_contacts", path="/records/{key}"),
    )
    worker = tmp_path / "sync_worker.py"
    worker_source = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/sync_worker.py"
    ).read_text()
    wait = (
        "            for _notification in connection.notifies(timeout=2, stop_after=1):"
    )
    # The file holds the action lane's loop as well, with a wait of its own.
    before, loop, sync_loop = worker_source.partition("\ndef work(")
    assert loop and sync_loop.count(wait) == 1
    worker.write_text(
        before
        + loop
        + sync_loop.replace(
            wait,
            """            assert not any(
                str(getattr(m, '__file__', '')).startswith('/project/')
                for m in tuple(sys.modules.values()))
            __import__('pathlib').Path('/control/scanned').touch()
"""
            + wait,
        )
    )
    with (
        local_operator_endpoint(database) as port,
        psycopg.connect(database.url("postgres"), port=port, autocommit=True) as admin,
    ):
        admin.execute(
            "alter role sync_grant_consumer login password 'synthetic_consumer'"
        )
        admin.execute("alter role sync_result_writer login password 'synthetic_writer'")
        secrets = {
            "SYNC_GRANT_DATABASE_URL": database.url("jobs_rw")
            .replace("jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer")
            .replace(f"127.0.0.1:{database.port}", "database:5432"),
            "SYNC_RESULT_WRITER_DATABASE_URL": database.url("jobs_rw")
            .replace("jobs_rw:jobs_rw_test", "sync_result_writer:synthetic_writer")
            .replace(f"127.0.0.1:{database.port}", "database:5432"),
            "DESTINATION__ORDERS__TOKEN": "synthetic-token",
        }
        body = """
import hashlib, os, subprocess, sys, time
from datetime import UTC, datetime
from pathlib import Path
from metrics_book.definition_digest import definition_digest
from metrics_book_runner import records
from metrics_book_runner.descendants import lane_processes
from metrics_book_runner.lane_environment import lane_environment

def launch_sync():
    environment = lane_environment('sync', context.project,
        {**os.environ, **FIXTURE_SYNC_INPUTS})
    return subprocess.Popen(['mbr', 'sync-worker', '--state-uri',
        'file:///private/state'], env=environment)

root = Path('/private/artifacts')
(root / (context.run_id + '.json')).write_text('{}')
(root / (context.run_id + '.json')).chmod(0o600)
context.record_step('dbt build', 'dbt_build', started_at=datetime.now(UTC),
    wall_ms=0, status='passed',
    detail={'artifact_sha256':hashlib.sha256(b'{}').hexdigest()})
context.record_step('publish', 'publish', started_at=datetime.now(UTC),
    wall_ms=0, status='passed')
if PENDING:
    from metrics_book_runner.identity import lane_command
    create = ("from metrics_book_runner.protection import private_sync_state; "
        "import dlt; "
        "p=dlt.pipeline(pipeline_name='orders', pipelines_dir="
        "str(private_sync_state('file:///private/state')), destination='dummy'); "
        "p.extract([{'id':1}], table_name='records'); assert p.has_pending_data")
    subprocess.run(lane_command(1003, [sys.executable, '-I', '-c', create]),
        env={'PATH':'/usr/bin:/bin','RUNTIME__DLTHUB_TELEMETRY':'false'}, check=True)
else:
    queued = records.request_job(context.connection, 'sync', {
    'sync_name':'orders','definition_digest':definition_digest(context.project.root),
    'source_run_id':context.run_id}, by='test', trigger='schedule')
child = launch_sync()
context.run_step('concurrent build', 'dbt_build',
    [sys.executable, '-c', 'import time; time.sleep(1)'])
if PENDING:
    while not Path('/control/scanned').exists(): time.sleep(.01)
    assert context.connection.execute(
        "select id from job_request where job='sync'").fetchone() is None
    child.terminate(); child.wait(timeout=5)
    return
if LOSE_SESSION:
    while not lane_processes('sync'): time.sleep(.01)
    context.connection.execute("select pg_terminate_backend(pid) from pg_stat_activity "
        "where application_name='metrics_book_sync_worker'")
    assert child.wait(timeout=10) != 0
    child = launch_sync()
while context.connection.execute("select r.status from job_request j "
    "join run r on r.id=j.run_id where j.id=%s", (queued,)
    ).fetchone() != ('failed',):
    time.sleep(.05)
child.terminate(); child.wait(timeout=5)
"""
        try:
            with running_job(
                database,
                tmp_path,
                uid_image,
                body=body.replace("LOSE_SESSION", repr(lose_session))
                .replace("PENDING", repr(pending))
                .replace("FIXTURE_SYNC_INPUTS", repr(secrets)),
                scripts={
                    "syncs.yml": yaml.safe_dump(
                        {"version": 1, "syncs": [sync_definition_document(DEFINITION)]}
                    )
                },
                extra_secrets=secrets,
                extra_environment={
                    "BUILD_ARTIFACTS_URI": "file:///private/artifacts",
                    "MARTS_URI": "file:///data/marts",
                },
                security_options=(
                    f"--volume={worker}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/sync_worker.py:ro",
                    f"--volume={adapters}:/app/.venv/lib/python3.13/site-packages/metrics_book/project/sync_adapters.py:ro",
                    "--tmpfs=/private:mode=0755",
                    "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
                    "--tmpfs=/private/artifacts:uid=1001,gid=1000,mode=0700",
                ),
            ) as (_, connection):
                wait_until(
                    lambda: (
                        connection.execute(
                            "select status from run where job='probe'"
                        ).fetchone()
                        == ("passed",)
                    ),
                    timeout_seconds=30,
                )
                assert connection.execute(
                    "select status from run where job='sync'"
                ).fetchall() == ([] if pending else [("failed",)])
                assert connection.execute(
                    "select status from run_step where kind='publish'"
                ).fetchall() == [("passed",)]
                if pending:
                    from metrics_book.definition_digest import definition_digest

                    assert enqueue_publish(
                        connection,
                        DEFINITION,
                        definition_digest(tmp_path / "project"),
                        GIT_SHA,
                    )
                elif lose_session:
                    assert connection.execute(
                        "select error from run where job='sync'"
                    ).fetchone() == (records.STOPPED_MID_RUN,)
                else:
                    assert connection.execute(
                        "select detail->>'code' from run_step where kind='sync_send'"
                    ).fetchone() == ("sync.unavailable",)
        finally:
            admin.execute("alter role sync_grant_consumer nologin password null")
            admin.execute("alter role sync_result_writer nologin password null")


def test_every_destination_credential_is_required(project: Project) -> None:
    import yaml

    from metrics_book.definition_digest import definition_digest
    from metrics_book_runner.jobs.sync import invoke
    from metrics_book_runner.sync_preview import SyncRefusedError

    names = ("DESTINATION__FIRST__TOKEN", "DESTINATION__SECOND__TOKEN")
    definition = replace(
        DEFINITION, destination=replace(DEFINITION.destination, secret_names=names)
    )
    (project.root / "syncs.yml").write_text(
        yaml.safe_dump({"version": 1, "syncs": [sync_definition_document(definition)]})
    )
    with pytest.raises(SyncRefusedError) as changed:
        invoke(
            {},
            dict(root=str(project.root), sync_name="orders", definition_digest=DIGEST),
        )
    assert changed.value.code == "sync.definition_changed"
    assert changed.value.suggestion == (
        "Wait for a publish from the deployed commit, then rerun."
    )
    child = subprocess.run(
        [sys.executable, "-m", "metrics_book_runner.jobs.sync"],
        input=json.dumps(
            dict(root=str(project.root), sync_name="orders", definition_digest=DIGEST)
        ),
        text=True,
        capture_output=True,
        check=True,
    )
    assert json.loads(child.stdout)["detail"]["refusal_reason"] == "definition_digest"
    for missing in names:
        with pytest.raises(SyncRefusedError) as refused:
            invoke(
                {name: "synthetic" for name in names if name != missing},
                {
                    "root": str(project.root),
                    "sync_name": "orders",
                    "mode": "run",
                    "definition_digest": definition_digest(project.root),
                },
            )
        assert refused.value.code == "sync.invalid"
        assert refused.value.field == "destination.secret_names"
        assert refused.value.value == missing
        assert refused.value.rule and refused.value.suggestion


def test_no_sync_project_needs_no_sync_worker_or_credential(
    project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    from typer.testing import CliRunner

    from metrics_book_runner.cli import app

    for name in (
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
    ):
        monkeypatch.delenv(name, raising=False)
    with embedded_lane_entry():
        result = CliRunner().invoke(
            app, ["sync-worker", "--state-uri", "file:///unused"]
        )
    assert result.exit_code == 0, result.output
    with embedded_lane_entry():
        refused = CliRunner().invoke(app, ["run", "sync"])
    assert refused.exit_code == 1 and "sync_requires_sync_worker" in refused.output


def test_sync_child_refuses_a_name_missing_from_the_project_catalog(
    project: Project,
) -> None:
    from metrics_book.definition_digest import definition_digest
    from metrics_book_runner.jobs.sync import invoke
    from metrics_book_runner.sync_preview import SyncRefusedError

    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed"):
        invoke(
            {},
            {
                "root": str(project.root),
                "sync_name": "orders",
                "mode": "run",
                "definition_digest": definition_digest(project.root),
            },
        )


@pytest.mark.parametrize("send_failure", [False, True])
def test_worker_observes_under_the_lane_lock_and_sends_after_unlock(
    uid_image: str,
    database: Database,
    testkit_postgres_network: str,
    project: Project,
    tmp_path: Path,
    send_failure: bool,
) -> None:
    from sync_observation_support import run_sync_observation_probe

    run_sync_observation_probe(
        uid_image,
        database,
        testkit_postgres_network,
        tmp_path,
        """
import json, os, sys, time
from dataclasses import replace
from pathlib import Path
import psycopg
from metrics_book.project import load_project
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner import sync_monitoring
from metrics_book_runner.lock import SYNC_LOCK, take_sync_lock
from metrics_book_runner.protection import protect_process
from metrics_book_runner.sync_worker import work
protect_process()
payload = json.load(sys.stdin)
project = replace(load_project(Path('/project')), syncs=(SyncDefinition(
    'orders', '@owner', 'sync_orders', 'model.project.orders', {'id':'id'}, ('id',),
    SyncDestination('fixture', 'https://public.test', ('DESTINATION__TOKEN',)),
    'manual', SyncLimits()),))
os.environ.update(VICTORIAMETRICS_URL='http://victoriametrics',
                  GATUS_URL='http://gatus', GATUS_TOKEN='synthetic-only')
events = []
worker_frame = None
dispatcher_locks = 0
class Finished(Exception):
    pass
with psycopg.connect(payload['jobs_rw'], autocommit=True) as inspector:
    def profile(frame, event, argument):
        global worker_frame, dispatcher_locks
        if (event == 'call'
                and frame.f_code is take_sync_lock.__code__
                and frame.f_back.f_code is work.__code__):
            dispatcher_locks += 1
            assert dispatcher_locks == 1, 'manual sync entered idle publish enqueue'
        if event == 'call' and frame.f_code is psycopg.Connection.notifies.__code__:
            assert frame.f_locals['timeout'] == 2
            assert worker_frame.f_locals['observed'] > 0
            raise Finished()
        if event == 'call' and frame.f_code is sync_monitoring.observe_syncs.__code__:
            worker_frame = frame.f_back
            connection = frame.f_locals['connection']
            assert inspector.execute(
                "select exists(select from pg_locks where pid=%s "
                "and locktype='advisory' and granted and objsubid=1 "
                "and classid::bigint = ((hashtext(%s)::bigint >> 32) & 4294967295) "
                "and objid::bigint = (hashtext(%s)::bigint & 4294967295))",
                (connection.info.backend_pid, SYNC_LOCK, SYNC_LOCK),
            ).fetchone() == (False,), 'health starts outside the lane lock'
        if (event == 'call'
                and frame.f_code is sync_monitoring.observe_private_state.__code__
                and frame.f_back.f_code is sync_monitoring.observe_syncs.__code__):
            connection = frame.f_back.f_locals['connection']
            assert inspector.execute(
                "select exists(select from pg_locks where pid=%s "
                "and locktype='advisory' and granted and objsubid=1 "
                "and classid::bigint = ((hashtext(%s)::bigint >> 32) & 4294967295) "
                "and objid::bigint = (hashtext(%s)::bigint & 4294967295))",
                (connection.info.backend_pid, SYNC_LOCK, SYNC_LOCK),
            ).fetchone() == (True,), 'health reads outside the lane lock'
            events.append('observe')
    def send(variable, origin, **kwargs):
        assert worker_frame is not None
        connection = worker_frame.f_locals['connection']
        assert inspector.execute(
            "select exists(select from pg_locks where pid=%s "
            "and locktype='advisory' and granted and objsubid=1 "
            "and classid::bigint = ((hashtext(%s)::bigint >> 32) & 4294967295) "
            "and objid::bigint = (hashtext(%s)::bigint & 4294967295))",
            (connection.info.backend_pid, SYNC_LOCK, SYNC_LOCK),
        ).fetchone() == (False,), 'monitoring send held the lane lock'
        events.append(variable)
        if payload['scenario'] == 'failure':
            raise RuntimeError('synthetic monitoring failure')
    sync_monitoring.send = send
    monotonic = time.monotonic
    time.monotonic = lambda: monotonic() + 60
    sys.setprofile(profile)
    try:
        work(project, payload['state_uri'], payload['jobs_rw'], 'a'*40)
    except Finished:
        assert payload['scenario'] == 'success'
        assert events == ['observe', 'VICTORIAMETRICS_URL', 'GATUS_URL']
    except RuntimeError as error:
        assert payload['scenario'] == 'failure'
        assert str(error) == 'synthetic monitoring failure'
        assert events == ['observe', 'VICTORIAMETRICS_URL']
        assert worker_frame.f_locals['observed'] == 0
    else:
        raise AssertionError('worker returned without completing the probe')
    finally:
        sys.setprofile(None)
    assert dispatcher_locks == 1
""",
        scenario="failure" if send_failure else "success",
        project=project.root,
    )


@pytest.mark.parametrize("scenario", ["available", "held", "middle_busy"])
def test_worker_releases_the_lane_between_syncs_and_skips_busy_syncs(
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
        scenario="worker:" + scenario,
        project=project.root,
    )
