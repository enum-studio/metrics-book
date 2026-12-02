import os
import subprocess
import sys
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from jobs.jobs_support import Runs, served_net_sales
from runner_support import REPOSITORY
from testkit.postgres import Database, container_name

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

if TYPE_CHECKING:
    import psycopg
    from jobs.snapshot_support import Snapshot


def test_container_namespace_includes_worker() -> None:
    worker = os.environ.get("PYTEST_XDIST_WORKER", "main")
    assert container_name().endswith("_" + worker)


@pytest.mark.parametrize("canary_value", [42, 43])
def test_built_snapshot_copies_are_isolated(
    built_runs: Runs,
    canary_value: int,
    project_snapshots: dict[str, "Snapshot"],
    snapshot_operator: "psycopg.Connection",
    tmp_path: Path,
) -> None:
    import shutil
    from decimal import Decimal

    import duckdb
    import psycopg
    from jobs.snapshot_support import clone_database
    from psycopg.conninfo import make_conninfo
    from psycopg.sql import SQL, Identifier

    warehouse = built_runs.warehouse
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    snapshot = project_snapshots[built_runs.project.stack.warehouse.type + "-snapshot"]
    if isinstance(warehouse, DuckdbWarehouse):
        with duckdb.connect(str(warehouse.build_path)) as connection:
            connection.execute("create table snapshot_canary(value integer)")
            connection.execute("insert into snapshot_canary values (?)", [canary_value])
            assert connection.execute(
                "select value from snapshot_canary"
            ).fetchone() == (canary_value,)
        second_build = tmp_path / "second.duckdb"
        shutil.copy2(snapshot.root / "build/build.duckdb", second_build)
        with duckdb.connect(str(second_build)) as connection:
            assert connection.execute(
                "select count(*) from information_schema.tables "
                "where table_name = 'snapshot_canary'"
            ).fetchone() == (0,)
    else:
        assert isinstance(warehouse, PostgresWarehouse)
        with psycopg.connect(warehouse.url) as connection:
            connection.execute("create table public.snapshot_canary(value integer)")
            connection.execute(
                "insert into public.snapshot_canary values (%s)", (canary_value,)
            )
            assert connection.execute(
                "select value from public.snapshot_canary"
            ).fetchone() == (canary_value,)
        assert snapshot.template is not None
        second_name = container_name() + "_copy" + str(canary_value)
        clone_database(snapshot_operator, second_name, snapshot.template)
        try:
            with psycopg.connect(
                make_conninfo(warehouse.url, dbname=second_name)
            ) as connection:
                assert connection.execute(
                    "select to_regclass('public.snapshot_canary')"
                ).fetchone() == (None,)
        finally:
            snapshot_operator.execute(
                SQL("drop database {} with (force)").format(Identifier(second_name))
            )
    transform = built_runs.project.root / "transform"
    assert (transform / "target/partial_parse.msgpack").is_file()
    assert (transform / "dbt_packages").is_dir()
    canary = transform / "copy_canary"
    assert not canary.exists()
    canary.write_text("private copy")
    from jobs.jobs_support import set_net_sales

    from metrics_book_runner.jobs import transform as transform_job

    cache = transform / "target/partial_parse.msgpack"
    before = cache.read_bytes()
    set_net_sales(built_runs.project, "2")
    transform_job.run(built_runs.start("chain"))
    assert cache.read_bytes() != before
    second_project = tmp_path / "second-project"
    shutil.copytree(snapshot.root / "project", second_project)
    assert not (second_project / "transform/copy_canary").exists()
    assert canary.read_text() == "private copy"
    assert (second_project / "transform/target/partial_parse.msgpack").is_file()
    assert (second_project / "transform/dbt_packages").is_dir()


