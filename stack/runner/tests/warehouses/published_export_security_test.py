"""Pinned published input, real credentials and retention races at B5."""

import errno
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, date, datetime
from datetime import time as clock_time
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import uuid4

import duckdb
import psycopg
import pytest
import yaml
from jobs.jobs_support import Runs
from psycopg.pq import TransactionStatus
from runner_support import REPOSITORY, local_operator_endpoint, write_project
from testkit.host import ADD_HOST
from testkit.postgres import Database, docker
from uid_boundary_security_test import uid_image
from warehouses.lake_container_support import LAKE_BUILD
from warehouses.lake_support import built_lake, generation_files, lake_rows

__all__ = ["uid_image"]

from metrics_book.project import WarehouseConfig, load_project
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner import identity, records
from metrics_book_runner.artifacts import MAX_BYTES, directory
from metrics_book_runner.context import JobContext
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.sync_destination import _stage_refusal
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    child_environment,
    lake,
    publish_copy,
)
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse, read_publication
from metrics_book_runner.warehouses.export import (
    CAPTURED_MARTS_RULE,
    PublishedInput,
    ReadLease,
    file_fingerprint,
)

SHA = "a" * 40
EVIDENCE_ROWS = (
    "select 'o1' as order_id, 1.2345::decimal(18,4) as amount, "
    "date '2026-11-10' as day, timestamptz '2026-11-10 12:13:14+00' as at, "
    "time '12:13:14.123456' as local_time"
)
DIGEST = "b" * 64
MODEL = "model.project.fct_orders"
COLUMNS = ("order_id", "amount", "day", "at", "local_time")
FIELDS = tuple("orders." + column for column in COLUMNS)
type PublishedFixture = tuple[DuckdbWarehouse, PublishedInput]


@pytest.fixture(scope="module")
def foreign_owner_container(uid_image: str) -> Iterator[str]:
    from testkit.postgres import container_name
    from uid_boundary_security_test import WORKER_OPTIONS

    name = container_name() + "_foreign"
    try:
        docker(
            "run",
            "--detach",
            "--name=" + name,
            *WORKER_OPTIONS,
            "--init",
            "--pids-limit=256",
            "--entrypoint=/app/.venv/bin/python",
            uid_image,
            "-c",
            "import time; time.sleep(86400)",
        )
        yield name
    finally:
        docker("rm", "--force", name)


@pytest.mark.parametrize(
    "foreign",
    [
        "masked",
        "folder",
        "mart_folder",
        "file",
        "legacy",
        "defaults",
        "entry",
        "root",
        "unsupported",
        "disabled",
        "revoke",
        "swapped",
    ],
)
def test_foreign_owner_refuses_export_acl(
    foreign_owner_container: str, foreign: str
) -> None:
    script = r"""
import os, subprocess, sys
from pathlib import Path
from metrics_book_runner.identity import worker_command
prefix = ['/usr/bin/setpriv','--inh-caps=-all',
          '--ambient-caps=-all','--bounding-set=-all']
def as_uid(uid, code):
    subprocess.run(prefix+['--groups=2000' if uid == 1004 else '--clear-groups',
                   '--reuid='+str(uid),
                   '--regid='+str(1003 if uid == 1003 else 1000),'--',
                   sys.executable,'-c',code],check=True)
as_uid(1001, "from pathlib import Path; p=Path('/tmp/foreign'); "
            "p.mkdir(mode=0o2770); p.chmod(0o2770)")
install = ("import os; os.umask(0o002); "
           "from metrics_book_runner.warehouses import prepare_sync_inputs; "
           "from metrics_book.project import WarehouseConfig; "
           "prepare_sync_inputs(WarehouseConfig(type='duckdb',settings={}))")
os.environ['MARTS_URI'] = 'file:///tmp/foreign'
os.environ['ANFRA_CONFIG_URI'] = 'file:///tmp/foreign-config'
if FOREIGN != 'legacy':
    subprocess.run(worker_command([sys.executable,'-c',install]),check=True)
# The marts root gives its group no write, so no other uid creates in a
# generation: the worker lays it out the way publish seals it, and a foreign
# owner is given its inodes with CAP_CHOWN alone.
def give(uid, gid, *paths):
    subprocess.run(['/usr/bin/setpriv','--no-new-privs','--inh-caps=-all,+chown','--',
                    '/usr/bin/setpriv','--reuid=1001','--regid=1000','--clear-groups',
                    '--bounding-set=-all','--ambient-caps=-all,+chown','--',
                    sys.executable,'-c',
                    'import os,sys; [os.chown(p,int(sys.argv[1]),int(sys.argv[2])) '
                    'for p in sys.argv[3:]]',str(uid),str(gid),*paths],check=True)
generation = '/tmp/foreign/generation'
files = [generation+'/'+n for n in ('.marts.json','.publication.json','mart/0.parquet')]
as_uid(1001,
       "from pathlib import Path; p=Path('/tmp/foreign/generation'); "
       "p.mkdir(mode=0o775); p.chmod(0o775); m=p/'mart'; "
       "m.mkdir(mode=0o2750); m.chmod(0o2750); "
       "[(p/n).touch(mode=0o664) "
       "for n in ('.marts.json','.publication.json','mart/0.parquet')]")
if FOREIGN in ('folder','legacy'):
    give(1004, 1000, generation)
if FOREIGN == 'mart_folder':
    give(1004, 1000, generation+'/mart')
if FOREIGN in ('file','masked'):
    give(1004, 1000, *files)
if FOREIGN == 'masked':
    as_uid(1004, '''
import os
from metrics_book_runner.warehouses.duckdb import _input_acl
for path in FILES:
    os.chown(path,-1,2000)
    fd = os.open(path,os.O_RDONLY)
    _input_acl(fd,4)
    os.fchmod(fd,0o604)
    os.close(fd)
'''.replace('FILES', repr(files)))
action = install if FOREIGN == 'legacy' else (
    "from metrics_book_runner.warehouses.duckdb import "
    "grant_published_input_access, inode; from pathlib import Path; "
    "g=Path('/tmp/foreign/generation'); "
    "seen={str(p.relative_to(g)):inode(p.stat()) for p in g.rglob('*') "
    "if p.is_file()}; assert set(seen) == "
    "{'.marts.json','.publication.json','mart/0.parquet'}, seen; "
    + ("seen['mart/0.parquet']=(0,0); " if FOREIGN == 'swapped' else "")
    + "grant_published_input_access(Path('/tmp/foreign'),'generation',('mart',),"
    "installed=seen)")
if FOREIGN == 'unsupported':
    os.environ['MB_SYNC_ENABLED'] = '1'
    action = ("from metrics_book_runner.warehouses.duckdb import "
              "grant_published_input_access as grant; from pathlib import Path; "
              "grant(Path('/proc'),'self',(),installed={})")
if FOREIGN == 'revoke':
    action = ("import os; from pathlib import Path; "
              "from metrics_book_runner.warehouses.duckdb import "
              "revoke_published_input_access as revoke; "
              "revoke(Path('/proc'),str(os.getpid()))")
if FOREIGN in ('defaults','entry','root','disabled'):
    attribute = ('system.posix_acl_access' if FOREIGN in ('root','disabled')
                 else 'system.posix_acl_default')
    as_uid(1001, "import os,struct; p='/tmp/foreign'; a="+repr(attribute)+"; "
           +("os.removexattr(p,a)" if FOREIGN != 'entry' else
             "raw=os.getxattr(p,a); entries=struct.iter_unpack('<HHI',raw[4:]); "
             "os.setxattr(p,a,raw[:4]+b''.join(struct.pack('<HHI',*e) "
             "for e in entries if (e[0],e[2])!=(2,1003)))"))
    os.environ['MB_SYNC_ENABLED'] = '0' if FOREIGN == 'disabled' else '1'
code = '''
from metrics_book_runner.warehouses import WarehouseError
try:
    exec(ACTION)
except WarehouseError as error:
    expected = 'export_permissions'
    if FOREIGN == 'unsupported':
        expected += '; export_revoke_failed (WarehouseError)'
    assert str(error) == expected
    if FOREIGN == 'unsupported':
        from pathlib import Path
        from metrics_book_runner.warehouses.duckdb import revoke_after_failure
        original = OSError(28, 'switch full')
        try:
            revoke_after_failure(Path('/proc'), 'self', original)
        except WarehouseError as cleanup:
            assert str(cleanup) == f'{original}; export_revoke_failed (WarehouseError)'
            assert cleanup.__cause__ is original
        else:
            raise AssertionError('original OSError hid revoke failure')
    if FOREIGN in ('defaults','entry','root'):
        assert error.field == '/tmp/foreign'
        assert 'supervisor-owned root' in error.suggestion
else:
    raise AssertionError('foreign inode accepted')
'''
if FOREIGN in ('disabled','revoke'):
    code = 'exec(ACTION)'
subprocess.run(worker_command([sys.executable,'-c',code.replace('ACTION',repr(action))]),check=True)
if FOREIGN == 'legacy':
    import struct
    defaults = os.getxattr('/tmp/foreign','system.posix_acl_default')
    assert (2,0,1003) in struct.iter_unpack('<HHI',defaults[4:])
if FOREIGN in ('file','masked','mart_folder'):
    as_uid(1003, '''
import os
try:
    os.listdir('/tmp/foreign/generation')
except PermissionError:
    pass
else:
    raise AssertionError('refused generation remains readable')
''')
"""
    docker(
        "exec",
        foreign_owner_container,
        "/app/.venv/bin/python",
        "-c",
        script.replace("FOREIGN", repr(foreign)).replace(
            "/tmp/foreign", "/tmp/foreign-" + foreign
        ),
    )


def evidence(run: str, *, value: str = "1.2345") -> bytes:
    node = {
        "unique_id": MODEL,
        "resource_type": "model",
        "package_name": "project",
        "alias": "fct_orders",
        "schema": "marts",
        "fqn": ["project", "marts", "fct_orders"],
        "config": {"materialized": "table", "contract": {"enforced": True}},
        "columns": {
            column: {"name": column, "data_type": kind}
            for column, kind in zip(
                COLUMNS,
                ("text", "decimal(18,4)", "date", "timestamp with time zone", "time"),
                strict=True,
            )
        },
    }
    nodes = {MODEL: node}
    for kind in ("unique", "not_null"):
        nodes[kind] = {
            "unique_id": kind,
            "resource_type": "test",
            "depends_on": {"nodes": [MODEL]},
            "test_metadata": {"name": kind, "kwargs": {"column_name": "order_id"}},
            "config": {"severity": "ERROR"},
        }
    return json.dumps(
        {
            "run_id": run,
            "git_sha": SHA,
            "status": "passed",
            "build_step_id": 1,
            "manifest": {
                "metadata": {"project_name": "project", "invocation_id": value},
                "nodes": nodes,
            },
            "run_results": {
                "metadata": {"invocation_id": value},
                "results": [
                    {"unique_id": identifier, "status": status}
                    for identifier, status in (
                        (MODEL, "success"),
                        ("unique", "pass"),
                        ("not_null", "pass"),
                    )
                ],
            },
        }
    ).encode()


@pytest.fixture
def published(
    tmp_path: Path,
    database: Database,
    consumer: records.Connection,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[tuple[DuckdbWarehouse, PublishedInput]]:
    run = str(uuid4())
    bundle = evidence(run)
    source = PublishedInput(run, SHA, MODEL, COLUMNS, ("order_id",), bundle)
    manifest = json.loads(bundle)["manifest"]
    # Prune keeps a run for the reader grace after it stops being served.
    # Inside the grace no run is removed, leased or not, so these tests
    # would prove nothing about leases: every run here is past it.
    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    root = tmp_path / "marts"
    root.mkdir()
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build" / "build.duckdb", marts=root
    )
    built_lake(warehouse, {"fct_orders": EVIDENCE_ROWS})
    warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    with (
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs,
        psycopg.connect(database.url("jobs_rw"), autocommit=True) as build,
    ):
        assert take_build_lock(build, 0)
        build_run = records.start_run(build, job="chain", trigger="manual", git_sha=SHA)
        records.start_run(jobs, job="sync", trigger="manual", git_sha=SHA)
        jobs.execute(
            "insert into run(id,job,trigger,git_sha,status) values "
            "(%s,'chain','manual',%s,'passed')",
            (run, SHA),
        )
        jobs.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status) "
            "values(%s,'publish','publish',now(),0,'passed')",
            (run,),
        )
        warehouse.bind_run(build, build_run)
        proof = lease(database, consumer, source, operation="preview")
        with warehouse.read_published(source, proof) as reader:
            batches = list(reader.batches())
            assert batches[0].rows[0][1] == Decimal("1.2345")
            assert reader.handoff("proven") == "proven"
        yield warehouse, source


@pytest.fixture(scope="session")
def consumer_session(
    server: Database,
) -> Iterator[psycopg.Connection[tuple[object, ...]]]:
    # Each relayed connection costs a docker exec, so a worker opens this one once.
    with (
        local_operator_endpoint(server) as port,
        psycopg.connect(server.url("postgres"), port=port, autocommit=True) as session,
    ):
        yield session


@pytest.fixture
def consumer(
    database: Database, consumer_session: psycopg.Connection[tuple[object, ...]]
) -> Iterator[psycopg.Connection[tuple[object, ...]]]:
    # Each test's consumer starts as a new connection would: what DISCARD ALL
    # resets, apart from the driver's own prepared statements, which it keeps.
    reset_session(consumer_session)
    consumer_session.execute("set session authorization sync_grant_consumer")
    yield consumer_session
    if consumer_session.info.transaction_status != TransactionStatus.IDLE:
        consumer_session.rollback()
    reset_session(consumer_session)


def reset_session(connection: psycopg.Connection[tuple[object, ...]]) -> None:
    for statement in (
        "reset session authorization",
        "close all",
        "reset all",
        "unlisten *",
        "select pg_advisory_unlock_all()",
        "discard plans",
        "discard temp",
        "discard sequences",
    ):
        connection.execute(statement)


