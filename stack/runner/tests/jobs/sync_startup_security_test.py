"""Refuse each missing activation control before a real worker can claim work."""

import json
import subprocess
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
import yaml
from psycopg.conninfo import make_conninfo
from psycopg.sql import SQL, Identifier, Literal
from runner_support import REPOSITORY, local_operator_endpoint, write_project
from sync_destination_security_test import DESCRIPTOR
from testkit.postgres import container_name, docker
from uid_boundary_security_test import WORKER_OPTIONS

from metrics_book.project import load_project
from metrics_book_runner import sync_startup

REQUIRED = (
    "SYNC_STATE_URI",
    "VICTORIAMETRICS_URL",
    "VICTORIAMETRICS_PASSWORD",
    "GATUS_URL",
    "GATUS_TOKEN",
    "SYNC_GRANT_DATABASE_URL",
    "SYNC_RESULT_WRITER_DATABASE_URL",
    "DESTINATION__CONTACTS__TOKEN",
)
# Run as root in the container: one fresh worker process per missing name,
# then the complete environment with no adapter, which must pass the same
# check and stop at the next one. Neither state store may change in between.
EACH_MISSING = r"""
import json, os, subprocess, sys
from metrics_book_runner.identity import worker_command
probe, names = sys.argv[1], json.loads(sys.argv[2])
def stores():
    return [(os.stat(path).st_mtime_ns, os.stat(path).st_ctime_ns)
            for path in ('/data/sync', '/data/marts')]
codes = {}
for name in [*names, None]:
    before = stores()
    environment = dict(os.environ)
    if name:
        environment[name] = ''
    result = subprocess.run(
        worker_command([sys.executable, '-I', '-c', probe,
                        'adapter' if name else 'none']),
        env=environment, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 0, (name, result.stderr)
    assert stores() == before, name
    codes[name or 'complete'] = json.loads(result.stdout)
print(json.dumps(codes))
"""


@pytest.fixture
def startup_roles(database):
    with (
        local_operator_endpoint(database) as port,
        psycopg.connect(database.url("postgres"), port=port, autocommit=True) as admin,
    ):
        admin.execute(
            "alter role sync_grant_consumer login password 'synthetic_startup'"
        )
        admin.execute(
            "alter role sync_result_writer login password 'synthetic_startup'"
        )
        yield admin
        admin.execute("alter role sync_grant_consumer nologin password null")
        admin.execute("alter role sync_result_writer nologin password null")