def test_workers_cannot_see_each_others_rows(server: Database) -> None:
    import psycopg

    script = """
import os, secrets
import psycopg
from testkit.postgres import PASSWORDS, docker, start_database
for role in ('warehouse_diagnostics', 'benchmark_owner', 'restore_owner',
             'backup_reader', 'postgres_exporter', 'warehouse_publisher'):
    PASSWORDS[role] = secrets.token_hex(24)
server = start_database()
try:
    with psycopg.connect(server.url('jobs_rw')) as connection:
        connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values ('worker_canary','manual',repeat('a',40),'passed')"
        )
finally:
    docker('rm', '--force', '--volumes', server.container)
"""
    child_environment = {
        "MB_TEST_DOCKER_RUN_ID": os.environ["MB_TEST_DOCKER_RUN_ID"],
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        # Docker ownership helpers live at the repository root.
        "PYTHONPATH": os.pathsep.join(
            [
                str(REPOSITORY / "stack/runner/tests"),
                str(REPOSITORY / "stack/testkit/src"),
                str(REPOSITORY),
            ]
        ),
        "PYTEST_XDIST_WORKER": os.environ.get("PYTEST_XDIST_WORKER", "main") + "_peer",
        "PYTEST_XDIST_TESTRUNUID": os.environ.get(
            "PYTEST_XDIST_TESTRUNUID", str(os.getpid())
        ),
    }
    done = subprocess.run(
        [sys.executable, "-c", script],
        env=child_environment,
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert done.returncode == 0, done.stderr[-1500:]
    with psycopg.connect(server.url("jobs_rw")) as connection:
        assert connection.execute(
            "select count(*) from run where job='worker_canary'"
        ).fetchone() == (0,)


@pytest.mark.parametrize("canary_value", [42, 43])
def test_preview_stack_keeps_each_tests_rows_private(
    preview_stack: dict[str, object], canary_value: int
) -> None:
    import psycopg

    with psycopg.connect(
        f"postgresql://jobs_rw:jobs_rw_test@127.0.0.1:{preview_stack['database_port']}/"
        f"{preview_stack['database_name']}"
    ) as connection:
        assert (
            connection.execute(
                "select git_sha from run where job='preview_canary'"
            ).fetchall()
            == []
        )
        connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values ('preview_canary','manual',%s,'passed')",
            (str(canary_value),),
        )


def test_preview_consumers_cannot_see_each_others_rows(
    tmp_path: Path, preview_stack: dict[str, object]
) -> None:
    environment = {
        "HOME": os.environ["HOME"],
        "PATH": "/opt/homebrew/opt/node@24/bin:" + os.environ["PATH"],
    }
    script = """
import os, sys, time
from pathlib import Path
import psycopg
from jobs.preview_database_support import preview_database
from runner_support import REPOSITORY
folder, peer = map(Path, sys.argv[1:])
with preview_database(REPOSITORY, folder, dict(os.environ)) as database:
    with psycopg.connect(database.url('jobs_rw'), autocommit=True) as connection:
        connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values ('preview_canary','manual',%s,'passed')", (folder.name,)
        )
        (folder / 'ready').write_text(database.dbname)
        deadline = time.monotonic() + 60
        while not (peer / 'ready').exists():
            assert time.monotonic() < deadline, 'Peer preview did not start'
            time.sleep(0.1)
        rows = connection.execute('select git_sha from run').fetchall()
        assert rows == [(folder.name,)]
        assert database.dbname != 'metrics_book'
        assert database.dbname != (peer / 'ready').read_text()
        (folder / 'observed').touch()
        while not (peer / 'observed').exists():
            assert time.monotonic() < deadline, 'Peer preview did not observe its rows'
            time.sleep(0.1)
"""
    environment["PYTHONPATH"] = os.pathsep.join(
        [str(REPOSITORY / "stack/runner/tests"), str(REPOSITORY / "stack/testkit/src")]
    )
    folders = [tmp_path / "cli", tmp_path / "runner"]
    for folder in folders:
        folder.mkdir()
    children = [
        subprocess.Popen(
            [sys.executable, "-c", script, str(folder), str(peer)],
            env={**environment, "PYTEST_XDIST_WORKER": "gw0"},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for folder, peer in (folders, folders[::-1])
    ]
    try:
        for child in children:
            stdout, stderr = child.communicate(timeout=180)
            assert child.returncode == 0, stdout + stderr
    finally:
        for child in children:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=30)
