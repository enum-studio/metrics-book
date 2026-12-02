import hashlib
import json
import os
import threading
import time
import uuid
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import unquote, urlsplit

import duckdb
import psycopg
import pytest
import yaml
from runner_support import GIT_SHA
from testkit.postgres import Database
from warehouses_support import (
    PUBLISH_MANIFEST,
    orders_manifest,
    served_path,
    warehouse_url,
    write_duckdb_run,
    write_postgres_run,
)

from metrics_book.project import Project, WarehouseConfig, load_project
from metrics_book_runner.context import JobContext
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, load_warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


def test_cleanup_preserves_an_idle_superuser_session(
    postgres_warehouse: PostgresWarehouse,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses.postgres import clean_benchmark

    url = warehouse_url(server, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", url)
    run_id = str(uuid.uuid4())
    try:
        with psycopg.connect(
            server.url("postgres"), dbname="warehouse_benchmark", autocommit=True
        ) as privileged:
            pid = privileged.info.backend_pid
            with postgres_warehouse.benchmark_environment(run_id):
                assert privileged.execute(
                    "select current_user, current_setting('is_superuser')"
                ).fetchone() == ("postgres", "on")
            assert privileged.info.backend_pid == pid
            assert privileged.execute("select 1").fetchone() == (1,)
            with psycopg.connect(url) as connection:
                assert connection.execute(
                    "select to_regclass('benchmark_control.run')"
                ).fetchone() == (None,)
    finally:
        with psycopg.connect(url) as connection:
            claimed = connection.execute(
                "select to_regclass('benchmark_control.run')"
            ).fetchone() != (None,)
        if claimed:
            clean_benchmark(url, run_id)


def test_cleanup_terminates_own_active_backend(
    postgres_warehouse: PostgresWarehouse,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.context import BENCHMARK_DEADLINE
    from metrics_book_runner.warehouses.postgres import clean_benchmark

    url = warehouse_url(server, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", url)
    run_id = str(uuid.uuid4())
    errors = []
    token = BENCHMARK_DEADLINE.set(None)
    with psycopg.connect(url, autocommit=True, connect_timeout=30) as blocker:

        def slow() -> None:
            try:
                blocker.execute("select pg_sleep(600) from public.locked")
            except psycopg.Error as error:
                errors.append(error.sqlstate)

        worker = threading.Thread(target=slow)
        try:
            with postgres_warehouse.benchmark_environment(run_id):
                blocker.execute("create table public.locked as select 1 as value")
                worker.start()
                with psycopg.connect(url, autocommit=True) as observer:
                    started = time.monotonic()
                    while observer.execute(
                        "select wait_event from pg_stat_activity where pid = %s",
                        (blocker.info.backend_pid,),
                    ).fetchone() != ("PgSleep",):
                        assert time.monotonic() - started < 60
                        time.sleep(0.05)
                    BENCHMARK_DEADLINE.set(time.monotonic() + 3)
            worker.join(30)
            assert not worker.is_alive()
            assert errors == ["57P01"]
            with psycopg.connect(url) as connection:
                assert connection.execute(
                    "select to_regclass('benchmark_control.run')"
                ).fetchone() == (None,)
        finally:
            BENCHMARK_DEADLINE.reset(token)
            if worker.is_alive():
                blocker.cancel()
                worker.join(30)
            with psycopg.connect(url, autocommit=True) as connection:
                claimed = connection.execute(
                    "select to_regclass('benchmark_control.run')"
                ).fetchone() != (None,)
            if claimed:
                clean_benchmark(url, run_id)


@pytest.mark.parametrize("kind", ["duckdb", "postgres"])
def test_benchmark_admission_requires_twelve_gibibytes(
    kind: str,
    request: pytest.FixtureRequest,
    server: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import diagnostics

    warehouse = request.getfixturevalue(f"{kind}_warehouse")
    monkeypatch.setenv(
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
        warehouse_url(server, "benchmark_owner").replace(
            "/warehouse", "/warehouse_benchmark"
        ),
    )
    usage = diagnostics.shutil.disk_usage(tmp_path)._replace(free=12 * 1024**3 - 1)
    monkeypatch.setattr(diagnostics.shutil, "disk_usage", lambda _: usage)
    with (
        pytest.raises(WarehouseError, match="benchmark_disk_capacity"),
        warehouse.benchmark_environment(str(uuid.uuid4())),
    ):
        pytest.fail("benchmark admitted without disk headroom")
    assert not list(tmp_path.glob("benchmark-*"))


@pytest.fixture(autouse=True)
def benchmark_lock(server: Database) -> Iterator[psycopg.Connection]:
    with psycopg.connect(server.url("jobs_rw"), autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        yield connection


def local_path(uri: str) -> Path:
    return Path(unquote(urlsplit(uri).path))


def hashes(path: Path) -> dict[str, str]:
    return {
        str(file.relative_to(path)): hashlib.sha256(file.read_bytes()).hexdigest()
        for file in path.rglob("*")
        if file.is_file()
    }


@pytest.mark.parametrize("link", ["symbolic", "hard"])
@pytest.mark.parametrize("method", ["dbt_environment", "dbt_catalog_environment"])
def test_dbt_rechecks_benchmark_build_file(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    link: str,
    method: str,
) -> None:
    target = tmp_path / "live.duckdb"
    duckdb.connect(str(target)).close()
    before = target.read_bytes()
    run_id = str(uuid.uuid4())
    with duckdb_warehouse.benchmark_environment(run_id) as overrides:
        for name, value in overrides.items():
            monkeypatch.setenv(name, value)
        scratch = load_warehouse(WarehouseConfig("duckdb", {}))
        build = local_path(overrides["MARTS_URI"]).parent / "build/build.duckdb"
        if link == "symbolic":
            build.symlink_to(target)
        else:
            os.link(target, build)
        with pytest.raises(WarehouseError, match="benchmark_path"):
            getattr(scratch, method)(*([run_id] if method == "dbt_environment" else []))
        assert target.read_bytes() == before


def test_cleanup_deadline_preserves_failed_scratch(
    postgres_warehouse: PostgresWarehouse,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.context import BENCHMARK_DEADLINE
    from metrics_book_runner.warehouses.postgres import clean_benchmark

    url = warehouse_url(server, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", url)
    run_id = str(uuid.uuid4())
    with (
        pytest.raises(TimeoutError, match="step_timeout"),
        postgres_warehouse.benchmark_environment(run_id) as overrides,
    ):
        root = local_path(overrides["MARTS_URI"]).parent
        token = BENCHMARK_DEADLINE.set(0)
    assert (root / "FAILED").exists()
    with psycopg.connect(url) as connection:
        assert connection.execute(
            "select run_id::text from benchmark_control.run"
        ).fetchone() == (run_id,)
    BENCHMARK_DEADLINE.reset(token)
    clean_benchmark(url, run_id)


@pytest.mark.parametrize("kind", ["duckdb", "postgres"])
def test_scratch_publish_keeps_live_sentinels_and_history(
    kind: str,
    request: pytest.FixtureRequest,
    server: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = request.getfixturevalue(f"{kind}_warehouse")
    live.threads = 2
    live_run, scratch_run = str(uuid.uuid4()), str(uuid.uuid4())
    artifacts = tmp_path / "live_artifacts"
    artifacts.mkdir()
    (artifacts / "proof.json").write_text('{"live": true}')
    monkeypatch.setenv("BUILD_ARTIFACTS_URI", artifacts.as_uri())
    benchmark_url = warehouse_url(server, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", benchmark_url)
    if kind == "duckdb":
        live.build_path.parent.mkdir()
        with duckdb.connect(str(live.build_path)) as connection:
            connection.execute("create table sentinel as select 17 as amount")
        write_duckdb_run(live.marts, live_run, net_sales=17)
        live.publish(live_run, export_models=(), manifest=PUBLISH_MANIFEST)
        live.prepare_serving(
            orders_manifest(tmp_path / "live_manifest.json"), tmp_path / "live_config"
        )
        live_before = hashes(live.marts)
        config_before = hashes(live.anfra_config)
        build_before = hashes(live.build_path.parent)
    else:
        write_postgres_run(live.url, live_run, net_sales=17)
        live.publish(live_run, export_models=(), manifest=PUBLISH_MANIFEST)
        with psycopg.connect(live.url) as connection:
            live_before = connection.execute(
                "select * from serving.served_run order by published_at"
            ).fetchall()
    artifacts_before = hashes(artifacts)
    monkeypatch.setenv("MB_SYNC_ENABLED", "1")
    with live.benchmark_environment(scratch_run) as overrides:
        assert set(overrides) == {
            "BUILD_ARTIFACTS_URI",
            "MARTS_URI",
            "MB_BENCHMARK_WAREHOUSE_CONFIG",
        }
        assert all(isinstance(value, str) for value in overrides.values())
        assert benchmark_url not in json.dumps(dict(overrides))
        document = json.loads(overrides["MB_BENCHMARK_WAREHOUSE_CONFIG"])
        assert document == {
            "type": kind,
            "settings": {"benchmark_run_id": scratch_run, "threads": live.threads},
        }
        for name, value in overrides.items():
            monkeypatch.setenv(name, value)
        from metrics_book_runner.warehouses import child_environment

        policy = child_environment(WarehouseConfig(kind, {}), "dlt_pipeline", set())
        assert set(overrides) <= policy.inherited
        scratch = load_warehouse(WarehouseConfig(kind, {}))
        scratch_artifacts = local_path(overrides["BUILD_ARTIFACTS_URI"])
        (scratch_artifacts / "proof.json").write_text('{"scratch": true}')
        if kind == "duckdb":
            with duckdb.connect(str(scratch.build_path)) as connection:
                connection.execute("create table sentinel as select 99 as amount")
            write_duckdb_run(scratch.marts, scratch_run, net_sales=99)
            scratch.prepare_serving(
                orders_manifest(tmp_path / "manifest.json"), tmp_path / "config"
            )
            scratch.publish(scratch_run, export_models=(), manifest=PUBLISH_MANIFEST)
            plan = scratch.explain("select * from marts.fct_orders")
            assert "READ_PARQUET" in plan.plan.upper()
            assert "Total Time" not in plan.plan
            with duckdb.connect(
                str(served_path(scratch)), read_only=True
            ) as connection:
                assert connection.execute(
                    "select net_sales from marts.fct_orders"
                ).fetchone() == (99,)
        else:
            assert scratch.dbt_target()["user"] == "benchmark_owner"
            for destination in (
                scratch.dlt_destination(),
                scratch.dlt_read_destination(),
            ):
                assert destination is not None
                credentials = destination.config_params["credentials"]
                assert "connect_timeout=30" in credentials.to_native_representation()
            assert (
                scratch.anfra_data_source()["connection"]["user"] == "benchmark_owner"
            )
            write_postgres_run(scratch.url, scratch_run, net_sales=99)
            scratch.publish(scratch_run, export_models=(), manifest=PUBLISH_MANIFEST)
            entered = []
            with (
                pytest.raises(WarehouseError, match=r"^benchmark_busy$"),
                live.benchmark_environment(str(uuid.uuid4())),
            ):
                entered.append(True)
            assert not entered
            plan = scratch.explain("select * from marts.fct_orders")
            assert "fct_orders" in plan.plan
            assert "Actual Rows" not in plan.plan
            assert "Execution Time" not in plan.plan
            with psycopg.connect(scratch.url) as connection:
                assert connection.execute(
                    "select net_sales from marts.fct_orders"
                ).fetchone() == (99,)
            with psycopg.connect(live.url) as connection:
                assert connection.execute(
                    "select net_sales from marts.fct_orders"
                ).fetchone() == (17,)
                assert (
                    connection.execute(
                        "select * from serving.served_run order by published_at"
                    ).fetchall()
                    == live_before
                )
        assert hashes(artifacts) == artifacts_before
    assert not scratch_artifacts.exists()
    if kind == "duckdb":
        assert live.current_run() == live_run
        assert hashes(live.marts) == live_before
        assert hashes(live.anfra_config) == config_before
        assert hashes(live.build_path.parent) == build_before
    else:
        with psycopg.connect(benchmark_url) as connection:
            assert (
                connection.execute(
                    "select nspname from pg_namespace where nspname !~ '^pg_'"
                    " and nspname not in ('information_schema', 'public')"
                ).fetchall()
                == []
            )


def test_duckdb_scratch_refuses_live_and_symlink_paths(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = duckdb_warehouse
    live.build_path.parent.mkdir()
    with live.benchmark_environment(str(uuid.uuid4())) as overrides:
        for name, value in overrides.items():
            monkeypatch.setenv(name, value)
        scratch_marts = local_path(overrides["MARTS_URI"])
        scratch_marts.rmdir()
        scratch_marts.symlink_to(live.marts, target_is_directory=True)
        with pytest.raises(WarehouseError, match=r"^benchmark_path$"):
            load_warehouse(WarehouseConfig("duckdb", {}))
        scratch_marts.unlink()
        scratch_marts.mkdir()
        build = scratch_marts.parent / "build"
        duckdb.connect(str(live.build_path)).close()
        for target in (build, build / "build.duckdb"):
            if target == build:
                target.rmdir()
            target.symlink_to(
                live.build_path.parent if target == build else live.build_path
            )
            with pytest.raises(WarehouseError, match=r"^benchmark_path$"):
                load_warehouse(WarehouseConfig("duckdb", {}))
            target.unlink()
            build.mkdir(exist_ok=True)
        os.link(live.build_path, build / "build.duckdb")
        with pytest.raises(WarehouseError, match=r"^benchmark_path$"):
            load_warehouse(WarehouseConfig("duckdb", {}))
        (build / "build.duckdb").unlink()
        for target in (live.marts, tmp_path / "alias"):
            if target != live.marts:
                target.symlink_to(live.marts, target_is_directory=True)
            monkeypatch.setenv("MARTS_URI", target.as_uri())
            with pytest.raises(WarehouseError, match=r"^benchmark_path$"):
                load_warehouse(WarehouseConfig("duckdb", {}))


def test_postgres_scratch_refuses_live_target(
    postgres_warehouse: PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", postgres_warehouse.url)
    with (
        pytest.raises(WarehouseError, match=r"^benchmark_target$"),
        postgres_warehouse.benchmark_environment(str(uuid.uuid4())),
    ):
        pytest.fail("live target was accepted")
    monkeypatch.delenv("BENCHMARK_WAREHOUSE_DATABASE_URL")
    with (
        pytest.raises(WarehouseError, match="BENCHMARK_WAREHOUSE_DATABASE_URL"),
        postgres_warehouse.benchmark_environment(str(uuid.uuid4())),
    ):
        pytest.fail("missing benchmark credential was accepted")


@pytest.mark.parametrize("kind", ["duckdb", "postgres"])
def test_scratch_cleans_after_failure(
    kind: str,
    request: pytest.FixtureRequest,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = request.getfixturevalue(f"{kind}_warehouse")
    url = warehouse_url(server, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", url)
    with (
        pytest.raises(RuntimeError, match="test abort"),
        live.benchmark_environment(str(uuid.uuid4())) as overrides,
    ):
        scratch_artifacts = local_path(overrides["BUILD_ARTIFACTS_URI"])
        (scratch_artifacts / "partial.json").write_text("{}")
        raise RuntimeError("test abort")
    assert not scratch_artifacts.exists()
    if kind == "postgres":
        with psycopg.connect(url) as connection:
            assert connection.execute(
                "select to_regclass('benchmark_control.run')"
            ).fetchone() == (None,)


@pytest.mark.parametrize(
    "statement",
    [
        "select * from raw_benchmark_sentinel.live_sentinel",
        "insert into raw_benchmark_sentinel.live_sentinel values (99)",
    ],
)
def test_benchmark_role_cannot_connect_read_or_write_live(
    postgres_warehouse: PostgresWarehouse,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
    statement: str,
) -> None:
    url = warehouse_url(server, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", url)
    with psycopg.connect(postgres_warehouse.url) as connection:
        connection.execute("create schema raw_benchmark_sentinel")
        connection.execute(
            "create table raw_benchmark_sentinel.live_sentinel as select 17 as amount"
        )
    with pytest.raises(
        psycopg.OperationalError, match="permission denied for database"
    ):
        psycopg.connect(
            os.environ["BENCHMARK_WAREHOUSE_DATABASE_URL"], dbname="warehouse"
        )
    # A superuser-established connection tests table ACLs independently of CONNECT.
    with psycopg.connect(server.url("postgres"), dbname="warehouse") as connection:
        connection.execute("set local role benchmark_owner")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            connection.execute(statement)
    with psycopg.connect(server.url("postgres"), autocommit=True) as connection:
        connection.execute("grant connect on database warehouse to benchmark_owner")
        try:
            with (
                pytest.raises(WarehouseError, match=r"^benchmark_target$"),
                postgres_warehouse.benchmark_environment(str(uuid.uuid4())),
            ):
                pytest.fail("benchmark credential can connect to live")
        finally:
            connection.execute(
                "revoke connect on database warehouse from benchmark_owner"
            )
    with psycopg.connect(postgres_warehouse.url) as connection:
        assert connection.execute(
            "select amount from raw_benchmark_sentinel.live_sentinel"
        ).fetchall() == [(17,)]


@pytest.mark.parametrize("kind", ["duckdb", "postgres"])
def test_live_project_and_children_ignore_benchmark_credential(
    kind: str,
    request: pytest.FixtureRequest,
    project: Project,
    benchmark_lock: psycopg.Connection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = request.getfixturevalue(f"{kind}_warehouse")
    monkeypatch.delenv("MB_BENCHMARK_WAREHOUSE_CONFIG", raising=False)
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", "unused-live-build-sentinel")
    monkeypatch.setenv(
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL", "unused-diagnostics-sentinel"
    )
    monkeypatch.setenv("MARTS_URI", (project.root / "marts").as_uri())
    settings = {"path": str(live.build_path)} if kind == "duckdb" else {}
    if kind == "postgres":
        monkeypatch.setenv("WAREHOUSE_DATABASE_URL", live.url)
        monkeypatch.setenv("WAREHOUSE_READER_DATABASE_URL", live.reader_url)
    stack = yaml.safe_load((project.root / "stack.yml").read_text())
    stack["warehouse"] = {"type": kind, "settings": settings}
    (project.root / "stack.yml").write_text(yaml.safe_dump(stack))
    project = load_project(project.root)
    assert "benchmark_run_id" not in project.stack.warehouse.settings
    context = JobContext(
        connection=benchmark_lock,
        run_id=str(uuid.uuid4()),
        project=project,
        git_sha=GIT_SHA,
        args={},
        secret_values=(),
    )
    assert context.warehouse.dbt_target() == live.dbt_target()
    for step in ("dlt_pipeline", "dbt_build", "lineage"):
        child = context._step_environment("sample_ecommerce", step, None)
        assert "BENCHMARK_WAREHOUSE_DATABASE_URL" not in child
        assert "WAREHOUSE_DIAGNOSTICS_DATABASE_URL" not in child
        assert "MB_BENCHMARK_WAREHOUSE_CONFIG" not in child
    stack["warehouse"]["settings"]["benchmark_run_id"] = str(uuid.uuid4())
    (project.root / "stack.yml").write_text(yaml.safe_dump(stack))
    with pytest.raises(WarehouseError, match=r"^benchmark_config$"):
        load_warehouse(load_project(project.root).stack.warehouse)


def test_live_settings_refuse_a_benchmark_deadline() -> None:
    with pytest.raises(WarehouseError, match="benchmark_config"):
        load_warehouse(WarehouseConfig("postgres", {"benchmark_deadline": 1.0}))