def launch(
    project_images,
    database,
    network,
    *,
    missing=(),
    changed=None,
    adapter=True,
    command=None,
    planted=False,
    restart=False,
    serving=None,
):
    jobs, _, sha, digest = project_images

    def role_url(role):
        return database.url("jobs_rw").replace(
            "jobs_rw:jobs_rw_test", role + ":synthetic_startup"
        )

    settings = {
        "DATABASE_URL": database.url("jobs_rw"),
        "GIT_SHA": sha,
        "MB_SYNC_ENABLED": "1",
        "SYNC_DEFINITION_DIGEST": digest,
        "SYNC_STATE_URI": "file:///data/sync",
        "MARTS_URI": "file:///data/marts",
        "VICTORIAMETRICS_URL": "http://monitoring.example.com",
        "VICTORIAMETRICS_PASSWORD": "synthetic-only",
        "GATUS_URL": "http://monitoring.example.com",
        "GATUS_TOKEN": "synthetic-only",
        "DESTINATION__CONTACTS__TOKEN": "synthetic-only",
        "SYNC_GRANT_DATABASE_URL": role_url("sync_grant_consumer"),
        "SYNC_RESULT_WRITER_DATABASE_URL": role_url("sync_result_writer"),
    }
    settings.update(changed or {})
    probe = f"""
import json, os, sys
from pathlib import Path
from metrics_book.project import load_project
from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book_runner import sync_startup
from metrics_book_runner.sync_preview import SyncRefusedError
project = load_project(Path('/project'))
sync_startup.ADAPTERS = ({DESCRIPTOR!r},) if sys.argv[1] == 'adapter' else ()
try:
    [result]=sync_startup.delivery_commands(project)
    assert 'sync-worker' in result
    import struct
    acl = os.getxattr('/data/marts', 'system.posix_acl_access')
    assert (2,5,1003) in list(struct.iter_unpack('<HHI', acl[4:]))
    print(json.dumps({{'code':'ready'}}))
except SyncRefusedError as error:
    print(json.dumps({{'code':error.code}}))
"""
    if restart:
        probe = r"""
import os, struct, subprocess
from pathlib import Path
from metrics_book_runner.warehouses.duckdb import _input_acl
p = Path('/data/marts/crashed')
p.mkdir(mode=0o775)
fd = os.open(p, os.O_RDONLY)
_input_acl(fd,5)
os.close(fd)
left = Path('/data/marts/.publish-left')
left.mkdir(mode=0o700)
# A generation staged as publish stages one: a sealed mart folder and catalog copy.
(left/'fct_orders').mkdir(mode=0o2750)
(left/'fct_orders'/'0.parquet').write_bytes(b'partial')
(left/'.lake.ducklake').write_bytes(b'partial')
child = dict(os.environ)
child['DATABASE_URL'] = 'postgresql://unused@127.0.0.1:1/unused?connect_timeout=1'
result = subprocess.run(['mbr','worker'], env=child,capture_output=True)
assert result.returncode != 0
entries = struct.iter_unpack('<HHI',os.getxattr(p,'system.posix_acl_access')[4:])
assert (2,0,1003) in entries
assert not left.exists()
print('restart-closed')
"""
    if serving:
        probe = r"""
import fcntl, json, os, subprocess, sys
from metrics_book.project import load_project
from metrics_book_runner.warehouses import load_warehouse
store = load_warehouse(load_project().stack.warehouse)
store.check_serving()
if SERVING == 'conflict':
    store._activate('.unpublished')
    (store.anfra_config/'switch.json').write_text(json.dumps(
        {'from':None,'to':'11111111-1111-1111-1111-111111111111'}))
else:
    lock = (store.anfra_config/'.serve.lock').open('a+b')
    os.fchmod(lock.fileno(),0o600)
    fcntl.flock(lock,fcntl.LOCK_EX)
result = subprocess.run(['mbr','worker'], capture_output=True)
assert result.returncode == 1
sys.stdout.buffer.write(result.stderr)
""".replace("SERVING", repr(serving))
    bootstrap = (
        "import os,sys; from metrics_book_runner.identity import worker_command; "
        "os.execv('/usr/bin/setpriv',worker_command([sys.executable,'-I','-c',"
        + repr(probe)
        + ","
        + repr("adapter" if adapter else "none")
        + "]))"
    )
    if planted:
        bootstrap = (
            "import os,sys,subprocess; "
            "from metrics_book_runner.identity import worker_command; "
            # The marts root has no group write (2750), so the owner makes the
            # folder and root, with CHOWN and group 1000 to traverse, hands it
            # to a foreign uid, as a restored or hand-copied inode would be.
            "subprocess.run(['/usr/bin/setpriv','--reuid=1001','--regid=1000',"
            "'--clear-groups','--bounding-set=-all','--',sys.executable,'-c',"
            + repr(
                "from pathlib import Path; "
                "Path('/data/marts/foreign').mkdir(mode=0o775)"
            )
            + "],check=True); os.setgroups([1000]); "
            "os.chown('/data/marts/foreign',1004,1000); "
            "os.execv('/usr/bin/setpriv',worker_command("
            "[sys.executable,'-I','-c',"
            + repr(
                "from metrics_book.project.sync_adapters import AdapterDescriptor; "
                "from metrics_book_runner import sync_startup; "
                f"sync_startup.ADAPTERS=({DESCRIPTOR!r},); "
                "from metrics_book_runner.cli import app; "
                "app(args=['worker','--with-scheduler'])"
            )
            + "]))"
        )
    if missing:
        bootstrap_argv = ["-I", "-c", EACH_MISSING, probe, json.dumps(missing)]
    else:
        bootstrap_argv = ["-I", "-c", bootstrap]
    name = container_name() + "-startup-" + uuid4().hex[:8]
    try:
        return subprocess.run(
            [
                "docker",
                "run",
                "--name=" + name,
                *WORKER_OPTIONS,
                "--tmpfs=/data/sync:uid=1003,gid=1003,mode=0700",
                f"--network={network}",
                *[
                    f"--env={key}="
                    + (
                        database.in_container(value)
                        if key.endswith("DATABASE_URL")
                        else value
                    )
                    for key, value in settings.items()
                ],
                *([] if command else ["--entrypoint=python"]),
                jobs,
                *(command or bootstrap_argv),
            ],
            capture_output=True,
            text=True,
            timeout=20 * (len(missing) + 1),
            check=False,
        )
    finally:
        subprocess.run(
            ["docker", "rm", "--force", name], capture_output=True, check=False
        )