def lease(
    database: Database,
    consumer: psycopg.Connection[tuple[object, ...]],
    source: PublishedInput,
    *,
    seconds: int = 90,
    operation: str = "read",
    poll_fields: tuple[str, ...] = FIELDS,
    ordinal: int = 0,
) -> ReadLease:
    request = str(uuid4())
    with psycopg.connect(database.url("api_rw"), autocommit=True) as api:
        api.execute(
            "select sync_verify(true,'example/repository','main',%s,%s,%s,300)",
            (source.git_sha, DIGEST, DIGEST),
        )
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs:
            invocation = jobs.execute(
                "select id from run where job='sync' and status='running'"
            ).fetchone()
            assert invocation is not None
        # sync_admit raises 55P03 when the sync lock is held, when the last
        # admission is under 250 ms old, or when an open admission is still
        # inside its 2 s deadline. Retry until none applies.
        for attempt in range(10):
            try:
                consumer.execute(
                    "select sync_admit('orders',%s,%s,%s,%s,%s,10,1000,1,1,%s)",
                    (source.run_id, invocation[0], DIGEST, ordinal, operation, request),
                )
                break
            except psycopg.errors.LockNotAvailable:
                if attempt == 9:
                    raise
                time.sleep(0.1)
        api.execute(
            "select sync_decide(%s,true,'example/repository','main',%s,%s,%s,"
            "'sync_orders',%s,'https://recipient.example.com',%s,%s,'{}')",
            (
                request,
                source.git_sha,
                DIGEST,
                DIGEST,
                list(FIELDS),
                hashlib.sha256(source.evidence).hexdigest(),
                seconds,
            ),
        )
    return ReadLease.poll(consumer, request, source, poll_fields)


