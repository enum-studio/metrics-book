"""Join the existing API, worker and destination fixtures at their real boundaries."""

import json
import subprocess
from dataclasses import replace
from uuid import uuid4

import psycopg
import pytest
import yaml
from runner_support import REPOSITORY, sync_definition_document, write_project
from sync_destination_security_test import (
    DESCRIPTOR,
    Harness,
    container_upserts,
    harness,
    sync_service,
    upserts,
)
from testkit.postgres import container_name, docker
from uid_boundary_security_test import WORKER_OPTIONS, uid_image
from warehouses.warehouses_support import warehouse_url

from metrics_book.definition_digest import definition_digest

__all__ = ["container_upserts", "harness", "sync_service", "uid_image", "upserts"]


def prepare_joined(value: Harness, engine: str) -> str:
    root = write_project(value.root.parent / "project")
    stack = yaml.safe_load((root / "stack.yml").read_text())
    stack["warehouse"] = {"type": engine, "settings": {}}
    (root / "stack.yml").write_text(yaml.safe_dump(stack))
    definition = sync_definition_document(replace(value.definition, owner="@owner"))
    (root / "syncs.yml").write_text(
        yaml.safe_dump({"version": 1, "syncs": [definition]}, sort_keys=False)
    )
    (root / "secrets.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": "DESTINATION__FIXTURE__TOKEN",
                    "used_by": ["jobs"],
                    "description": "Synthetic receiver only",
                    "required": True,
                    "rotate_days": 90,
                }
            ]
        )
    )
    return definition_digest(root)


def api_request(value: Harness, roles: list[str]) -> dict:
    process = value.service_process
    assert process.stdin is not None and process.stdout is not None
    process.stdin.write(
        json.dumps(
            {"request_id": str(uuid4()), "roles": roles, "source": value.source.run_id}
        )
        + "\n"
    )
    process.stdin.flush()
    return json.loads(process.stdout.readline())


def private_files(name: str, pattern: str) -> list[str]:
    # Host inspection uses the same cleared-environment identity switch, so the
    # test never creates a bare uid-1003 process with container credentials.
    probe = (
        "from pathlib import Path; import json; "
        "print(json.dumps([str(p) for p in Path('/data/sync').rglob("
        + repr(pattern)
        + ") if p.is_file()]))"
    )
    worker = (
        "import subprocess,sys; from metrics_book_runner.identity import lane_command; "
        "subprocess.run(lane_command(1003,[sys.executable,'-I','-c',"
        + repr(probe)
        + "]),env={},check=True)"
    )
    launch = (
        "import os,sys; from metrics_book_runner.identity import worker_command; "
        "os.execve('/usr/bin/setpriv',worker_command([sys.executable,'-I','-c',"
        + repr(worker)
        + "]),{})"
    )
    return json.loads(docker("exec", name, "python", "-I", "-c", launch))


