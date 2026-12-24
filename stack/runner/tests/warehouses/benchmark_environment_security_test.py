import hashlib
import json
import os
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
    write_duckdb_run,
)

from metrics_book.project import Project, WarehouseConfig, load_project
from metrics_book_runner.context import JobContext
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, load_warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_benchmark_admission_requires_twelve_gibibytes(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import diagnostics

    warehouse = duckdb_warehouse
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


def test_scratch_publish_keeps_live_sentinels_and_history(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = duckdb_warehouse
    live.threads = 2
    live_run, scratch_run = str(uuid.uuid4()), str(uuid.uuid4())
    artifacts = tmp_path / "live_artifacts"
    artifacts.mkdir()
    (artifacts / "proof.json").write_text('{"live": true}')
    monkeypatch.setenv("BUILD_ARTIFACTS_URI", artifacts.as_uri())
    live.build_path.parent.mkdir()
    with duckdb.connect(str(live.build_path)) as connection:
        connection.execute("create table sentinel as select 17 as amount")
    write_duckdb_run(live, live_run, net_sales=17)
    live.publish(live_run, export_models=(), manifest=PUBLISH_MANIFEST)
    live.prepare_serving(
        orders_manifest(tmp_path / "live_manifest.json"), tmp_path / "live_config"
    )
    live_before = hashes(live.marts)
    config_before = hashes(live.anfra_config)
    build_before = hashes(live.build_path.parent)
    artifacts_before = hashes(artifacts)
    monkeypatch.setenv("MB_SYNC_ENABLED", "1")
    with live.benchmark_environment(scratch_run) as overrides:
        assert set(overrides) == {
            "BUILD_ARTIFACTS_URI",
            "MARTS_URI",
            "MB_BENCHMARK_WAREHOUSE_CONFIG",
        }
        assert all(isinstance(value, str) for value in overrides.values())
        document = json.loads(overrides["MB_BENCHMARK_WAREHOUSE_CONFIG"])
        assert document == {
            "type": "duckdb",
            "settings": {"benchmark_run_id": scratch_run, "threads": live.threads},
        }
        for name, value in overrides.items():
            monkeypatch.setenv(name, value)
        from metrics_book_runner.warehouses import child_environment

        policy = child_environment(WarehouseConfig("duckdb", {}), "dlt_pipeline", set())
        assert set(overrides) <= policy.inherited
        scratch = load_warehouse(WarehouseConfig("duckdb", {}))
        scratch_artifacts = local_path(overrides["BUILD_ARTIFACTS_URI"])
        (scratch_artifacts / "proof.json").write_text('{"scratch": true}')
        with duckdb.connect(str(scratch.build_path)) as connection:
            connection.execute("create table sentinel as select 99 as amount")
        write_duckdb_run(scratch, scratch_run, net_sales=99)
        scratch.prepare_serving(
            orders_manifest(tmp_path / "manifest.json"), tmp_path / "config"
        )
        scratch.publish(scratch_run, export_models=(), manifest=PUBLISH_MANIFEST)
        plan = scratch.explain("select * from marts.fct_orders")
        assert "SEQ_SCAN" in plan.plan.upper()
        assert "Total Time" not in plan.plan
        with duckdb.connect(str(served_path(scratch)), read_only=True) as connection:
            assert connection.execute(
                "select net_sales from marts.fct_orders"
            ).fetchone() == (99,)
        assert hashes(artifacts) == artifacts_before
    assert not scratch_artifacts.exists()
    assert live.current_run() == live_run
    assert hashes(live.marts) == live_before
    assert hashes(live.anfra_config) == config_before
    assert hashes(live.build_path.parent) == build_before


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


def test_scratch_cleans_after_failure(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = duckdb_warehouse
    with (
        pytest.raises(RuntimeError, match="test abort"),
        live.benchmark_environment(str(uuid.uuid4())) as overrides,
    ):
        scratch_artifacts = local_path(overrides["BUILD_ARTIFACTS_URI"])
        (scratch_artifacts / "partial.json").write_text("{}")
        raise RuntimeError("test abort")
    assert not scratch_artifacts.exists()


def test_live_project_and_children_take_no_benchmark_setting_or_undeclared_name(
    duckdb_warehouse: DuckdbWarehouse,
    project: Project,
    benchmark_lock: psycopg.Connection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live = duckdb_warehouse
    monkeypatch.delenv("MB_BENCHMARK_WAREHOUSE_CONFIG", raising=False)
    monkeypatch.setenv("UNDECLARED_DATABASE_URL", "unused-live-build-sentinel")
    monkeypatch.setenv("MARTS_URI", (project.root / "marts").as_uri())
    settings = {"path": str(live.build_path)}
    stack = yaml.safe_load((project.root / "stack.yml").read_text())
    stack["warehouse"] = {"type": "duckdb", "settings": settings}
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
        assert "UNDECLARED_DATABASE_URL" not in child
        assert "MB_BENCHMARK_WAREHOUSE_CONFIG" not in child
    stack["warehouse"]["settings"]["benchmark_run_id"] = str(uuid.uuid4())
    (project.root / "stack.yml").write_text(yaml.safe_dump(stack))
    with pytest.raises(WarehouseError, match=r"^benchmark_config$"):
        load_warehouse(load_project(project.root).stack.warehouse)


def test_live_settings_refuse_a_benchmark_deadline() -> None:
    with pytest.raises(WarehouseError, match="benchmark_deadline mean nothing"):
        load_warehouse(WarehouseConfig("duckdb", {"benchmark_deadline": 1.0}))