def test_each_missing_startup_environment_refuses(
    project_images, database, testkit_postgres_network
):
    result = launch(
        project_images,
        database,
        testkit_postgres_network,
        missing=REQUIRED,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        **{name: {"code": "sync.unavailable"} for name in REQUIRED},
        "complete": {"code": "sync.non_idempotent"},
    }


@pytest.mark.parametrize(
    "changed,adapter,code",
    [
        ({"MB_SYNC_ENABLED": "0"}, True, "sync.state_insecure"),
        ({"SYNC_DEFINITION_DIGEST": "0" * 64}, True, "sync.definition_changed"),
        ({}, False, "sync.non_idempotent"),
    ],
)
def test_each_activation_control_refuses(
    project_images, database, testkit_postgres_network, changed, adapter, code
):
    result = launch(
        project_images,
        database,
        testkit_postgres_network,
        changed=changed,
        adapter=adapter,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"code": code}


@pytest.mark.parametrize(
    "variable",
    [
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
    ],
)
def test_each_role_identity_probe_refuses(
    project_images, database, testkit_postgres_network, startup_roles, variable
):
    result = launch(
        project_images,
        database,
        testkit_postgres_network,
        changed={variable: database.url("jobs_rw")},
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"code": "sync.unavailable"}


@pytest.mark.parametrize(
    "grant,revoke",
    [
        (
            "alter role sync_grant_consumer superuser",
            "alter role sync_grant_consumer nosuperuser",
        ),
        (
            "alter role sync_grant_consumer createdb",
            "alter role sync_grant_consumer nocreatedb",
        ),
        (
            "alter role sync_grant_consumer createrole",
            "alter role sync_grant_consumer nocreaterole",
        ),
        (
            "alter role sync_grant_consumer replication",
            "alter role sync_grant_consumer noreplication",
        ),
        (
            "alter role sync_grant_consumer bypassrls",
            "alter role sync_grant_consumer nobypassrls",
        ),
        (
            "grant jobs_rw to sync_grant_consumer",
            "revoke jobs_rw from sync_grant_consumer",
        ),
    ],
)
def test_each_role_privilege_probe_refuses(
    project_images, database, testkit_postgres_network, startup_roles, grant, revoke
):
    startup_roles.execute(grant)
    try:
        result = launch(project_images, database, testkit_postgres_network)
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout) == {"code": "sync.unavailable"}
    finally:
        startup_roles.execute(revoke)