@pytest.mark.parametrize(
    "harness",
    [("duckdb", 90, "joined"), ("postgres", 90, "joined")],
    indirect=True,
    ids=["duckdb", "postgres"],
)
def test_authorized_request_runs_isolated_worker_to_https(
    harness, uid_image, container_upserts, testkit_postgres_network
) -> None:
    value = harness
    root = value.root.parent
    receiver, certificate = container_upserts
    (root / "evidence").mkdir(mode=0o700)
    (root / "evidence" / (value.source.run_id + ".json")).write_bytes(
        value.source.evidence
    )
    (root / "evidence" / (value.source.run_id + ".json")).chmod(0o600)
    sender = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/sync_sender.py"
    ).read_text()
    sender += f"""
# The existing receiver fixture's private connection seam, inside the real child.
async def _resolve(host):
    assert host == 'public.test'
    return ['8.8.8.8']
async def _connect(address, host):
    import os
    assert os.getuid() == 1003 and os.getgid() == 1003 and os.getgroups() == []
    assert address == '8.8.8.8' and host == 'public.test'
    return await asyncio.open_connection('host.docker.internal', {receiver.server_port},
        ssl=ssl.create_default_context(cafile='/test-ca.pem'), server_hostname=host)
"""
    (root / "sync_sender.py").write_text(sender)
    (root / "test-ca.pem").write_bytes(certificate.read_bytes())
    (root / "adapter.txt").write_text("\nADAPTERS = (" + repr(DESCRIPTOR) + ",)\n")
    worker = """
import os
from pathlib import Path
import psycopg
from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.lock import take_sync_lock
from metrics_book_runner.sync_worker import run_request
assert os.geteuid() == 1001
from metrics_book_runner.warehouses import prepare_sync_inputs
project = load_project(Path('/project'))
prepare_sync_inputs(project.stack.warehouse)
FIXTURE_PUBLISH
with psycopg.connect(os.environ['DATABASE_URL'], autocommit=True) as connection:
    assert take_sync_lock(connection)
    request = records.take_request(connection, os.environ['GIT_SHA'], sync_only=True)
    if request is not None:
        records.begin_run(connection, request.run_id, sync_only=True)
        run_request(connection, load_project(Path('/project')), request,
                    os.environ['GIT_SHA'], 'file:///data/sync')
    print('claimed' if request is not None else 'empty')
"""
    publish = ""
    if value.warehouse.type == "duckdb":
        publish = (
            "from metrics_book_runner.warehouses import load_warehouse; import json; "
            "load_warehouse(project.stack.warehouse).publish("
            + repr(value.source.run_id)
            + ", export_models=tuple(sync.model for sync in project.syncs)"
            + ", manifest=json.loads(Path('/data/artifacts/"
            + value.source.run_id
            + ".json').read_text())['manifest'])"
        )
    (root / "worker.py").write_text(worker.replace("FIXTURE_PUBLISH", publish))
    dockerfile = f"""FROM {uid_image}
USER 0:0
COPY --chown=0:0 --chmod=u=rwX,go=rX project/ /project/
COPY --chown=1001:1000 --chmod=u=rwX,go= evidence/ /data/artifacts/
COPY --chmod=0444 test-ca.pem /test-ca.pem
COPY --chmod=0444 worker.py /worker.py
COPY sync_sender.py adapter.txt /tmp/
RUN python -I -c "from pathlib import Path; import shutil; \\
import metrics_book_runner.sync_sender as s; \\
import metrics_book.project.sync_adapters as a; \\
shutil.copyfile('/tmp/sync_sender.py',s.__file__); p=Path(a.__file__); \\
p.write_text(p.read_text()+Path('/tmp/adapter.txt').read_text())"
RUN chown 1001:1000 /data/artifacts && chmod 0700 /data/artifacts
RUN mkdir -p /data/sync && chown 1003:1003 /data/sync && chmod 0700 /data/sync
"""
    marts = root / "marts"
    if marts.exists():
        dockerfile += (
            "COPY --chown=1000:1000 marts/ /data/marts/\n"
            # dbt_environment makes each run folder as the supervisor.
            "RUN find /data/marts -mindepth 1 -type d -exec chown 1001:1000 {} + "
            "&& find /data/marts -type d -exec chmod 2770 {} + "
            "&& find /data/marts -type f -exec chmod 0640 {} + "
            # A published run's files belong to the supervisor, as after the first
            # publish; a republish refuses any other owner. Unpublished stay 1000.
            "&& for run in /data/marts/*/; do "
            'if [ -e "$run.publication.json" ]; then '
            'find "$run" -type f -exec chown 1001:1000 {} + '
            '&& chmod 0644 "$run.publication.json" "$run.marts.json"; fi; done\n'
        )
    (root / "Dockerfile").write_text(dockerfile)
    tag = container_name() + ":joined-" + uuid4().hex[:8]
    name = container_name() + "-joined"
    environment = {
        "DATABASE_URL": value.database.in_container(value.database.url("jobs_rw")),
        "SYNC_GRANT_DATABASE_URL": value.database.in_container(
            value.database.url("jobs_rw").replace(
                "jobs_rw:jobs_rw_test", "sync_grant_consumer:synthetic_consumer"
            )
        ),
        "SYNC_RESULT_WRITER_DATABASE_URL": value.database.in_container(
            value.database.url("jobs_rw").replace(
                "jobs_rw:jobs_rw_test", "sync_result_writer:synthetic_writer"
            )
        ),
        "WAREHOUSE_EXPORT_READER_DATABASE_URL": value.database.in_container(
            warehouse_url(value.database).replace(
                "warehouse:warehouse_test", "warehouse_export_reader:synthetic_export"
            )
        ),
        "DESTINATION__FIXTURE__TOKEN": "synthetic-only",
        "GIT_SHA": value.source.git_sha,
        "MARTS_URI": "file:///data/marts",
        "BUILD_ARTIFACTS_URI": "file:///data/artifacts",
        "MB_SECRETS_PROVIDER": "env",
    }
    options = [f"--env={key}={item}" for key, item in environment.items()]
    try:
        docker("build", "--tag=" + tag, str(root))
        docker(
            "run",
            "--detach",
            "--name=" + name,
            *WORKER_OPTIONS,
            f"--network={testkit_postgres_network}",
            "--add-host=host.docker.internal:host-gateway",
            *options,
            "--entrypoint=/bin/sleep",
            tag,
            "180",
        )
        launch = [
            "exec",
            "--user=0:0",
            name,
            "/app/.venv/bin/python3",
            "-I",
            "-m",
            "metrics_book_runner.identity",
            "/usr/local/bin/with_secrets.sh",
            "jobs",
            "--",
            "/app/.venv/bin/python3",
            "-I",
            "/worker.py",
        ]
        # Denial happens before a queue claim, a payload file or an HTTPS send.
        denied = api_request(value, [])
        assert denied["status"] == 403
        assert docker(*launch) == "empty"
        assert not receiver.requests
        assert private_files(name, "*") == []
        allowed = api_request(value, ["admin"])
        assert allowed["status"] == "queued"
        launched = subprocess.run(
            ["docker", *launch], capture_output=True, text=True, check=True
        )
        assert launched.stdout.strip() == "claimed"
        with psycopg.connect(value.database.url("migrator")) as connection:
            row = connection.execute(
                "select r.status,s.detail from job_request j "
                "join run r on r.id=j.run_id "
                "join run_step s on s.run_id=r.id where j.id=%s and s.kind='sync_send'",
                (allowed["request_id"],),
            ).fetchone()
            events = connection.execute(
                "select action,decision,status,reason from audit_event order by id"
            ).fetchall()
            assert row is not None and row[0] == "passed", (
                json.dumps(row),
                events,
                launched.stderr,
            )
            events = connection.execute(
                "select action,decision,status from audit_event order by id"
            ).fetchall()
            assert ("queue", "deny", "forbidden") in events
            assert ("queue", "allow", "decided") in events
            assert ("queue", "allow", "ok") in events
            assert any(
                action == "send" and decision == "allow"
                for action, decision, _ in events
            )
            assert any(
                action == "sync_result" and status == "ok"
                for action, _, status in events
            )
        rows = [json.loads(body) for body in receiver.requests]
        assert len(rows) == 4
        assert all(set(row) == {"external_id", "value"} for row in rows)
        assert {row["external_id"] for row in rows} == {"o1", "o2", "o3", "o4"}
        assert all(row["value"] == "1.2345" for row in rows)
        assert private_files(name, "*.jsonl*") == []
    finally:
        subprocess.run(
            ["docker", "rm", "--force", name], capture_output=True, check=False
        )
        subprocess.run(["docker", "image", "rm", tag], capture_output=True, check=False)