def test_exact_types_and_handoff(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        batches = list(reader.batches())
        assert batches[0].columns == COLUMNS
        expected = (
            (
                "o1",
                Decimal("1.2345"),
                date(2026, 11, 10),
                datetime(2026, 11, 10, 12, 13, 14, tzinfo=UTC),
                clock_time(12, 13, 14, 123456),
            ),
        )
        assert batches[0].rows == expected
        assert reader.handoff(expected) == expected
    with psycopg.connect(database.url("jobs_rw")) as jobs:
        assert jobs.execute(
            "select sync_generation_leased(%s)", (source.run_id,)
        ).fetchone() == (False,)


@pytest.mark.parametrize(
    "change", ("run", "sha", "digest", "columns", "key", "results")
)
def test_refuses_mismatched_evidence(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    change: str,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    if change == "run":
        source = replace(source, run_id=str(uuid4()))
    elif change == "sha":
        source = replace(source, git_sha="c" * 40)
    elif change == "columns":
        source = replace(source, columns=("unselected",))
    elif change == "key":
        source = replace(source, primary_key=("amount",))
    elif change == "digest":
        grant.digest = "0" * 64
    else:
        document = json.loads(source.evidence)
        document["run_results"]["results"][1]["status"] = "fail"
        source = replace(source, evidence=json.dumps(document).encode())
    with pytest.raises(WarehouseError), warehouse.read_published(source, grant):
        pytest.fail("mismatched published input was opened")


def test_refuses_incomplete_or_expired_handoff(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        with pytest.raises(WarehouseError):
            reader.handoff("not read")
        list(reader.batches())
        with psycopg.connect(database.url("api_rw"), autocommit=True) as api:
            api.execute("select sync_revoke(%s)", (grant.grant_id,))
        with pytest.raises(WarehouseError):
            reader.handoff("must not reach load")


@pytest.mark.parametrize("warehouse", ["duckdb", "bigquery", "snowflake"])
def test_reader_environment_selects_only_the_marts_folder(warehouse: str) -> None:
    names = {
        "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        "DESTINATION__OTHER__TOKEN",
    }
    policy = child_environment(WarehouseConfig(warehouse, {}), "sync", names)
    assert policy.inherited == {"MARTS_URI"}
    assert not policy.supplied


def rotate(
    warehouse: DuckdbWarehouse,
    source: PublishedInput,
    times: int = 3,
) -> None:
    document = json.loads(source.evidence)
    manifest = document["manifest"]
    for _ in range(times):
        run = str(uuid4())
        built_lake(warehouse, {"fct_orders": EVIDENCE_ROWS})
        warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert warehouse.current_run() != source.run_id


def test_publish_never_takes_read_lease_lock(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        rows = tuple(row for batch in reader.batches() for row in batch.rows)
        # Hold the coordination lock while the other lane publishes. A publish
        # that accidentally joins lease coordination would fail or deadlock. All
        # three run under the lock, the third retiring the leased source from
        # service; each has its own bound, so a loaded host waits for one
        # publish at a time, never for all three in one wait.
        with (
            psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs,
            jobs.transaction(),
        ):
            assert jobs.execute(
                "select sync_generation_leased(%s)", (source.run_id,)
            ).fetchone() == (True,)
            with ThreadPoolExecutor(max_workers=1) as pool:
                for _ in range(3):
                    pool.submit(rotate, warehouse, source, 1).result(timeout=30)
        assert reader.handoff(rows) == rows
        assert rows[0][1] == Decimal("1.2345")
    assert source.run_id in warehouse.prune_published().removed


@pytest.mark.parametrize("kind", ("timeout", "engine"))
def test_a_callers_own_error_passes_through_the_reader(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    kind: str,
) -> None:
    # The reader maps its own opening and reading. What the caller raises inside
    # its with, such as its own wait running out, is the caller's, never a
    # missing snapshot or an unavailable export.
    warehouse, source = published
    grant = lease(database, consumer, source)
    raised: Exception = TimeoutError("the caller's own wait")
    if kind == "engine":
        raised = duckdb.IOException("the caller's own query")
    with (
        pytest.raises(type(raised)) as caught,
        warehouse.read_published(source, grant) as reader,
    ):
        list(reader.batches())
        raise raised
    assert caught.value is raised
    assert caught.value.__context__ is None


def test_prune_races_release_without_deleting_live_input(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        list(reader.batches())
        rotate(warehouse, source)
        assert source.run_id not in warehouse.prune_published().removed
        with consumer.transaction():
            consumer.execute("select sync_release_read(%s)", (grant.grant_id,))
            assert source.run_id not in warehouse.prune_published().removed
    assert source.run_id in warehouse.prune_published().removed
    with pytest.raises(WarehouseError), warehouse.read_published(source, grant):
        pytest.fail("pruned input reopened")


def test_publication_marker_reads_at_its_exact_mode(tmp_path: Path) -> None:
    marker = tmp_path / ".publication.json"
    marker.write_text('{"files":{}}')
    marker.chmod(0o644)
    with directory(tmp_path) as parent:
        assert read_publication(parent) == {"files": {}}


@pytest.mark.parametrize("change", ("nlink", "mode", "copy_mode", "size", "fifo"))
def test_publication_marker_inode_guards(tmp_path: Path, change: str) -> None:
    marker = tmp_path / ".publication.json"
    marker.write_text('{"files":{}}')
    marker.chmod(0o644)
    if change == "nlink":
        os.link(marker, tmp_path / "link")
    elif change == "mode":
        marker.chmod(0o666)
    elif change == "copy_mode":
        # A Parquet copy has this mode and must never pass as a marker.
        marker.chmod(0o640)
    elif change == "size":
        with marker.open("r+b") as stream:
            stream.truncate(MAX_BYTES + 1)
    else:
        marker.unlink()
        os.mkfifo(marker)
    with (
        directory(tmp_path) as parent,
        pytest.raises(WarehouseError, match="export_changed"),
    ):
        read_publication(parent)


@pytest.mark.parametrize(
    "change",
    (
        "ctime",
        "marker",
        "mode",
        "marker_mode",
        "reopened",
        "mart_reopened",
        "nlink",
        "nested",
    ),
)
def test_publication_handoff_and_republish_guards(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    change: str,
) -> None:
    warehouse, source = published
    path = sealed_file(warehouse, source.run_id)
    generation = path.parent.parent
    if change == "marker":
        (generation / ".publication.json").unlink()
        with pytest.raises(WarehouseError, match="export_changed"):
            warehouse.publish(
                source.run_id,
                export_models=(MODEL,),
                manifest=json.loads(source.evidence)["manifest"],
            )
    elif change == "nested":
        depth = 100000
        (generation / ".marts.json").write_text("[" * depth + "]" * depth)
        with (
            pytest.raises(WarehouseError, match="export_unavailable"),
            warehouse.read_published(source, lease(database, consumer, source)),
        ):
            pytest.fail("recursive metadata accepted")
    elif change == "ctime":
        with warehouse.read_published(
            source, lease(database, consumer, source)
        ) as reader:
            rows = list(reader.batches())
            path.chmod(path.stat().st_mode ^ 0o200)
            with pytest.raises(WarehouseError, match="export_unavailable"):
                reader.handoff(rows)
    else:
        if change == "mode":
            path.chmod(0o660)
        elif change == "marker_mode":
            # A marker has this mode and must never pass as a Parquet copy.
            path.chmod(0o644)
        elif change == "reopened":
            generation.chmod(0o2770)
        elif change == "mart_reopened":
            path.parent.chmod(0o2770)
        else:
            os.link(path, path.with_suffix(".linked"))
        with (
            pytest.raises(WarehouseError, match="export_changed"),
            warehouse.read_published(source, lease(database, consumer, source)),
        ):
            pytest.fail("mutable published inode accepted")


def built_run(warehouse: DuckdbWarehouse, source: PublishedInput) -> str:
    """A new build of the evidence rows into the lake; the run that will publish it."""
    built_lake(warehouse, {"fct_orders": EVIDENCE_ROWS})
    return str(uuid4())


def sealed_file(warehouse: DuckdbWarehouse, run: str) -> Path:
    """fct_orders' one sealed file in a generation: lake_maintain compacts it."""
    (path,) = generation_files(warehouse, run, "fct_orders")
    return path


def lake_file(warehouse: DuckdbWarehouse) -> Path:
    """fct_orders' one data file at the lake's latest snapshot, as the step left it."""
    ((path,),) = lake_rows(
        warehouse,
        f"select data_file from ducklake_list_files('{lake.ALIAS}', 'fct_orders', "
        "schema => 'marts')",
    )
    return Path(path)


@pytest.mark.parametrize(
    "limit,margin,code,field",
    [
        (1, 0, "export_bounds", "export_bytes"),
        ("one_short", 0, "export_bounds", "export_bytes"),
        (512 * 1024**3, 2**62, "export_disk_space", "free_bytes"),
    ],
)
def test_publication_copy_limits(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    limit: int | str,
    margin: int,
    code: str,
    field: str,
) -> None:
    built_lake(duckdb_warehouse, {"fct_orders": EVIDENCE_ROWS})
    size = lake_file(duckdb_warehouse).stat().st_size
    duckdb_warehouse.export_max_bytes = size - 1 if limit == "one_short" else int(limit)
    monkeypatch.setattr(duckdb_module, "PUBLISH_FREE_MARGIN_BYTES", margin)
    run = str(uuid4())
    manifest = json.loads(evidence(run))["manifest"]
    with pytest.raises(WarehouseError, match=code) as refused:
        duckdb_warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert refused.value.field == field
    assert isinstance(refused.value.value, int) and refused.value.suggestion
    assert refused.value.value >= size if code == "export_bounds" else True
    assert not (duckdb_warehouse.marts / run).exists()
    assert duckdb_warehouse.current_run() is None


def copy_request(parent: int) -> dict[str, object]:
    """A copy of fct_orders' one file, as publish asks the copy child for it."""
    return {
        "mode": "copy",
        "root": parent,
        "staged": None,
        "files": [
            {
                "mart": "fct_orders",
                "file": "0.parquet",
                "path": ["fct_orders", "0.parquet"],
                "size": 0,
                "hash": True,
            }
        ],
        "owner": os.geteuid(),
        "max_bytes": 1024,
        "margin_bytes": 0,
    }


def copy_child(tmp_path: Path, body: str) -> Path:
    script = tmp_path / "copy_child.py"
    script.write_text(
        "import os, sys, time\n"
        f"open({str(tmp_path / 'pid')!r}, 'w').write(str(os.getpid()))\n" + body
    )
    return script


def test_a_copy_request_over_the_argument_limit_reaches_the_child_on_stdin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Linux refuses one argument over 128 KiB; a day-partitioned mart passes that
    # at about 750 files. The request goes over stdin, never through argv.
    script = copy_child(
        tmp_path,
        "import json\n"
        "assert len(sys.argv) == 1, sys.argv\n"
        "request = json.loads(sys.stdin.read())\n"
        "files = {i['mart'] + '/' + i['file']: {'size': i['size'], "
        "'sha256': 'a' * 64 if i['hash'] else ''} for i in request['files']}\n"
        "os.write(1, b'\\n' + json.dumps({'files': files}).encode() + b'\\n')\n",
    )
    monkeypatch.setattr(duckdb_module, "COPY_SCRIPT", script)
    request = copy_request(0)
    request["staged"] = None
    request["files"] = [
        {
            "mart": "fct_orders",
            "file": f"{index}.parquet",
            "path": ["fct_orders", "x" * 120, f"{index}.parquet"],
            "size": 0,
            "hash": True,
        }
        for index in range(2000)
    ]
    assert len(json.dumps(request)) > 300_000
    with directory(tmp_path) as parent:
        request["root"] = parent
        answer = duckdb_module.run_publish_copy(request)
    assert len(answer) == 2000


def test_silent_copy_child_is_killed_at_the_stall_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = copy_child(tmp_path, "time.sleep(600)\n")
    monkeypatch.setattr(duckdb_module, "COPY_SCRIPT", script)
    monkeypatch.setattr(duckdb_module, "PUBLISH_STALL_SECONDS", 1)
    with (
        directory(tmp_path) as parent,
        pytest.raises(WarehouseError, match="export_stalled") as refused,
    ):
        duckdb_module.run_publish_copy(copy_request(parent))
    assert refused.value.field == "copy_seconds" and refused.value.value == 1
    with pytest.raises(ProcessLookupError):
        os.kill(int((tmp_path / "pid").read_text()), 0)


def test_copy_that_keeps_moving_outlives_the_stall_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Twelve seconds in all, but never more than three without a byte. The wide
    # margin keeps a busy machine from looking like a stalled disk.
    script = copy_child(
        tmp_path,
        "for _ in range(4):\n"
        "    os.write(1, b'.')\n"
        "    time.sleep(3)\n"
        'os.write(1, b\'\\n{"files": {"fct_orders/0.parquet": {"size": 0, '
        "\"sha256\": \"' + b'a' * 64 + b'\"}}}\\n')\n",
    )
    monkeypatch.setattr(duckdb_module, "COPY_SCRIPT", script)
    monkeypatch.setattr(duckdb_module, "PUBLISH_STALL_SECONDS", 10)
    with directory(tmp_path) as parent:
        assert duckdb_module.run_publish_copy(copy_request(parent)) == {
            "fct_orders/0.parquet": {"size": 0, "sha256": "a" * 64}
        }


def test_publish_without_a_sync_seals_every_mart_and_fingerprints_none(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    manifest = json.loads(source.evidence)["manifest"]
    run = built_run(warehouse, source)
    built = lake_file(warehouse)
    built.chmod(0o664)
    before = built.stat()
    content = built.read_bytes()
    limit = warehouse.export_max_bytes
    # Without a sync, publish still captures every new file of a served mart,
    # so the byte limit holds; the lake file is left exactly as it was.
    warehouse.export_max_bytes = 1
    with pytest.raises(WarehouseError, match="export_bounds") as bounded:
        warehouse.publish(run, manifest=manifest, export_models=())
    assert bounded.value.field == "export_bytes"
    assert isinstance(bounded.value.value, int)
    assert bounded.value.value >= before.st_size
    assert (built.stat().st_ino, built.stat().st_mode) == (
        before.st_ino,
        before.st_mode,
    )
    assert not (warehouse.marts / run).exists()
    warehouse.export_max_bytes = limit
    warehouse.publish(run, manifest=manifest, export_models=())
    parquet = sealed_file(warehouse, run)
    after = parquet.stat()
    assert after.st_ino != before.st_ino
    assert after.st_uid == os.geteuid() and after.st_nlink == 1
    assert stat.S_IMODE(after.st_mode) == 0o640
    assert parquet.read_bytes() == content
    assert stat.S_IMODE(parquet.parent.stat().st_mode) & 0o777 == 0o750
    assert stat.S_IMODE(parquet.parent.parent.stat().st_mode) & 0o777 == 0o750
    marker = json.loads((parquet.parent.parent / ".publication.json").read_text())
    # No mart is captured, so no file carries a digest: each is a link source.
    assert marker["exports"] == []
    assert [item["sha256"] for item in marker["files"]["fct_orders"]] == [""]
    assert warehouse.current_run() == run
    later = replace(source, run_id=run)
    document = json.loads(later.evidence)
    document["run_id"] = run
    later = replace(later, evidence=json.dumps(document).encode())
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs:
        jobs.execute(
            "insert into run(id,job,trigger,git_sha,status) values "
            "(%s,'chain','manual',%s,'passed')",
            (run, SHA),
        )
        jobs.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status) "
            "values(%s,'publish','publish',now(),0,'passed')",
            (run,),
        )
    with (
        pytest.raises(WarehouseError, match="export_not_captured") as refused,
        warehouse.read_published(later, lease(database, consumer, later)),
    ):
        pytest.fail("a mart no sync captured reached the reader")
    assert refused.value.field == "fct_orders"
    assert "publish a new run" in str(refused.value.suggestion)


def test_publish_captures_only_marts_a_sync_reads(
    published: PublishedFixture,
) -> None:
    warehouse, source = published
    manifest = json.loads(source.evidence)["manifest"]
    run = built_run(warehouse, source)
    warehouse.publish(run, manifest=manifest, export_models=(MODEL,))
    marker = json.loads((warehouse.marts / run / ".publication.json").read_text())
    assert marker["exports"] == ["fct_orders"]
    (digest,) = [item["sha256"] for item in marker["files"]["fct_orders"]]
    copy = sealed_file(warehouse, run)
    assert digest == hashlib.sha256(copy.read_bytes()).hexdigest()
    assert copy.stat().st_nlink == 1
    other = built_run(warehouse, source)
    warehouse.publish(other, manifest=manifest, export_models=("model.project.x",))
    marker = json.loads((warehouse.marts / other / ".publication.json").read_text())
    assert marker["exports"] == []
    assert [item["sha256"] for item in marker["files"]["fct_orders"]] == [""]


@pytest.mark.parametrize("value", (0, None))
def test_publication_refusal_keeps_stage_repair_guidance(value: int | None) -> None:
    error = WarehouseRefusal(
        "export_protection_upgrade",
        field="fct_orders",
        value=value,
        rule=CAPTURED_MARTS_RULE,
        suggestion=duckdb_module.NEW_PUBLICATION,
    )
    staged = _stage_refusal(error)
    assert staged.code == "sync.unavailable"
    assert staged.field == "fct_orders"
    assert staged.value == (value if value is not None else "read or dlt stage refused")
    assert staged.suggestion == duckdb_module.NEW_PUBLICATION


def test_retry_of_a_failed_copy_reports_the_real_cause(
    published: PublishedFixture,
) -> None:
    warehouse, source = published
    manifest = json.loads(source.evidence)["manifest"]
    run = built_run(warehouse, source)
    limit, warehouse.export_max_bytes = warehouse.export_max_bytes, 1
    for _ in range(2):
        with pytest.raises(WarehouseError, match="export_bounds"):
            warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
        assert not (warehouse.marts / run / ".publication.json").exists()
    warehouse.export_max_bytes = limit
    warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert warehouse.current_run() == run


def test_export_byte_limit_setting_is_checked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    (tmp_path / "marts").mkdir()
    config = WarehouseConfig(type="duckdb", settings={"export_max_bytes": 5})
    assert duckdb_module.warehouse(config).export_max_bytes == 5
    with pytest.raises(WarehouseError, match="export_max_bytes"):
        duckdb_module.warehouse(
            WarehouseConfig(type="duckdb", settings={"export_max_bytes": 0})
        )


def staging_folder(warehouse: DuckdbWarehouse, name: str) -> Path:
    folder = warehouse.marts / name
    folder.mkdir(mode=0o700)
    (folder / "fct_orders.parquet").write_bytes(b"partial")
    return folder


def test_prune_removes_only_staging_no_publish_holds(
    published: PublishedFixture,
) -> None:
    warehouse, _ = published
    stale = staging_folder(warehouse, ".publish-stale")
    held = staging_folder(warehouse, ".publish-held")
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import fcntl, os, sys, time\n"
            "fd = os.open(sys.argv[1], os.O_RDONLY)\n"
            "fcntl.flock(fd, fcntl.LOCK_EX)\n"
            "print('held', flush=True)\n"
            "time.sleep(600)\n",
            str(held),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None
        assert holder.stdout.readline().strip() == "held"
        parts = {
            part.name: part
            for part in warehouse.storage().parts
            if part.kind == "staging"
        }
        assert {name: part.bytes for name, part in parts.items()} == {
            ".publish-stale": 7,
            ".publish-held": 7,
        }
        warehouse.prune_published(dry_run=True)
        assert stale.exists() and held.exists()
        warehouse.prune_published()
        assert not stale.exists() and held.exists()
    finally:
        holder.kill()
        holder.wait()
    # The kill released the lock, exactly as for a killed publish.
    warehouse.prune_published()
    assert not held.exists()
    assert not [p for p in warehouse.storage().parts if p.kind == "staging"]


def test_model_diagnostics_survive_a_killed_publish(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    duckdb_warehouse.build_path.parent.mkdir(exist_ok=True)
    with duckdb.connect(str(duckdb_warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.b as select 1 as x")
    left = staging_folder(duckdb_warehouse, ".publish-killed")
    os.mkfifo(left / "not-plain")
    assert duckdb_warehouse.explain_model("select x from staging.b").plan
    assert not left.exists()


def test_publish_leaves_no_staging_and_holds_its_lock(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    built_lake(duckdb_warehouse, {"fct_orders": EVIDENCE_ROWS})
    run = str(uuid4())
    manifest = json.loads(evidence(run))["manifest"]
    copy = duckdb_module.run_publish_copy
    live: list[Path] = []
    copies = 0

    def during_the_copy(*args: Any, **kwargs: Any) -> Any:
        nonlocal copies
        result = copy(*args, **kwargs)
        copies += 1
        live[:] = [
            entry
            for entry in duckdb_warehouse.marts.iterdir()
            if entry.name.startswith(".publish-")
        ]
        assert len(live) == 1 and (live[0] / "fct_orders" / "0.parquet").is_file()
        assert duckdb_warehouse.remove_stale_staging() == 0
        assert live[0].exists()
        return result

    monkeypatch.setattr(duckdb_module, "run_publish_copy", during_the_copy)
    duckdb_warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    # The Parquet, then the tables made from it.
    assert copies == 2
    assert live and not live[0].exists()
    assert not [
        entry
        for entry in duckdb_warehouse.marts.iterdir()
        if entry.name.startswith(".publish-")
    ]


def test_full_disk_during_the_copy_has_its_own_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source"
    target = tmp_path / "target"
    (source / "fct_orders").mkdir(parents=True)
    (target / "fct_orders").mkdir(parents=True)
    (source / "fct_orders" / "0.parquet").write_bytes(b"parquet bytes")

    def full(descriptor: int, data: object) -> int:
        raise OSError(errno.ENOSPC, "No space left on device")

    with directory(source) as parent, directory(target) as staged:
        request = json.dumps(
            {
                "mode": "copy",
                "root": parent,
                "staged": staged,
                "files": [
                    {
                        "mart": "fct_orders",
                        "file": "0.parquet",
                        "path": ["fct_orders", "0.parquet"],
                        "size": len(b"parquet bytes"),
                        "hash": True,
                    }
                ],
                "owner": os.geteuid(),
                "max_bytes": 1024,
                "margin_bytes": 0,
            }
        )
        with monkeypatch.context() as patch:
            patch.setattr(publish_copy.os, "write", full)
            answer = publish_copy.answer(request, lambda: None)
    assert answer["code"] == "export_disk_full"
    assert answer["value"] == errno.ENOSPC
    script = copy_child(
        tmp_path, f"os.write(1, b'\\n' + {json.dumps(answer).encode()!r} + b'\\n')\n"
    )
    monkeypatch.setattr(duckdb_module, "COPY_SCRIPT", script)
    with (
        directory(tmp_path) as parent,
        pytest.raises(WarehouseError) as refused,
    ):
        duckdb_module.run_publish_copy(copy_request(parent))
    details = json.loads(str(refused.value))
    assert details["code"] == "export_disk_full" and details["value"] == errno.ENOSPC
    assert "artifact directory" not in str(refused.value)
    assert details["rule"] and details["suggestion"]


def test_staging_cleanup_failure_never_fails_a_served_publish(
    published: PublishedFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, source = published
    run = built_run(warehouse, source)
    remove = shutil.rmtree

    def refuse_staging(path: str | Path, *args: object, **kwargs: object) -> None:
        if Path(path).name.startswith(".publish-"):
            raise OSError(errno.EIO, "Input/output error")
        remove(path)

    manifest = json.loads(source.evidence)["manifest"]
    limit = warehouse.export_max_bytes
    with monkeypatch.context() as patch:
        patch.setattr(duckdb_module.shutil, "rmtree", refuse_staging)
        # A refused publish leaves its staging behind and still reports its cause.
        warehouse.export_max_bytes = 1
        with pytest.raises(WarehouseError, match="export_bounds"):
            warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
        warehouse.export_max_bytes = limit
        # A served publish moves its staging into place, so nothing is left.
        warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert warehouse.current_run() == run
    assert [p.kind for p in warehouse.storage().parts].count("staging") == 1
    assert warehouse.remove_stale_staging() == 1
    assert "staging" not in [p.kind for p in warehouse.storage().parts]


def fresh_publish_inputs(
    warehouse: DuckdbWarehouse, source: PublishedInput
) -> tuple[str, Path, dict[str, object]]:
    run = built_run(warehouse, source)
    manifest = json.loads(source.evidence)["manifest"]
    return run, warehouse.marts / run, manifest


@pytest.mark.parametrize("change", ("folder", "receipt"))
def test_publish_rechecks_folder_and_receipt_after_the_copy(
    published: PublishedFixture, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    warehouse, source = published
    run, path, manifest = fresh_publish_inputs(warehouse, source)
    copy = duckdb_module.run_publish_copy
    copies: list[object] = []

    def interfere(*args: Any, **kwargs: Any) -> Any:
        result = copy(*args, **kwargs)
        # The first copy takes the Parquet, the second the tables made from it.
        copies.append(result)
        if len(copies) > 1:
            return result
        if change == "folder":
            (path / "fct_orders").mkdir(parents=True)
            (path / "fct_orders" / "0.parquet").write_bytes(b"replaced")
        else:
            (warehouse.anfra_config / f"publication-{run}.json").unlink()
        return result

    monkeypatch.setattr(duckdb_module, "run_publish_copy", interfere)
    with pytest.raises(WarehouseError, match="export_changed"):
        warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert len(copies) == 2
    assert warehouse.current_run() != run
    assert not (path / ".publication.json").exists()


def test_staging_must_be_private_before_anything_is_copied(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    built_lake(duckdb_warehouse, {"fct_orders": EVIDENCE_ROWS})
    run = str(uuid4())
    manifest = json.loads(evidence(run))["manifest"]
    make = tempfile.mkdtemp

    def shared(*args: Any, **kwargs: Any) -> str:
        folder = make(*args, **kwargs)
        os.chmod(folder, 0o755)
        return folder

    def unused(*args: Any, **kwargs: Any) -> Any:
        pytest.fail("copied into shared staging")

    monkeypatch.setattr(duckdb_module.tempfile, "mkdtemp", shared)
    monkeypatch.setattr(duckdb_module, "run_publish_copy", unused)
    with pytest.raises(WarehouseError, match="export_changed"):
        duckdb_warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert not (duckdb_warehouse.marts / run).exists()
    assert duckdb_warehouse.current_run() is None


@pytest.mark.parametrize("change", ("mode", "nlink", "nested_marker"))
def test_republish_checks_the_installed_files(
    published: PublishedFixture, change: str
) -> None:
    warehouse, source = published
    path = warehouse.marts / source.run_id
    code = "export_changed"
    if change == "mode":
        sealed_file(warehouse, source.run_id).chmod(0o600)
    elif change == "nlink":
        os.link(sealed_file(warehouse, source.run_id), path / "linked")
    else:
        code = "export_unavailable"
        marker = path / ".publication.json"
        marker.unlink()
        marker.write_text("[" * 100000 + "]" * 100000)
        marker.chmod(0o644)
    with pytest.raises(WarehouseError, match=code):
        warehouse.publish(
            source.run_id,
            export_models=(MODEL,),
            manifest=json.loads(source.evidence)["manifest"],
        )


@pytest.mark.parametrize("exports", ((MODEL,), ()), ids=("synced", "unsynced"))
@pytest.mark.parametrize("kind", ("fifo", "directory", "hardlink"))
def test_first_copy_refuses_anything_but_one_regular_file(
    duckdb_warehouse: DuckdbWarehouse, kind: str, exports: tuple[str, ...]
) -> None:
    built_lake(duckdb_warehouse, {"fct_orders": EVIDENCE_ROWS})
    parquet = lake_file(duckdb_warehouse)
    size = parquet.stat().st_size
    if kind == "fifo":
        parquet.unlink()
        os.mkfifo(parquet)
    elif kind == "directory":
        parquet.unlink()
        parquet.mkdir()
    else:
        os.link(parquet, parquet.with_name("second_name"))
    run = str(uuid4())
    manifest = json.loads(evidence(run))["manifest"]
    with pytest.raises(WarehouseRefusal) as refused:
        duckdb_warehouse.publish(run, export_models=exports, manifest=manifest)
    assert refused.value.code == "publish.lake_refused", str(refused.value)
    assert refused.value.field and refused.value.suggestion
    assert not (duckdb_warehouse.marts / run).exists()
    assert duckdb_warehouse.current_run() is None
    if kind == "hardlink":
        assert parquet.stat().st_nlink == 2 and parquet.stat().st_size == size


def test_prune_removes_receipts_with_and_without_their_folder(
    published: PublishedFixture,
) -> None:
    warehouse, source = published
    pruned = warehouse.anfra_config / f"publication-{source.run_id}.json"
    orphan_run = built_run(warehouse, source)
    manifest = json.loads(source.evidence)["manifest"]
    warehouse.publish(orphan_run, export_models=(MODEL,), manifest=manifest)
    orphan = warehouse.anfra_config / f"publication-{orphan_run}.json"
    rotate(warehouse, source)
    kept = warehouse.anfra_config / f"publication-{warehouse.current_run()}.json"
    shutil.rmtree(warehouse.marts / orphan_run)
    assert pruned.exists() and orphan.exists() and kept.exists()
    warehouse.prune_published(dry_run=True)
    assert pruned.exists() and orphan.exists()
    assert source.run_id in warehouse.prune_published().removed
    assert not pruned.exists() and not orphan.exists()
    assert kept.exists()


def test_rollback_refuses_deeply_nested_saved_marts(
    published: PublishedFixture,
) -> None:
    warehouse, source = published
    run = built_run(warehouse, source)
    warehouse.publish(
        run, export_models=(MODEL,), manifest=json.loads(source.evidence)["manifest"]
    )
    saved = warehouse.marts / source.run_id / ".marts.json"
    saved.unlink()
    saved.write_text("[" * 100000 + "]" * 100000)
    with pytest.raises(WarehouseError, match="rollback_no_nonempty_run"):
        warehouse.rollback()
    assert warehouse.current_run() == run


def test_publish_seals_the_generation_and_republishes(
    published: PublishedFixture,
) -> None:
    warehouse, source = published
    run = warehouse.marts / source.run_id
    copy = sealed_file(warehouse, source.run_id)
    assert run.stat().st_mode & 0o7777 == 0o2750
    assert copy.parent.stat().st_mode & 0o7777 == 0o2750
    assert copy.stat().st_mode & 0o7777 == 0o640
    assert copy.stat().st_uid == os.geteuid() and copy.stat().st_nlink == 1
    assert (run / ".publication.json").stat().st_mode & 0o7777 == 0o644
    record = json.loads((run / ".publication.json").read_text())
    assert record["files"]["fct_orders"] == [
        {
            "path": record["files"]["fct_orders"][0]["path"],
            "file": "0.parquet",
            "size": copy.stat().st_size,
            "sha256": hashlib.sha256(copy.read_bytes()).hexdigest(),
            "rows": duckdb.sql(
                "select count(*) from read_parquet(?)", params=[str(copy)]
            ).fetchall()[0][0],
        }
    ]
    inode = copy.stat().st_ino
    warehouse.publish(
        source.run_id,
        export_models=(MODEL,),
        manifest=json.loads(source.evidence)["manifest"],
    )
    assert sealed_file(warehouse, source.run_id).stat().st_ino == inode
    assert run.stat().st_mode & 0o7777 == 0o2750


def test_sealed_generation_refuses_step_changes(uid_image: str) -> None:
    from testkit.postgres import container_name, docker
    from uid_boundary_security_test import WORKER_OPTIONS

    bundle = json.loads(evidence(str(uuid4())))
    manifest = bundle["manifest"]
    manifest["nodes"][MODEL]["config"]["materialized"] = "table"
    script = r"""
import json, os, subprocess, sys
from pathlib import Path
from uuid import uuid4
from metrics_book_runner.identity import secure_shared_stores, worker_command
python = sys.executable
prefix = ['/usr/bin/setpriv', '--clear-groups', '--inh-caps=-all',
          '--ambient-caps=-all', '--bounding-set=-all']
def step(code, *args):
    subprocess.run(prefix+['--reuid=1000','--regid=1000','--',python,'-c',code,*args],
                   check=True)
common = '''
import json, os, shutil, sys
from contextlib import contextmanager
from pathlib import Path
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import WarehouseError, prepare_sync_inputs
from metrics_book_runner.warehouses import duckdb as module
class Store(module.DuckdbWarehouse):
    @contextmanager
    def generation_prune(self, run_id):
        yield True
root = Path('/tmp/sealed')
# The lake has its own folder on the build volume, never inside the marts root.
store = Store(build_path=Path('/data/build/build.duckdb'), marts=root)
manifest = json.loads(MANIFEST)
models = ('model.project.fct_orders',)
''' + LAKE_BUILD
def worker(code, *args):
    subprocess.run(worker_command([python,'-c',common+code,*args]),check=True)
subprocess.run(prefix+['--reuid=1001','--regid=1000','--',python,'-c',
    "from pathlib import Path; p=Path('/tmp/sealed'); p.mkdir(); p.chmod(0o2770)"],
    check=True)
os.environ['MARTS_URI'] = 'file:///tmp/sealed'
secure_shared_stores()
assert Path('/tmp/sealed').stat().st_mode & 0o7777 == 0o2750
secure_shared_stores()
assert Path('/tmp/sealed').stat().st_mode & 0o7777 == 0o2750
worker("prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))")
def built():
    run = str(uuid4())
    worker("store.dbt_environment(sys.argv[1])", run)
    worker("lake_build(store, {'fct_orders': \"select 'o1' as order_id\"})")
    return run
def give(uid, *paths):
    # The worker hands a path to another uid with CAP_CHOWN alone.
    subprocess.run(['/usr/bin/setpriv','--no-new-privs','--inh-caps=-all,+chown','--',
                    '/usr/bin/setpriv','--reuid=1001','--regid=1000','--clear-groups',
                    '--bounding-set=-all','--ambient-caps=-all,+chown','--',
                    python,'-c','import os,sys; [os.chown(p,int(sys.argv[1]),-1) '
                    'for p in sys.argv[2:]]',str(uid),*paths],check=True)
first = built()
alive = subprocess.Popen(prefix+['--reuid=1000','--regid=1000','--',python,'-c',
                         'import sys; print(1,flush=True); sys.stdin.read()'],
                         stdin=subprocess.PIPE,stdout=subprocess.PIPE)
assert alive.stdout.readline().strip() == b'1'
worker('''
try:
    store.publish(sys.argv[1], manifest=manifest, export_models=models)
except WarehouseError as error:
    assert json.loads(str(error))['code'] == 'export_build_lane_active', str(error)
    assert error.value == 1
else:
    raise AssertionError('publish ran beside a live builder')
assert not (root/sys.argv[1]/'.publication.json').exists()
''', first)
alive.stdin.close()
assert alive.wait(timeout=30) == 0
worker("store.publish(sys.argv[1], manifest=manifest, export_models=models)", first)
step(r'''
import os, sys
from pathlib import Path
run = Path(sys.argv[1]); root = run.parent
mart = run/'fct_orders'
(parquet,) = mart.iterdir()
marker = run/'.publication.json'; catalog = run/'.lake.ducklake'
assert parquet.read_bytes()[:4] == b'PAR1'
forged = Path('/tmp/forged')
forged.write_text('{}')
for action in (lambda: parquet.rename(run/'moved'),
               lambda: parquet.rename(mart/'moved'),
               lambda: parquet.unlink(),
               lambda: marker.unlink(),
               lambda: catalog.unlink(),
               lambda: (run/'new').touch(),
               lambda: (mart/'new').touch(),
               lambda: os.replace(forged, marker),
               lambda: os.replace(forged, catalog),
               lambda: os.replace(forged, parquet),
               lambda: os.link(forged, run/'linked'),
               lambda: os.link(forged, mart/'linked'),
               lambda: run.chmod(0o2770),
               lambda: mart.chmod(0o2770),
               lambda: os.open(parquet, os.O_WRONLY),
               lambda: os.open(marker, os.O_WRONLY),
               lambda: os.open(catalog, os.O_RDONLY),
               lambda: mart.rename(run/'moved'),
               lambda: mart.rmdir(),
               lambda: run.rename(root/'moved'),
               lambda: run.rmdir()):
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError('step changed a sealed generation')
# The marts root gives a step no write at all: it creates, renames and links
# nothing beside the generations.
for action in (lambda: (root/'step-owned').mkdir(),
               lambda: (root/'step-file').write_text('sample'),
               lambda: os.link(parquet, root/'step-link'),
               lambda: os.rename(forged, root/'step-renamed')):
    forged.write_text('{}')
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError('step wrote the marts root')
forged.unlink()
''', '/tmp/sealed/'+first)
def set_mode(run, mode, folder=''):
    # A broken seal: the mode, and the group's entries of the folder's ACL with it.
    worker('''
import errno, struct
path, mode = root/sys.argv[1]/sys.argv[3], int(sys.argv[2])
os.chmod(path, mode)
try:
    raw = os.getxattr(path, 'system.posix_acl_access')
except OSError as error:
    assert error.errno == errno.ENODATA, error
else:
    group = (mode >> 3) & 7
    entries = [(tag, group if tag in (4, 16) else bits, uid)
               for tag, bits, uid in struct.iter_unpack('<HHI', raw[4:])]
    os.setxattr(path, 'system.posix_acl_access', raw[:4] + b''.join(
        struct.pack('<HHI', *entry) for entry in entries))
assert path.stat().st_mode & 0o7777 == mode
''', run, str(mode), folder)
# With the seal gone a step can swap the file, and republish still refuses its inode.
set_mode(first, 0o2770, 'fct_orders')
step('''
import sys
from pathlib import Path
(p,) = (Path(sys.argv[1])/'fct_orders').iterdir()
saved = p.with_suffix('.saved')
p.rename(saved)
p.write_bytes(saved.read_bytes())
p.chmod(0o640)
''', '/tmp/sealed/'+first)
set_mode(first, 0o2750, 'fct_orders')
worker('''
try:
    store.publish(sys.argv[1], manifest=manifest, export_models=models)
except WarehouseError as error:
    assert json.loads(str(error))['code'] == 'export_changed', str(error)
    refusal = json.loads(str(error))
    assert refusal['field'] == FIELD, refusal
    assert refusal['value'] == 1000, refusal
    assert refusal['rule'] == (
        'A published file a sync reads must be owned by the worker.'), refusal
else:
    raise AssertionError('republish accepted a step-owned file')
''', first)
set_mode(first, 0o2770, 'fct_orders')
step('''
import sys
from pathlib import Path
(p,) = (Path(sys.argv[1])/'fct_orders').glob('*.saved')
p.replace(p.with_suffix('.parquet'))
''', '/tmp/sealed/'+first)
set_mode(first, 0o2750, 'fct_orders')
# A staging name another uid holds is not the worker's to remove or to count.
# A step cannot plant one in the root any more, so the worker hands it over.
worker("(root/'.publish-step').mkdir(mode=0o750)")
give(1000, '/tmp/sealed/.publish-step')
worker('''
stale = root/'.publish-killed'
stale.mkdir(mode=0o700)
assert store.remove_stale_staging() == 1 and not stale.exists()
assert (root/'.publish-step').is_dir()
assert not [p for p in store.storage().parts if p.kind == 'staging']
''')
worker("(root/'.publish-step').rmdir()")
# A run published with no sync gives the sync lane nothing, and says what to do.
unsynced = built()
worker("store.publish(sys.argv[1], manifest=manifest, export_models=())", unsynced)
subprocess.run(prefix+['--reuid=1003','--regid=1003','--',python,'-c',r'''
import json, sys
from pathlib import Path
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.export import PublishedInput
bundle = json.loads(BUNDLE)
bundle['run_id'] = sys.argv[1]
source = PublishedInput(sys.argv[1], bundle['git_sha'], MODEL_ID, ('order_id',),
                        ('order_id',), json.dumps(bundle).encode())
class Lease:
    preflight_deadline = float('inf')
    def start(self, *args):
        pass
root = Path('/tmp/sealed')
store = DuckdbWarehouse(build_path=Path('/data/build/build.duckdb'), marts=root)
try:
    with store.read_published(source, Lease()):
        raise AssertionError('uncaptured generation opened')
except WarehouseError as error:
    assert str(error) == 'export_permissions', str(error)
    assert 'publish a new run' in error.suggestion
''', unsynced],check=True)
newer = [built() for _ in range(4)]
worker('''
first, *newer = sys.argv[1:]
run = root/first
assert run.stat().st_mode & 0o7777 == 0o2750
assert (run/'fct_orders').stat().st_mode & 0o7777 == 0o2750
(sealed,) = (run/'fct_orders').iterdir()
assert sealed.suffix == '.parquet' and sealed.stat().st_mode & 0o7777 == 0o640
assert (run/'.lake.ducklake').stat().st_mode & 0o7777 == 0o600
assert (run/'.publication.json').stat().st_mode & 0o7777 == 0o644
store.publish(first, manifest=manifest, export_models=models)
store.publish(newer[0], manifest=manifest, export_models=models)
assert store.rollback() == first
store.publish(newer[0], manifest=manifest, export_models=models)
for name in newer[1:]:
    store.publish(name, manifest=manifest, export_models=models)
module.READER_GRACE_SECONDS = 0
assert first in store.prune_published().removed
assert not run.exists()
''', first, *newer)
print('sealed-generation-pass')
"""
    name = container_name() + "_sealed"
    try:
        output = docker(
            "run",
            "--name=" + name,
            *WORKER_OPTIONS,
            "--entrypoint=/app/.venv/bin/python",
            uid_image,
            "-c",
            script.replace("MANIFEST", repr(json.dumps(manifest)))
            .replace("BUNDLE", repr(json.dumps(bundle)))
            .replace("MODEL_ID", repr(MODEL))
            .replace("LAKE_BUILD", repr(LAKE_BUILD))
            .replace("FIELD", repr("fct_orders/0.parquet.uid")),
            # The container runs six lake builds and a dozen publishes,
            # rollbacks and prunes, well past the 60 s CLI deadline on a
            # loaded machine.
            timeout=600,
        )
        assert output == "sealed-generation-pass"
    finally:
        docker("rm", "--force", name)


def test_failed_first_publication_cannot_replace_its_marker(
    published: PublishedFixture,
) -> None:
    warehouse, source = published
    run = built_run(warehouse, source)
    path = warehouse.marts / run
    blocked = warehouse._serve_path(run)
    blocked.mkdir()
    manifest = json.loads(source.evidence)["manifest"]
    with pytest.raises(WarehouseError, match="unsafe serving file"):
        warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    marker = path / ".publication.json"
    assert marker.exists()
    parquet = sealed_file(warehouse, run)
    marker.unlink()
    blocked.rmdir()
    replacement = parquet.with_suffix(".replacement")
    replacement.write_bytes(parquet.read_bytes())
    replacement.replace(parquet)
    with pytest.raises(WarehouseError, match="export_changed"):
        warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert not marker.exists()
    assert warehouse.current_run() == source.run_id


@pytest.mark.parametrize("change", ("same_size", "size", "sparse"))
def test_changed_published_parquet_refuses_before_read(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    change: str,
) -> None:
    warehouse, source = published
    path = sealed_file(warehouse, source.run_id)
    before = path.stat()
    with path.open("r+b") as stream:
        if change == "same_size":
            stream.write(b"FAIL")
        else:
            stream.truncate(1024**4 if change == "sparse" else before.st_size + 1)
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    with (
        pytest.raises(WarehouseError, match="export_changed"),
        warehouse.read_published(
            source, lease(database, consumer, source), preflight_seconds=1
        ),
    ):
        pytest.fail("changed publication reached the native reader")
    # The republish hashes the copy again; a changed size is refused before a
    # byte is read, so a sparse terabyte is never hashed.
    with pytest.raises(WarehouseError, match="export_changed"):
        warehouse.publish(
            source.run_id,
            export_models=(MODEL,),
            manifest=json.loads(source.evidence)["manifest"],
        )


def test_publish_keeps_a_leased_generation_past_its_reader_grace(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        rows = tuple(row for batch in reader.batches() for row in batch.rows)
        rotate(warehouse, source)
        assert source.run_id not in warehouse._served()
        assert sealed_file(warehouse, source.run_id).is_file()
        assert reader.handoff(rows) == rows
    assert source.run_id in warehouse.prune_published().removed


def generation_leased(database: Database, source: PublishedInput) -> bool:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs:
        row = jobs.execute(
            "select sync_generation_leased(%s)", (source.run_id,)
        ).fetchone()
    assert row is not None
    return bool(row[0])


def expire(grant: ReadLease) -> None:
    time.sleep(max(0, grant.deadline - time.monotonic()) + 0.05)


def test_expiry_cannot_pin_generation_forever(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    # The read, rotation and prune run inside the lease. A loaded host took
    # over 6 seconds for them, and a sync gets one read lease per invocation,
    # so the lease cannot be taken again. The database decides, so ask it what
    # prune sees. grant.deadline never falls after the database's expiry: a
    # prune that returns before it saw the lease live and must keep the run.
    # A lease the database already calls expired must not keep it.
    grant = lease(database, consumer, source, seconds=15)
    with warehouse.read_published(source, grant) as reader:
        list(reader.batches())
    rotate(warehouse, source)
    leased = generation_leased(database, source)
    removed = warehouse.prune_published().removed
    if time.monotonic() < grant.deadline:
        assert leased
        assert source.run_id not in removed
    elif not leased:
        assert source.run_id in removed
    expire(grant)
    assert not generation_leased(database, source)
    with pytest.raises(WarehouseError):
        reader.handoff("expired normalized input")
    assert source.run_id in removed + warehouse.prune_published().removed


def test_missing_snapshot_has_no_current_fallback(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    sealed_file(warehouse, source.run_id).unlink()
    with (
        pytest.raises(WarehouseError, match=r"sync\.snapshot_unavailable"),
        warehouse.read_published(source, grant),
    ):
        pytest.fail("missing snapshot accepted")


def test_privilege_errors_name_the_missing_grant(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    file = sealed_file(warehouse, source.run_id)
    file.chmod(0)
    expected = "export_permissions"
    with (
        pytest.raises(WarehouseError, match=expected),
        warehouse.read_published(source, grant) as reader,
    ):
        list(reader.batches())


@pytest.mark.parametrize("attack", ("link", "hardlink", "directory", "mart_directory"))
def test_unsafe_duckdb_input_refused(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    attack: str,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    file = sealed_file(warehouse, source.run_id)
    target = warehouse.marts / "outside.parquet"
    if attack in ("link", "hardlink"):
        file.rename(target)
    if attack == "link":
        file.symlink_to(target)
    elif attack == "hardlink":
        file.hardlink_to(target)
    else:
        directory = file.parent.parent if attack == "directory" else file.parent
        moved = warehouse.marts / "moved"
        directory.rename(moved)
        directory.symlink_to(moved, target_is_directory=True)
    with pytest.raises(WarehouseError), warehouse.read_published(source, grant):
        pytest.fail("unsafe link accepted")


def test_preflight_deadline(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        grant.preflight_deadline = 0
        reader._deadline = 0
        with pytest.raises(WarehouseError, match="export_deadline"):
            list(reader.batches())


def test_typed_input_contract_requires_passing_key_tests() -> None:
    from metrics_book_runner.warehouses.export import eligible_marts, selected_model

    source = PublishedInput(str(uuid4()), SHA, MODEL, COLUMNS, ("order_id",), b"")
    document = json.loads(evidence(source.run_id))
    manifest = document["manifest"]
    assert eligible_marts(manifest, (MODEL,)) == ("fct_orders",)
    assert (
        selected_model(replace(source, evidence=json.dumps(document).encode()))["alias"]
        == "fct_orders"
    )
    document["run_results"]["results"][1]["status"] = "fail"
    with pytest.raises(WarehouseError):
        selected_model(replace(source, evidence=json.dumps(document).encode()))
    manifest["nodes"]["unique"]["config"]["where"] = "order_id is not null"
    assert eligible_marts(manifest, (MODEL,)) == ()


@pytest.mark.parametrize(
    "folders,package,kind",
    [
        (["staging"], "project", "model"),
        (["staging", "marts"], "project", "model"),
        (["intermediate", "marts"], "project", "model"),
        (["other"], "project", "model"),
        (["marts"], "dependency", "model"),
        (["marts"], "project", "seed"),
        (["marts"], "project", "snapshot"),
    ],
)
@pytest.mark.parametrize("materialized", ("table",))
@pytest.mark.parametrize("operation", ("selected", "eligible", "marts"))
def test_export_checks_the_selected_node_identity(
    folders: list[str], package: str, kind: str, materialized: str, operation: str
) -> None:
    from metrics_book_runner.warehouses import manifest_marts
    from metrics_book_runner.warehouses.export import eligible_marts, selected_model

    source = PublishedInput(str(uuid4()), SHA, MODEL, COLUMNS, ("order_id",), b"")
    document = json.loads(evidence(source.run_id))
    manifest = document["manifest"]
    node = manifest["nodes"][MODEL]
    manifest["nodes"]["model.project.real"] = {
        **node,
        "unique_id": "model.project.real",
        "fqn": ["project", "marts", "real"],
        "config": {"materialized": materialized, "contract": {"enforced": False}},
    }
    node.update(
        fqn=["project", *folders, "shadow"], package_name=package, resource_type=kind
    )
    node["config"]["schema"] = "marts"
    node["config"]["materialized"] = materialized
    assert manifest_marts(manifest) == ("fct_orders",)
    if operation == "selected":
        with pytest.raises(WarehouseError, match="export_unavailable"):
            selected_model(replace(source, evidence=json.dumps(document).encode()))
    elif operation == "eligible":
        assert eligible_marts(manifest, (MODEL,)) == ()
    else:
        assert manifest_marts({**manifest, "nodes": {MODEL: node}}) == ()


def test_sync_uid_reads_published_files_without_build_group(
    uid_image: str,
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    testkit_host_address: str,
) -> None:
    from testkit.postgres import container_name, docker
    from uid_boundary_security_test import WORKER_OPTIONS

    _, source = published
    document = json.loads(source.evidence)
    document["manifest"]["nodes"]["model.project.ineligible"] = {
        **document["manifest"]["nodes"][MODEL],
        "alias": "ineligible",
        "unique_id": "model.project.ineligible",
    }
    for kind in ("unique", "not_null"):
        document["manifest"]["nodes"][kind + "_table"] = {
            **document["manifest"]["nodes"][kind],
            "unique_id": kind + "_table",
            "depends_on": {"nodes": ["model.project.tablemart"]},
        }
    # Eligible like fct_orders: every mart is a lake table with sealed copies.
    document["manifest"]["nodes"]["model.project.tablemart"] = {
        **document["manifest"]["nodes"][MODEL],
        "alias": "tablemart",
        "unique_id": "model.project.tablemart",
        "config": {"materialized": "table", "contract": {"enforced": True}},
    }
    source = replace(source, evidence=json.dumps(document).encode())
    invocation = (
        published[0]
        .confirm_prune_locks()
        .execute("select id::text from run where job='sync' and status='running'")
        .fetchone()
    )
    assert invocation is not None
    script = r'''
import json, os, subprocess, sys
from pathlib import Path
python = sys.executable
prefix = ['/usr/bin/setpriv', '--clear-groups', '--inh-caps=-all',
          '--ambient-caps=-all', '--bounding-set=-all']
source = json.loads(SOURCE)
def step(code, *args, uid=1000, gid=1000, **kwargs):
    return subprocess.run(prefix+['--reuid='+str(uid),'--regid='+str(gid),'--',
                                  python,'-c',code,*args],check=True,**kwargs)
# A store from before the marts root lost group write: its builder (1000), the
# step identity, owned the root and left legacy folders, loose files and an
# exhausted ACL in it. Store setup removes them (#281) rather than repairing
# their modes, so nothing a step wrote there survives for a sync to reach.
setup = r"""
import json, os, struct
from pathlib import Path
root = Path('/tmp/published')
root.mkdir(mode=0o2770)
root.chmod(0o2770)
def acl(entries):
    return struct.pack('<I',2)+b''.join(struct.pack('<HHI',*e) for e in entries)
undefined = 0xffffffff
base = [(1,7,undefined),(4,7,undefined),(32,0,undefined)]
os.setxattr(root,'system.posix_acl_default',acl(base))
os.setxattr(root,'system.posix_acl_access',acl(
    [base[0],(2,0,2000),base[1],(16,7,undefined),base[2]]))
legacy = root/'legacy_builder'
legacy.mkdir(mode=0o775)
legacy.chmod(0o775)
(legacy/'private.parquet').write_bytes(b'private')
(legacy/'private.parquet').chmod(0o664)
(root/'locked').mkdir(mode=0)
(root/'loose.parquet').write_bytes(b'private')
(root/'loose.parquet').chmod(0o664)
full = root/'full_acl'
full.mkdir(mode=0o775)
def fill(count, target=full, attribute="system.posix_acl_access", other=5):
    entries = [(1,7,undefined), *[(2,4,20000+i) for i in range(count)],
               (4,7,undefined),(16,7,undefined),(32,other,undefined)]
    try:
        os.setxattr(target,attribute,acl(entries))
        return True
    except OSError as error:
        import errno
        assert error.errno in (errno.ENOSPC,errno.E2BIG,errno.ERANGE)
        return False
high = 1
while fill(high):
    high *= 2
low = high//2
while high-low > 1:
    middle = (low+high)//2
    if fill(middle): low = middle
    else: high = middle
assert low and fill(low)

"""
from metrics_book_runner.identity import worker_command
step(setup)
os.environ['MARTS_URI']='file:///tmp/published'
from metrics_book_runner.identity import secure_shared_stores
secure_shared_stores()
assert Path('/tmp/published').stat().st_mode & 0o7777 == 0o2750
STEP_ENTRIES = ('full_acl', 'legacy_builder', 'locked', 'loose.parquet')
for name in STEP_ENTRIES:
    assert not os.path.lexists(Path('/tmp/published')/name), name
# A step entry setup could not remove stays the step's and open, with an
# exhausted ACL: the step child's own close must still shut it by mode.
# Only the root's owner (1001) may create in it; root here has CAP_CHOWN alone,
# and searches the root through its group (1000) to hand the entry to the step.
leftover = Path('/tmp/published/leftover_builder')
step("from pathlib import Path; p=Path('/tmp/published/leftover_builder'); "
     "p.mkdir(); (p/'private.parquet').write_bytes(b'private')", uid=1001)
os.setegid(1000)
try:
    for path in (leftover, leftover/'private.parquet'):
        os.chown(path, 1000, 1000)
finally:
    os.setegid(0)
exhaust = r"""
import os, struct, errno
from pathlib import Path
target = Path('/tmp/published/leftover_builder')
target.chmod(0o775)
(target/'private.parquet').chmod(0o664)
undefined = 0xffffffff
def fill(count):
    entries = [(1,7,undefined), *[(2,4,20000+i) for i in range(count)],
               (4,7,undefined),(16,7,undefined),(32,5,undefined)]
    packed = b''.join(struct.pack('<HHI',*e) for e in entries)
    try:
        os.setxattr(target,'system.posix_acl_access',struct.pack('<I',2)+packed)
        return True
    except OSError as error:
        assert error.errno in (errno.ENOSPC,errno.E2BIG,errno.ERANGE)
        return False
high = 1
while fill(high):
    high *= 2
low = high//2
while high-low > 1:
    middle = (low+high)//2
    if fill(middle): low = middle
    else: high = middle
assert low and fill(low)
"""
step(exhaust)
os.setegid(1000)
try:
    assert leftover.stat().st_mode & 0o077 and leftover.stat().st_uid == 1000
finally:
    os.setegid(0)
creator = r"""
import json, os, struct
from pathlib import Path
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
root = Path('/tmp/published')
source = json.loads(SOURCE)
# The lake has its own folder on the build volume, never inside the marts root.
warehouse = DuckdbWarehouse(build_path=Path('/data/build/build.duckdb'), marts=root)
legacy = root/'legacy_supervisor'
legacy.mkdir(mode=0o775)
legacy.chmod(0o775)
(legacy/'private.parquet').write_bytes(b'private')
(legacy/'private.parquet').chmod(0o664)
from metrics_book_runner.warehouses import prepare_sync_inputs
from metrics_book.project import WarehouseConfig
os.environ['MARTS_URI'] = root.as_uri()
crashed = root/'crashed'
crashed.mkdir(mode=0o775)
(crashed/'.publication.json').write_text('{}')
from metrics_book_runner.warehouses.duckdb import _input_acl
fd = os.open(crashed, os.O_RDONLY)
_input_acl(fd,5)
os.close(fd)
import subprocess
original_run, timeouts = subprocess.run, []
def observed_run(*args, **kwargs):
    if 'timeout' in kwargs:
        timeouts.append(kwargs['timeout'])
    return original_run(*args, **kwargs)
subprocess.run = observed_run
prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))
prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))
assert timeouts[0] == timeouts[1] == 60+len(list(root.iterdir()))
for name in ('full_acl', 'legacy_builder', 'locked', 'loose.parquet'):
    assert not os.path.lexists(root/name), name
# The step child closed its leftover by mode, since its ACL had no room.
assert (root/'leftover_builder').stat().st_mode & 0o077 == 0
# A build makes no per-run marts folder: only publish creates the generation.
warehouse.dbt_environment(source['run_id'])
assert not (root / source['run_id']).exists()
# Whatever the worker creates in the root inherits a closed uid 1003 entry.
os.umask(0o022)
inherited = root/'default_acl_probe'
os.close(os.open(inherited, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666))
assert inherited.stat().st_mode & 0o777 == 0o640
raw = os.getxattr(inherited,'system.posix_acl_access')
entries = set(struct.iter_unpack('<HHI', raw[4:]))
assert (2,0,1003) in entries and (32,0,0xffffffff) in entries
"""
created = subprocess.run(worker_command([python,'-c',creator]),capture_output=True)
assert created.returncode == 0, created.stderr
assert b'sync_inputs_closed count=1' in created.stderr
owner = Path('/tmp/published').stat()
assert (owner.st_uid, owner.st_gid) == (1001, 1000)
# The marts are a real lake generation: lake_prepare, a uid 1000 write of each
# mart into the lake, lake_maintain. Eligible fct_orders and tablemart, and an
# ineligible mart with no key tests.
lake = LAKE_BUILD
tables = BUILT_TABLES
built = lake + r"""
from pathlib import Path
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
store = DuckdbWarehouse(build_path=Path('/data/build/build.duckdb'),
                        marts=Path('/tmp/published'))
lake_build(store, json.loads(sys.argv[1]))
"""
subprocess.run(worker_command([python,'-c','import json, sys\n'+built,tables]),
               check=True)
# A hostile build step: it may write the build volume and its own lake files,
# but it cannot create, link or set anything in the marts root.
writer = r"""
import errno, os, sys
from pathlib import Path
import duckdb
root = Path('/tmp/published')
for action in (lambda: (root/'unpublished').mkdir(),
               lambda: (root/'unpublished.parquet').write_bytes(b'private'),
               lambda: os.link('/tmp/hostile', root/'linked'),
               lambda: os.rename('/tmp/hostile', root/'renamed')):
    Path('/tmp/hostile').write_bytes(b'private')
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError('builder wrote the marts root')
Path('/tmp/hostile').unlink()
# The root has no group write, so a user attribute is refused for want of write.
try:
    os.setxattr(root,'user.fill',b'x')
except PermissionError as error:
    assert error.errno == errno.EACCES, error
else:
    raise AssertionError('builder wrote a root attribute')
with duckdb.connect('/data/build/build.duckdb') as c:
    c.execute('create table private as select 42')
(lake_file,) = [p for p in Path('/data/build/lake/data').rglob('*.parquet')
                if 'fct_orders' in p.parts]
assert lake_file.stat().st_uid == 1000 and lake_file.read_bytes()[:4] == b'PAR1'
# The step lets its build group write the file a mapping will change later.
lake_file.chmod(0o664)
print(lake_file, flush=True)
"""
lake_file = step(writer, stdout=subprocess.PIPE, text=True).stdout.strip()
assert lake_file.startswith('/data/build/lake/data/'), lake_file
# Production publishes as the supervisor with the capabilities the jobs image
# gives it, copying files the builder (1000) owns out of the lake.
publisher = lake + r"""
import json, os, stat, struct
from pathlib import Path
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
assert os.getuid() == 1001 and os.getgid() == 1000
root = Path('/tmp/published')
source = json.loads(SOURCE)
run = root / source['run_id']
manifest = json.loads(source['evidence'])['manifest']
models = ('model.project.fct_orders', 'model.project.ineligible',
          'model.project.tablemart')
warehouse = DuckdbWarehouse(build_path=Path('/data/build/build.duckdb'), marts=root)
def sync_entry(path):
    try:
        raw = os.getxattr(path,'system.posix_acl_access',follow_symlinks=False)
    except OSError:
        return None
    return next((bits for tag,bits,uid in struct.iter_unpack('<HHI',raw[4:])
                 if (tag,uid) == (2,1003)), None)
# Exact ACL writes must still pass with the root's attribute space exhausted.
for n in range(10000):
    try: os.setxattr(root,'user.fill'+str(n),b'x'*1024)
    except OSError as error:
        import errno
        assert error.errno in (errno.ENOSPC,errno.E2BIG)
        break
else: raise AssertionError('root xattrs did not fill')
before = {p: p.stat().st_mode & 0o077 for p in (root,warehouse.build_path)}
warehouse.check_serving()
assert not run.exists()
from metrics_book_runner.warehouses import WarehouseError
# A failed first publish installs the generation but leaves the sync uid out.
def refused_publish(target):
    blocked = warehouse.anfra_config/target
    blocked.mkdir()
    try:
        warehouse.publish(source['run_id'], manifest=manifest, export_models=models)
    except (OSError, WarehouseError):
        pass
    else:
        raise AssertionError('planted serving directory did not refuse publish')
    entries = struct.iter_unpack('<HHI',os.getxattr(run,'system.posix_acl_access')[4:])
    assert (2,0,1003) in entries
    blocked.rmdir()
refused_publish('serve-'+source['run_id']+'.duckdb')
# A revoke that cannot be written is reported beside the refusal, never hidden.
blocked = warehouse.anfra_config/('serve-'+source['run_id']+'.duckdb')
blocked.mkdir()
original_acl = os.getxattr(run,'system.posix_acl_access')
def fill_revoke(count):
    undefined=0xffffffff
    entries=[(1,7,undefined),*( (2,0,5000+i) for i in range(count)),
             (4,7,undefined),(16,7,undefined),(32,0,undefined)]
    try:
        os.setxattr(run,'system.posix_acl_access',struct.pack('<I',2)+
                    b''.join(struct.pack('<HHI',*e) for e in entries))
        return True
    except OSError as error:
        import errno
        assert error.errno in (errno.ENOSPC,errno.E2BIG,errno.ERANGE)
        return False
high=1
while fill_revoke(high): high*=2
low=high//2
while high-low>1:
    middle=(high+low)//2
    if fill_revoke(middle): low=middle
    else: high=middle
assert low and fill_revoke(low)
os.environ['MB_SYNC_ENABLED']='1'
try:
    warehouse.publish(source['run_id'],manifest=manifest, export_models=models)
except WarehouseError as error:
    assert str(error).startswith('unsafe serving file:'), str(error)
    assert 'export_revoke_failed (WarehouseError)' in str(error), str(error)
else:
    raise AssertionError('unsafe catalog accepted')
finally:
    os.setxattr(run,'system.posix_acl_access',original_acl)
    os.environ.pop('MB_SYNC_ENABLED')
    blocked.rmdir()
assert sync_entry(run) == 0
refused_publish('data_sources.yml')
stale = warehouse.anfra_config/'serve-44444444-4444-4444-4444-444444444444.duckdb'
stale.mkdir()
retirement = warehouse.anfra_config/'retired.json'
retirement.write_text(json.dumps({'44444444-4444-4444-4444-444444444444':0}))
retirement.chmod(0o640)
try:
    warehouse.publish(source['run_id'], manifest=manifest, export_models=models)
except WarehouseError as error:
    assert str(error).startswith('publish_served:')
else:
    raise AssertionError('retention did not refuse the planted catalog')
assert (2,5,1003) in struct.iter_unpack(
    '<HHI',os.getxattr(run,'system.posix_acl_access')[4:])
stale.rmdir()
warehouse.publish(source['run_id'], manifest=manifest, export_models=models)
served = warehouse.anfra_config/'served.json'
saved_history = served.with_suffix('.saved')
served.rename(saved_history)
from metrics_book_runner.warehouses import prepare_sync_inputs
from metrics_book.project import WarehouseConfig
os.environ['MARTS_URI'] = root.as_uri()
prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))
assert (2,5,1003) in struct.iter_unpack(
    '<HHI',os.getxattr(run,'system.posix_acl_access')[4:])
saved_history.rename(served)

catalog = warehouse.anfra_config/('serve-'+source['run_id']+'.duckdb')
saved = catalog.with_suffix('.saved')
catalog.rename(saved)
catalog.mkdir()
try:
    warehouse.publish(source['run_id'], manifest=manifest, export_models=models)
except WarehouseError:
    pass
else:
    raise AssertionError('republish did not refuse the planted catalog')
assert (2,5,1003) in struct.iter_unpack(
    '<HHI',os.getxattr(run,'system.posix_acl_access')[4:])
catalog.rmdir()
saved.rename(catalog)
from uuid import uuid4
for _ in range(3):
    newer = str(uuid4())
    lake_build(warehouse, json.loads(sys.argv[1]))
    warehouse.publish(newer, manifest=manifest, export_models=models)
assert source['run_id'] not in warehouse._served()
prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))
assert (2,5,1003) in struct.iter_unpack(
    '<HHI',os.getxattr(run,'system.posix_acl_access')[4:])
# The sealed layout: every inode the worker's, the sync uid named on exactly
# the generation folder, its two records and the exported marts' folders and
# copies; never the catalog copy, the tables of every mart or a mart no sync reads.
assert sorted(os.listdir(run)) == ['.empty.parquet', '.lake.ducklake', '.marts.json',
    '.publication.json', '.serve', 'fct_orders', 'ineligible', 'tablemart']
assert sorted(json.loads((run/'.publication.json').read_bytes())['exports']) == [
    'fct_orders', 'tablemart']
expected = {run: (0o2750, 5), run/'.lake.ducklake': (0o600, None),
            run/'.marts.json': (0o644, 4), run/'.publication.json': (0o644, 4),
            run/'.serve': (0o2750, None), run/'.serve/serve.duckdb': (0o640, None),
            run/'.empty.parquet': (0o640, None)}
for mart, granted in (('fct_orders',True),('ineligible',False),('tablemart',True)):
    assert [p.name for p in (run/mart).iterdir()] == ['0.parquet']
    expected[run/mart] = (0o2750, 5 if granted else None)
    expected[run/mart/'0.parquet'] = (0o640, 4 if granted else None)
for path, (mode, entry) in expected.items():
    info = path.lstat()
    assert stat.S_IMODE(info.st_mode) == mode, (path, oct(info.st_mode))
    assert (info.st_uid, info.st_gid) == (1001, 1000), path
    assert stat.S_ISDIR(info.st_mode) or info.st_nlink == 1, path
    found = sync_entry(path)
    assert found in ((entry,) if entry else (None, 0)), (path, found)
assert all(p.stat().st_mode & 0o077 == mode for p,mode in before.items())
assert root.stat().st_mode & 0o7777 == 0o2750
"""
mapped = r"""
import mmap, sys
from pathlib import Path
p=Path(sys.argv[1])
with p.open('r+b') as f, mmap.mmap(f.fileno(),0) as shared:
    shared[0:4]=shared[0:4]
    print(p.stat().st_ino,flush=True)
    sys.stdin.read(1)
    shared[:]=bytes(len(shared))
    shared.flush()
    print('changed',flush=True)
"""
# Another uid in the build group holds a writable shared mapping of the lake
# file publish copies; publish refuses only a live uid 1000 process.
holder=subprocess.Popen(prefix+['--reuid=1004','--regid=1000','--',python,'-c',
    mapped,lake_file],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
old_inode=int(holder.stdout.readline())
publisher += "\npublished=run/'fct_orders'/'0.parquet'\n" + (
    "assert published.stat().st_uid==1001 and published.stat().st_nlink==1\n"
    "assert not published.stat().st_mode & 0o022\n"
    f"assert published.stat().st_ino!={old_inode}\n")
subprocess.run(worker_command([python,'-c','import json, sys\n'+publisher,tables]),
               check=True)
reader = r"""
import hashlib, json, os, sys
from pathlib import Path
from decimal import Decimal
from uuid import uuid4
import psycopg
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.export import PublishedInput, ReadLease
assert os.getuid()==1003 and os.getgid()==1003 and not os.getgroups()
source = json.loads(SOURCE)
source['evidence'] = source['evidence'].encode()
source['columns'] = tuple(source['columns'])
source['primary_key'] = tuple(source['primary_key'])
source = PublishedInput(**source)
root = Path('/tmp/published')
run = root/source.run_id
path = run/'fct_orders'/'0.parquet'
build = Path('/data/build')
lake_file = Path(sys.argv[3])
assert path.read_bytes()[:4]==b'PAR1'
# Phase 10 keeps the serving catalogs and anfra's manifest in anfra_config.
config = Path('/tmp/anfra_config')
catalog = config/('serve-'+source.run_id+'.duckdb')
with psycopg.connect(URL, autocommit=True) as app:
    app.execute('set session authorization sync_grant_consumer')
    fields = tuple('orders.'+c for c in source.columns)
    request = str(uuid4())
    app.execute("select sync_admit('orders',%s,%s,%s,%s,%s,10,1000,1,1,%s)",
                (source.run_id, INVOCATION, 'b'*64, int(sys.argv[1]),
                 sys.argv[2], request))
    app.execute('reset session authorization')
    app.execute('set session authorization api_rw')
    app.execute("select sync_decide(%s,true,'example/repository','main',%s,%s,%s,"
                "'sync_orders',%s,'https://recipient.example.com',%s,90,'{}')",
                (request,source.git_sha,'b'*64,'b'*64,list(fields),
                 hashlib.sha256(source.evidence).hexdigest()))
    app.execute('reset session authorization')
    app.execute('set session authorization sync_grant_consumer')
    grant = ReadLease.poll(app, request, source, fields)
    warehouse = DuckdbWarehouse(build_path=build/'build.duckdb', marts=root)
    with warehouse.read_published(source, grant) as published:
        print('opened',flush=True)
        sys.stdin.read(1)
        rows = list(published.batches())
        assert rows[0].rows[0][1] == Decimal('1.2345')
        assert published.handoff(rows) == rows
# Exactly what a sync reads: the generation folder, its records, and the
# exported marts' folders and copies.
assert sorted(os.listdir(run)) == ['.empty.parquet', '.lake.ducklake', '.marts.json',
    '.publication.json', '.serve', 'fct_orders', 'ineligible', 'tablemart']
assert json.loads((run/'.marts.json').read_bytes()) == [
    'fct_orders', 'ineligible', 'tablemart']
assert sorted(json.loads((run/'.publication.json').read_bytes())['exports']) == [
    'fct_orders', 'tablemart']
for mart in ('fct_orders', 'tablemart'):
    assert os.listdir(run/mart) == ['0.parquet']
    assert (run/mart/'0.parquet').read_bytes()[:4] == b'PAR1'
# The step's old entries are gone: store setup removed them, so a sync finds
# no such name, and the lexists checks above proved it.
for action in (lambda: (root/'legacy_builder/private.parquet').read_bytes(),
               lambda: os.listdir(root/'locked'),
               lambda: os.listdir(root/'full_acl'),
               lambda: (root/'loose.parquet').read_bytes(),
               lambda: os.listdir(root/'legacy_builder')):
    try:
        action()
    except FileNotFoundError:
        continue
    raise AssertionError('sync reached a removed step entry')
for action in (lambda: (root/'default_acl_probe').read_bytes(),
               lambda: (root/'legacy_supervisor/private.parquet').read_bytes(),
               lambda: os.listdir(root/'crashed'),
               lambda: (root/'crashed/.publication.json').read_bytes(),
               lambda: os.listdir(root/'legacy_supervisor'),
               lambda: os.listdir(root/'leftover_builder'),
               lambda: (root/'leftover_builder/private.parquet').read_bytes(),
               lambda: (root/'new').touch(),
               # The lake and the build file are the builder's, never the sync's.
               lambda: os.listdir(build),
               lambda: lake_file.read_bytes(),
               lambda: (build/'lake'/'lake.ducklake').read_bytes(),
               lambda: (build/'build.duckdb').read_bytes(),
               # The generation's catalog copy is the worker's alone.
               lambda: (run/'.lake.ducklake').read_bytes(),
               # Every mart is in the tables, the ones no sync may read too.
               lambda: os.listdir(run/'.serve'),
               lambda: (run/'.serve'/'serve.duckdb').read_bytes(),
               lambda: (run/'.publication.json').open('ab'),
               lambda: (run/'.publication.json').unlink(),
               lambda: (run/'.marts.json').open('ab'),
               lambda: path.open('ab'), lambda: path.unlink(),
               lambda: (path.parent/'new').touch(),
               lambda: (run/'new').touch(),
               lambda: path.parent.rename(run/'replaced'),
               lambda: path.parent.rename('/tmp/replaced'),
               lambda: run.rename(root/'replaced'),
               lambda: os.listdir(run/'ineligible'),
               lambda: (run/'ineligible'/'0.parquet').read_bytes(),
               lambda: os.listdir(config),
               lambda: catalog.read_bytes(),
               lambda: (config/'data_sources.yml').read_bytes()):
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError('sync exceeded published input permissions')
"""

reading=subprocess.Popen(prefix+['--reuid=1003','--regid=1003','--',python,'-c',
    reader,'0','read',lake_file],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
assert reading.stdout.readline().strip()=='opened'
holder.stdin.write('x'); holder.stdin.flush()
assert holder.stdout.readline().strip()=='changed' and holder.wait(timeout=10)==0
reading.stdin.write('x'); reading.stdin.flush()
assert reading.wait(timeout=30)==0
# anfra's uid and gid still read the catalog and the manifest it names.
catalog = '/tmp/anfra_config/serve-'+source['run_id']+'.duckdb'
anfra = ("from pathlib import Path; Path("+repr(catalog)+").read_bytes(); "
         "Path('/tmp/anfra_config/data_sources.yml').read_bytes(); "
         "import duckdb; from decimal import Decimal; "
         "c=duckdb.connect("+repr(catalog)+",read_only=True); "
         "assert c.execute('select amount from marts.fct_orders').fetchone()"
         "==(Decimal('1.2345'),); c.close()")
step(anfra)

generation = '/tmp/published/'+source['run_id']
def set_mode(folder, mode):
    # A broken seal: the mode, and the group's entries of the folder's ACL with it.
    step("""
import os, struct, sys
path, mode = sys.argv[1], int(sys.argv[2])
os.chmod(path, mode)
raw = os.getxattr(path, 'system.posix_acl_access')
group = (mode >> 3) & 7
entries = [(tag, group if tag in (4, 16) else bits, uid)
           for tag, bits, uid in struct.iter_unpack('<HHI', raw[4:])]
os.setxattr(path, 'system.posix_acl_access', raw[:4] + b''.join(
    struct.pack('<HHI', *entry) for entry in entries))
assert os.stat(path).st_mode & 0o7777 == mode
""", generation+folder, str(mode), uid=1001)
sealed = r"""
import errno, os, sys
from pathlib import Path
run = Path(sys.argv[1]); root = run.parent
p = run/'fct_orders'/'0.parquet'
for action in (lambda: os.open(p,os.O_RDWR),
               lambda: os.open(p,os.O_WRONLY),
               lambda: os.truncate(p,0),
               lambda: p.rename(p.with_suffix('.saved')),
               lambda: p.unlink(),
               lambda: os.open(run/'.lake.ducklake',os.O_RDONLY),
               lambda: (root/'unpublished').mkdir()):
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError('builder changed a published inode')
# Only the owner sets an ACL: the builder cannot open a sealed inode to itself.
for target in (run, run/'fct_orders', p, run/'.publication.json', root):
    acl = os.getxattr(target, 'system.posix_acl_access')
    try:
        os.setxattr(target, 'system.posix_acl_access', acl)
    except PermissionError as error:
        assert error.errno == errno.EPERM, error
    else:
        raise AssertionError('builder changed supervisor ACL')
"""
step(sealed, generation)
# The checks below hold even if the seal is gone, so open the folder to reach them.
set_mode('/fct_orders', 0o2770)
attack = ("import os; from pathlib import Path; p=Path('/tmp/published')/"
          +repr(source['run_id'])+"/'fct_orders'/'0.parquet'; stamp=p.stat(); "
          "p.rename(p.with_suffix('.saved')); "
          "p.write_bytes(p.with_suffix('.saved').read_bytes()); "
          "from metrics_book_runner.warehouses.duckdb import _input_acl; "
          "fd=os.open(p,os.O_RDONLY); _input_acl(fd,4); os.close(fd); p.chmod(0o640); "
          "os.utime(p,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))")
step(attack)
set_mode('/fct_orders', 0o2750)
refusal = reader[:reader.index('    with warehouse.read_published')] + r"""
    from metrics_book_runner.warehouses import WarehouseError
    try:
        with warehouse.read_published(source, grant):
            raise AssertionError('step-written bytes accepted')
    except WarehouseError as error:
        assert str(error) == 'export_changed', str(error)
"""
step(refusal,'1','preview',lake_file,uid=1003,gid=1003)

# Put the supervisor's Parquet back first, so only the marker owner check can refuse.
set_mode('', 0o2770)
set_mode('/fct_orders', 0o2770)
forgery = ("import json,os; from pathlib import Path; "
           "from metrics_book_runner.warehouses.duckdb import _input_acl; "
           "p=Path('/tmp/published')/"+repr(source['run_id'])+"; "
           "q=p/'fct_orders'/'0.parquet'; q.with_suffix('.saved').replace(q); "
           "assert q.stat().st_uid==1001; "
           "m=p/'.publication.json'; data=m.read_bytes(); "
           "m.unlink(); m.write_bytes(data); m.chmod(0o644); "
           "f=os.open(m,os.O_RDONLY); _input_acl(f,4); os.close(f)")
step(forgery)
set_mode('/fct_orders', 0o2750)
set_mode('', 0o2750)
step(refusal,'2','preview',lake_file,uid=1003,gid=1003)


target = '/tmp/published/'+source['run_id']+'/fct_orders/0.parquet'
renderer = "from pathlib import Path; Path("+repr(target)+").read_bytes()"
probe=subprocess.run(prefix+['--reuid=1002','--regid=1002','--',python,'-c',renderer],capture_output=True)
assert probe.returncode!=0 and b'PermissionError' in probe.stderr
print('published-input-permissions-pass')
'''
    payload = {
        "run_id": source.run_id,
        "git_sha": source.git_sha,
        "model_id": source.model_id,
        "columns": source.columns,
        "primary_key": source.primary_key,
        "evidence": source.evidence.decode(),
    }
    name = container_name() + "_published_inputs"
    # The default network is needed: the reader stage reaches Postgres through
    # the operator relay on the host, which no other network mode allows.
    with local_operator_endpoint(database, testkit_host_address) as port:
        script = script.replace("SOURCE", repr(json.dumps(payload)))
        script = script.replace(
            "URL",
            repr(
                database.url("postgres")
                .replace("127.0.0.1", "host.docker.internal")
                .replace(str(database.port), str(port))
            ),
        )
        script = script.replace("INVOCATION", repr(str(invocation[0])))
        script = script.replace(
            "BUILT_TABLES",
            repr(
                json.dumps(
                    dict.fromkeys(
                        ("fct_orders", "ineligible", "tablemart"), EVIDENCE_ROWS
                    )
                )
            ),
        )
        script = script.replace("LAKE_BUILD", repr(LAKE_BUILD))
        try:
            output = docker(
                "run",
                "--name=" + name,
                *WORKER_OPTIONS,
                ADD_HOST,
                "--entrypoint=/app/.venv/bin/python",
                uid_image,
                "-c",
                script,
                # Four lake builds and nine publishes, well past the 60 s CLI
                # deadline on a loaded machine.
                timeout=600,
            )
            assert output == "published-input-permissions-pass"
        finally:
            docker("rm", "--force", name)


def test_actual_dbt_build_and_recorded_publish(
    runs: Runs, database: Database, consumer: records.Connection
) -> None:

    from metrics_book_runner import artifacts
    from metrics_book_runner.jobs import publish, transform

    selected_columns = (*COLUMNS[:3], "occurred_at", COLUMNS[-1])
    context = runs.start("chain")
    root = context.project.root / "transform"
    (root / "models/marts/fct_orders.sql").write_text(
        "select 'o1'::text as order_id, 1.2345::decimal(18,4) as amount, "
        "date '2026-11-10' as day, "
        "timestamptz '2026-11-10 12:13:14+00' as occurred_at, "
        "time '12:13:14.123456' as local_time, "
        "1.2345::decimal(18,4) as net_sales_excl_vat_eur"
    )
    columns: list[dict[str, object]] = [
        {"name": name, "data_type": kind}
        for name, kind in zip(
            (*selected_columns, "net_sales_excl_vat_eur"),
            (
                "text",
                "decimal(18,4)",
                "date",
                "timestamp with time zone",
                "time",
                "decimal(18,4)",
            ),
            strict=True,
        )
    ]
    columns[0]["data_tests"] = ["unique", "not_null"]
    (root / "models/marts/marts.yml").write_text(
        yaml.safe_dump(
            {
                "version": 2,
                "models": [
                    {
                        "name": "fct_orders",
                        "config": {"contract": {"enforced": True}},
                        "columns": columns,
                    }
                ],
            }
        )
    )
    transform.run(context)
    # The job captures what the project's syncs read, so this one must name the mart.
    context.project = replace(
        context.project,
        syncs=(
            SyncDefinition(
                "orders",
                "data@example.com",
                "sync@example.com",
                "model.runner_fixture.fct_orders",
                {},
                ("order_id",),
                SyncDestination("example", "https://recipient.example.com", ()),
                "manual",
                SyncLimits(),
            ),
        ),
    )
    publish.run(context)
    source = PublishedInput(
        context.run_id,
        context.git_sha,
        "model.runner_fixture.fct_orders",
        selected_columns,
        ("order_id",),
        artifacts.read_file(
            Path.from_uri(context.build_artifacts_uri) / f"{context.run_id}.json"
        ),
    )
    records.start_run(
        context.connection, job="sync", trigger="manual", git_sha=context.git_sha
    )
    grant = lease(database, consumer, source)
    with context.warehouse.read_published(source, grant) as reader:
        batches = list(reader.batches())
        assert batches[0].rows[0][:3] == ("o1", Decimal("1.2345"), date(2026, 11, 10))
        assert reader.handoff(batches) == batches


@pytest.mark.parametrize("preflight", (1, 6))
def test_native_deadline_releases_input_while_context_is_open(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    preflight: int,
) -> None:
    warehouse, source = published
    # Only setup, the optional first wait and the read must finish before expiry.
    grant = lease(database, consumer, source, seconds=4)
    with warehouse.read_published(source, grant, preflight_seconds=preflight) as reader:
        if preflight == 6:
            time.sleep(1.1)
        list(reader.batches())
        rotate(warehouse, source)
        time.sleep(1.1)
        expire(grant)
        assert source.run_id in warehouse.prune_published().removed
        with pytest.raises(WarehouseError):
            reader.handoff("must not reach load")


def replace_sealed_rows(
    warehouse: DuckdbWarehouse,
    source: PublishedInput,
    query: str,
    types: dict[str, str] | None = None,
) -> None:
    """Swaps the sealed copy for a lake build of query and records its digest
    and column types, so the publication's integrity checks still pass and only
    the guard under test can refuse the rows."""
    built_lake(warehouse, {"fct_orders": query})
    content = lake_file(warehouse).read_bytes()
    parquet = sealed_file(warehouse, source.run_id)
    parquet.unlink()
    parquet.write_bytes(content)
    parquet.chmod(0o640)
    marker = warehouse.marts / source.run_id / ".publication.json"
    document = json.loads(marker.read_bytes())
    with parquet.open("rb") as stream:
        document["files"]["fct_orders"][0].update(file_fingerprint(stream.fileno()))
    for column in document["schema"]["fct_orders"]:
        column["type"] = (types or {}).get(column["name"], column["type"])
    marker.write_text(json.dumps(document))


def test_native_projection_refuses_oversized_values(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    # Keep publication integrity valid to exercise the native size guard.
    replace_sealed_rows(
        warehouse,
        source,
        "select repeat('o',300000) as order_id,1.2345::decimal(18,4) amount, "
        "date '2026-11-10' as day,timestamptz '2026-11-10 12:13:14+00' as at, "
        "time '12:13:14.123456' local_time",
    )
    grant = lease(database, consumer, source)
    with (
        warehouse.read_published(source, grant) as reader,
        pytest.raises(WarehouseError, match="export_bounds"),
    ):
        list(reader.batches())


def test_prune_excludes_new_lease_acquisition(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    rotate(warehouse, source)
    with psycopg.connect(database.url("jobs_rw")) as jobs:
        invocation = jobs.execute("select id from run where job='sync'").fetchone()
        assert invocation is not None
    with warehouse.generation_prune(source.run_id) as allowed:
        assert allowed
        with pytest.raises(psycopg.errors.LockNotAvailable):
            consumer.execute(
                "select sync_admit('orders',%s,%s,%s,0,'read',10,1000,1,1,%s)",
                (source.run_id, invocation[0], DIGEST, str(uuid4())),
            )
        assert source.run_id in warehouse.prune_published().removed
    grant = lease(database, consumer, source)
    with pytest.raises(WarehouseError), warehouse.read_published(source, grant):
        pytest.fail("pruned source reopened after acquisition")


def test_publication_marker_stays_bound_to_manifest(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    path = warehouse.marts / source.run_id / ".publication.json"
    marker = json.loads(path.read_bytes())
    marker["manifest_digest"] = "0" * 64
    path.write_text(json.dumps(marker))
    with pytest.raises(WarehouseError), warehouse.read_published(source, grant):
        pytest.fail("mismatched native publication accepted")


def test_non_regular_publication_metadata_refused(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    metadata = warehouse.marts / source.run_id / ".marts.json"
    metadata.unlink()
    os.mkfifo(metadata)
    with pytest.raises(WarehouseError), warehouse.read_published(source, grant):
        pytest.fail("FIFO publication metadata accepted")


def test_handoff_after_exit_refused(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        rows = list(reader.batches())
    with pytest.raises(WarehouseError, match="export_unavailable"):
        reader.handoff(rows)


def test_confirm_errors_are_warehouse_errors(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    with warehouse.read_published(source, grant) as reader:
        list(reader.batches())
        sealed_file(warehouse, source.run_id).unlink()
        with pytest.raises(WarehouseError):
            reader.handoff("no sends")


@pytest.mark.parametrize("preflight", (0, 121))
def test_preflight_bounds(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    preflight: int,
) -> None:
    warehouse, source = published
    with (
        pytest.raises(WarehouseError, match="export_bounds"),
        warehouse.read_published(
            source, lease(database, consumer, source), preflight_seconds=preflight
        ),
    ):
        pytest.fail("invalid preflight accepted")


@pytest.mark.parametrize("attack", ("reuse", "fields"))
def test_lease_reuse_and_poll_fields_refused(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
    attack: str,
) -> None:
    warehouse, source = published
    grant = lease(database, consumer, source)
    if attack == "fields":
        # The admitted tuple remains caller-owned; poll cannot substitute fields.
        with psycopg.connect(database.url("api_rw")) as api:
            request = api.execute(
                "select request_id::text from sync_grant where id=%s", (grant.grant_id,)
            ).fetchone()
        assert request is not None
        with pytest.raises(WarehouseError):
            ReadLease.poll(consumer, str(request[0]), source, ("orders.other",))
        return
    with warehouse.read_published(source, grant) as reader:
        assert list(reader.batches())
        with pytest.raises(WarehouseError):
            grant.start(source)


def test_float_input_refused(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    # Keep publication integrity valid to exercise scalar refusal.
    replace_sealed_rows(
        warehouse,
        source,
        f"select * replace (amount::double as amount) from ({EVIDENCE_ROWS})",
        {"amount": "DOUBLE"},
    )
    with (
        warehouse.read_published(source, lease(database, consumer, source)) as reader,
        pytest.raises(WarehouseError, match="export_type"),
    ):
        list(reader.batches())


@pytest.mark.parametrize("dry_run", (False, True))
def test_generation_prune_precedes_build_prerequisites(
    published: PublishedFixture,
    tmp_path: Path,
    database: Database,
    consumer: records.Connection,
    dry_run: bool,
) -> None:

    from metrics_book_runner.jobs import prune

    warehouse, source = published
    rotate(warehouse, source)
    connection = warehouse.confirm_prune_locks()
    context = JobContext(
        connection=connection,
        run_id=warehouse._run_id,
        project=load_project(write_project(tmp_path / "project")),
        warehouse=warehouse,
        git_sha=SHA,
        args={"dry_run": dry_run},
        secret_values=(),
    )
    live = context.build_artifacts_uri
    context.build_artifacts_uri += "/scratch"
    with pytest.raises(prune.PruneError, match="prune_benchmark"):
        prune.run(context)
    assert source.run_id in warehouse.prune_published(dry_run=True).removed
    context.build_artifacts_uri = live
    grant = lease(database, consumer, source)
    with pytest.raises(prune.PruneError, match="prune_missing_build"):
        prune.run(context)
    # A lease conflict is recorded in a real run too, not only in a dry run.
    detail = connection.execute(
        "select detail from run_step where run_id=%s "
        "and name='prune published generations'",
        (context.run_id,),
    ).fetchone()
    assert detail is not None and source.run_id in detail[0]["leased_run_ids"]
    grant.start(source)
    grant.release()
    with pytest.raises(prune.PruneError, match="prune_missing_build"):
        prune.run(context)
    if dry_run:
        detail = connection.execute(
            "select detail from run_step where run_id=%s "
            "and name='prune published generations' order by id desc limit 1",
            (context.run_id,),
        ).fetchone()
        assert detail is not None and source.run_id in detail[0]["run_ids"]
        assert source.run_id in warehouse.prune_published().removed
    else:
        assert source.run_id not in warehouse.prune_published().removed


def test_published_generation_manifest_is_immutable(
    published: PublishedFixture,
    database: Database,
    consumer: records.Connection,
) -> None:
    warehouse, source = published
    manifest = json.loads(source.evidence)["manifest"]
    del manifest["nodes"]["unique"]
    with pytest.raises(WarehouseError):
        warehouse.publish(source.run_id, export_models=(MODEL,), manifest=manifest)
    with warehouse.read_published(source, lease(database, consumer, source)) as reader:
        rows = list(reader.batches())
        assert rows and reader.handoff(rows) == rows


PG_HBA = REPOSITORY / "stack" / "postgres" / "init" / "pg_hba.conf"


@pytest.mark.parametrize(
    "value",
    ("x" * 253, "x" * 254, "x" * 255, {"model": "x" * 300}, "\n\x1b" * 100),
    ids=("below", "at", "above", "structured", "escaped"),
)
def test_refusal_text_caps_measurement(value: object) -> None:
    refused = WarehouseRefusal(
        "export_protection_required",
        field="run_id",
        value=value,
        rule="The seal must succeed in the publisher's session.",
        suggestion="rebuild plain tables under a new run UUID",
    )
    message = str(refused)
    prefix, suffix = (
        f"{refused.code}: {refused.rule} Measured: ",
        f". {refused.suggestion}",
    )
    assert message.startswith(prefix) and message.endswith(suffix)
    measured = message.removeprefix(prefix).removesuffix(suffix)
    if len(repr(value)) <= 256:
        assert measured == repr(value)
    else:
        assert len(measured) == 256 and measured.endswith("...")
        assert repr(value).startswith(measured.removesuffix("..."))
    assert refused.value is value


def test_seal_refusal_text_keeps_measurement() -> None:
    refused = WarehouseRefusal(
        "export_protection_required",
        field="run_id",
        value={"class": "DatabaseError", "sqlstate": "MB003"},
        rule="The seal must succeed in the publisher's session.",
        suggestion="rebuild plain tables under a new run UUID",
    )
    assert "DatabaseError" in str(refused)
    assert "MB003" in str(refused)


def test_dormant_sync_logins_have_no_host_line() -> None:
    """A login without a line meets the final reject. The sync logins stay refused
    until a reviewed activation adds their lines
    (docs/decisions/reverse_etl_roles.md)."""
    allowed: dict[str, set[str]] = {}
    lines = [line.split() for line in PG_HBA.read_text().splitlines()]
    for fields in lines:
        if len(fields) == 5 and fields[0] == "host" and fields[4] == "scram-sha-256":
            for role in fields[2].split(","):
                allowed.setdefault(role, set()).add(fields[1])
    assert allowed
    for dormant in ("sync_grant_consumer", "sync_result_writer"):
        assert dormant not in allowed, f"{dormant} must meet the final reject"
    assert "all" not in allowed
    assert lines[-2:] == [
        ["local", "all", "all", "reject"],
        ["host", "all", "all", "all", "reject"],
    ]


def test_metadata_write_failure_is_labelled_as_one(
    published: PublishedFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, source = published
    run = built_run(warehouse, source)
    write = duckdb_module.lake_generation.write_file

    def full(parent: int, name: str, data: bytes, mode: int) -> None:
        if name == ".marts.json":
            raise OSError(errno.ENOSPC, "No space left on device")
        write(parent, name, data, mode)

    with monkeypatch.context() as patch:
        patch.setattr(duckdb_module.lake_generation, "write_file", full)
        with pytest.raises(WarehouseError) as refused:
            warehouse.publish(
                run,
                export_models=(MODEL,),
                manifest=json.loads(source.evidence)["manifest"],
            )
    details = json.loads(str(refused.value))
    assert details["code"] == "export_disk_full"
    # The generation's files are written into staging and moved in one rename, so
    # a failed write names the run it belongs to, not one of the files.
    assert details["field"] == run and details["value"] == errno.ENOSPC
    assert "artifact directory" not in str(refused.value)
    assert (
        details["suggestion"] == duckdb_module.RESTART_SUGGESTIONS["export_disk_full"]
    )
    with pytest.raises(WarehouseError) as retried:
        warehouse.publish(
            run,
            export_models=(MODEL,),
            manifest=json.loads(source.evidence)["manifest"],
        )
    assert json.loads(str(retried.value))["code"] == "export_changed"


@pytest.mark.parametrize(
    ("failure", "code"),
    (
        (errno.ENOSPC, "export_disk_full"),
        (errno.EIO, "export_copy_failed"),
    ),
)
def test_metadata_write_failure_without_syncs_can_publish_again(
    published: PublishedFixture,
    monkeypatch: pytest.MonkeyPatch,
    failure: int,
    code: str,
) -> None:
    warehouse, source = published
    run = built_run(warehouse, source)
    manifest = json.loads(source.evidence)["manifest"]
    write = duckdb_module.lake_generation.write_file

    def failing(parent: int, name: str, data: bytes, mode: int) -> None:
        if name == ".marts.json":
            raise OSError(failure, "write failed")
        write(parent, name, data, mode)

    with monkeypatch.context() as patch:
        patch.setattr(duckdb_module.lake_generation, "write_file", failing)
        with pytest.raises(WarehouseError) as refused:
            warehouse.publish(run, manifest=manifest, export_models=())
    details = json.loads(str(refused.value))
    assert details["code"] == code
    assert details["suggestion"] == duckdb_module.COPY_REFUSALS[code][1]
    assert "publish again" in details["suggestion"]
    warehouse.publish(run, manifest=manifest, export_models=())
    assert warehouse.current_run() == run


def test_owner_refusal_leaves_the_publish_resumable(
    published: PublishedFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, source = published
    run = built_run(warehouse, source)
    attempt = warehouse.anfra_config / f"publication-{run}.json"
    manifest = json.loads(source.evidence)["manifest"]
    make = tempfile.mkdtemp
    current_uid = identity.current_uid
    made: list[str] = []

    def staging(*args: Any, **kwargs: Any) -> str:
        made.append(make(*args, **kwargs))
        return made[-1]

    def owner() -> int:
        # The generation is built in staging: the first owner check after it is
        # made sees a folder the worker does not own, before any file lands.
        if len(made) == 1:
            made.append("checked")
            return os.geteuid() + 1
        return int(current_uid())

    with monkeypatch.context() as patched:
        patched.setattr(tempfile, "mkdtemp", staging)
        patched.setattr(identity, "current_uid", owner)
        with pytest.raises(WarehouseError, match="export_changed"):
            warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert not (warehouse.marts / run).exists()
    assert not [p for p in warehouse.marts.iterdir() if p.name.startswith(".publish-")]
    assert duckdb_module.attempt_state(attempt) == duckdb_module.ATTEMPT_COPYING
    warehouse.publish(run, export_models=(MODEL,), manifest=manifest)
    assert warehouse.current_run() == run