def test_declared_sync_refuses_before_scheduler_claim(
    project_images, database, testkit_postgres_network
):
    request_id = uuid4()
    with psycopg.connect(database.url("jobs_rw")) as connection:
        connection.execute(
            "insert into job_request(id,job,trigger,requested_by,args) "
            "values(%s,'sync','schedule','scheduler',%s)",
            (
                request_id,
                psycopg.types.json.Jsonb(
                    {
                        "sync_name": "contacts",
                        "source_run_id": str(uuid4()),
                        "definition_digest": project_images[3],
                    }
                ),
            ),
        )
    result = launch(
        project_images,
        database,
        testkit_postgres_network,
        changed={"MB_SYNC_ENABLED": "0"},
        command=["mbr", "worker", "--with-scheduler"],
    )
    assert result.returncode == 1
    assert "sync_startup_refused" in result.stderr
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select id,taken_at,run_id from job_request"
        ).fetchall() == [(request_id, None, None)]
        assert connection.execute("select count(*) from run").fetchone() == (0,)


def test_declared_sync_prepares_private_state_and_published_inputs(
    project_images, database, testkit_postgres_network, startup_roles
):
    result = launch(project_images, database, testkit_postgres_network)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"code": "ready"}


def test_startup_names_unrepairable_folder_owner(
    project_images, database, testkit_postgres_network, startup_roles
):
    result = launch(project_images, database, testkit_postgres_network, planted=True)
    assert result.returncode == 1
    assert json.loads(result.stderr.strip().splitlines()[-1]) == {
        "stage": "sync_startup_refused",
        "code": "export_permissions",
        "field": "/data/marts/foreign",
        "value": 1004,
        "rule": "Every inode under the marts root needs a named uid 1003 ACL entry "
        "that its owner sets, and the worker sets it only on inodes it owns.",
        "suggestion": "As uid 1004, set a named uid 1003 ACL with no access "
        "on this inode on a POSIX ACL filesystem, then retry.",
    }
    assert "synthetic_startup" not in result.stderr


def test_build_worker_restart_closes_abandoned_grant(
    project_images, database, testkit_postgres_network
):
    result = launch(project_images, database, testkit_postgres_network, restart=True)
    assert result.returncode == 0, result.stderr
    assert "restart-closed" in result.stdout


@pytest.mark.parametrize(
    "serving,code,suggestion",
    [
        ("conflict", "serving_switch_conflict", "restore the file"),
        ("timeout", "serving_lock_timeout", "current writer finishes"),
    ],
)
def test_startup_preserves_serving_refusal(
    project_images, database, testkit_postgres_network, serving, code, suggestion
):
    result = launch(project_images, database, testkit_postgres_network, serving=serving)
    assert result.returncode == 0, result.stderr
    assert code in result.stdout
    assert suggestion in result.stdout


@pytest.mark.parametrize(
    "setting",
    [
        "statement_timeout",
        "lock_timeout",
        "idle_in_transaction_session_timeout",
        "transaction_timeout",
        "idle_session_timeout",
    ],
)
def test_database_timeouts_cannot_stop_the_sync_startup_probe(
    database, startup_roles, monkeypatch, tmp_path, setting
):
    loaded = load_project(write_project(tmp_path / "project"))
    project = replace(
        loaded,
        syncs=[
            SimpleNamespace(
                name="orders",
                destination=SimpleNamespace(adapter="probe", secret_names=()),
            )
        ],
    )
    logins = {
        name: make_conninfo(
            database.url("jobs_rw"), user=role, password="synthetic_startup"
        )
        for name, role in {
            "SYNC_GRANT_DATABASE_URL": "sync_grant_consumer",
            "SYNC_RESULT_WRITER_DATABASE_URL": "sync_result_writer",
        }.items()
    }
    for name, value in {
        "MB_SYNC_ENABLED": "1",
        "SYNC_DEFINITION_DIGEST": "digest",
        "SYNC_STATE_URI": f"file://{tmp_path}",
        "VICTORIAMETRICS_URL": "http://monitoring.example.com",
        "VICTORIAMETRICS_PASSWORD": "synthetic-only",
        "GATUS_URL": "http://monitoring.example.com",
        "GATUS_TOKEN": "synthetic-only",
        **logins,
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(sync_startup, "is_worker", lambda: True)
    monkeypatch.setattr(sync_startup, "definition_digest", lambda _root: "digest")
    monkeypatch.setattr(sync_startup, "ADAPTERS", (SimpleNamespace(name="probe"),))
    monkeypatch.setattr(sync_startup, "observe_private_state", lambda *_: None)
    # The marts folder's rights have their own tests; this one is the database's.
    monkeypatch.setattr(
        "metrics_book_runner.warehouses.prepare_sync_inputs", lambda _: None
    )
    seen = []
    connect = psycopg.connect

    def recording_connect(url, **options):
        connection = connect(url, **options)
        seen.append(
            (
                url,
                # The session default proves whether the database's value arrived.
                connection.execute(
                    "select reset_val from pg_settings where name = %s", (setting,)
                ).fetchone(),
            )
        )
        return connection

    # Its owner sets the default, as the api's own migration login could.
    with connect(database.url("migrator"), autocommit=True) as owner:
        name = Identifier(setting)
        owner.execute(SQL("alter database metrics_book set {} = 1").format(name))
        try:
            with monkeypatch.context() as patched:
                patched.setattr(psycopg, "connect", recording_connect)
                commands = sync_startup.delivery_commands(project)
        finally:
            owner.execute(SQL("alter database metrics_book reset {}").format(name))
    assert [each[1] for each in commands] == ["sync-worker"]
    # The probe bounds its statements; every other limit is off.
    expected = ("1500",) if setting == "statement_timeout" else ("0",)
    assert seen == [(url, expected) for url in logins.values()]


@pytest.mark.parametrize(
    "setting,value",
    [
        ("transaction_timeout", "1ms"),
        ("statement_timeout", "1ms"),
        ("lock_timeout", "1ms"),
        ("idle_in_transaction_session_timeout", "1ms"),
        ("idle_session_timeout", "1ms"),
        ("default_transaction_read_only", "on"),
    ],
)
def test_database_defaults_cannot_fail_the_healthcheck_replay(database, setting, value):
    compose = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())
    probe = compose["services"]["postgres"]["healthcheck"]["test"]
    assert probe[0] == "CMD-SHELL"
    name = Identifier(setting)

    def operator(sql: str) -> str:
        # Read-write by itself, so only the replay meets the hostile default.
        return docker(
            "exec",
            "--env=PGOPTIONS=-c statement_timeout=0 -c lock_timeout=0 "
            "-c idle_in_transaction_session_timeout=0 -c transaction_timeout=0 "
            "-c idle_session_timeout=0 -c default_transaction_read_only=off",
            database.container,
            "psql",
            "--username=postgres",
            "--dbname=metrics_book",
            "--no-psqlrc",
            "--quiet",
            "--tuples-only",
            "--no-align",
            "--set=ON_ERROR_STOP=1",
            f"--command={sql}",
        ).strip()

    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            SQL("alter database metrics_book set {} = {}").format(name, Literal(value))
        )
        try:
            # Each idle gap of psql's is a chance for the 1ms limit to fire.
            for _ in range(3):
                # An old volume's login gives the replay something to write: with
                # nothing to do, it would pass under a read-only default too.
                operator(
                    "alter role warehouse_export_reader "
                    "login password 'old_volume_test'"
                )
                docker("exec", database.container, "sh", "-c", probe[1])
                assert (
                    operator(
                        "select rolcanlogin or rolpassword is not null from pg_authid "
                        "where rolname = 'warehouse_export_reader'"
                    )
                    == "f"
                )
        finally:
            operator("alter role warehouse_export_reader nologin password null")
            owner.execute(SQL("alter database metrics_book reset {}").format(name))
