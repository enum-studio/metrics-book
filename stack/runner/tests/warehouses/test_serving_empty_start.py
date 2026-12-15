import json
from pathlib import Path
from uuid import uuid4

import duckdb
import pytest
from warehouses_support import (
    PUBLISH_MANIFEST,
    forget_tables,
    orders_manifest,
    served_path,
    write_duckdb_run,
)

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import READER_GRACE_SECONDS, DuckdbWarehouse


def value(warehouse: DuckdbWarehouse) -> list[tuple[object, ...]]:
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        return connection.execute("select net_sales from marts.fct_orders").fetchall()


def lose_catalog(warehouse: DuckdbWarehouse) -> tuple[str, str]:
    first, second = str(uuid4()), str(uuid4())
    for run, amount in ((first, 7), (second, 11)):
        write_duckdb_run(warehouse, run, amount)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    served_path(warehouse).unlink()
    return first, second


def test_catalog_loss_answers_empty_and_preserves_published_identity(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    warehouse = duckdb_warehouse
    first, second = lose_catalog(warehouse)
    manifest = warehouse.anfra_config / "data_sources.yml"
    manifest.write_text(
        "# Retain the exact publication manifest.\n" + manifest.read_text()
    )
    history = warehouse.anfra_config / "served.json"
    history.write_text(json.dumps(json.loads(history.read_text()), indent=2))
    names = ("data_sources.yml", "served.json", "retired.json")
    before = {name: (warehouse.anfra_config / name).read_bytes() for name in names}
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    assert value(warehouse) == []
    assert "serving_catalog_missing" in caplog.text
    assert second in caplog.text
    assert {
        name: (warehouse.anfra_config / name).read_bytes() for name in names
    } == before
    assert warehouse.current_run() == second
    assert warehouse.rollback_target() == (second, first)
    assert warehouse.rollback() == first
    assert value(warehouse) == [(7,)]
    with pytest.raises(WarehouseError, match="rollback_conflict"):
        warehouse.rollback(expected=(first, second))
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    assert value(warehouse) == [(7,)]


def test_publish_after_empty_recovery_keeps_the_lost_run_as_a_rollback_target(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    _, second = lose_catalog(warehouse)
    manifest = orders_manifest(tmp_path / "manifest.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    assert value(warehouse) == []
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 13)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert value(warehouse) == [(13,)]
    assert warehouse.rollback() == second
    assert value(warehouse) == [(11,)]
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    assert value(warehouse) == [(11,)]


def test_a_start_never_opens_a_missing_catalogs_generation_files(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    _, second = lose_catalog(warehouse)
    (warehouse.marts / second / "fct_orders" / "0.parquet").write_bytes(b"not parquet")
    (warehouse.marts / second / ".marts.json").write_text(json.dumps(["planted"]))
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    assert value(warehouse) == []
    # A planted generation is no rollback target: it is not the sealed one.
    with pytest.raises(WarehouseError, match="export_unsealed_generation"):
        warehouse.rollback(expected=(str(uuid4()), second))
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    assert value(warehouse) == []


@pytest.mark.parametrize("contents", [b"", b"not a DuckDB catalog"])
def test_an_unopenable_catalog_starts_empty_without_changing_history(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    contents: bytes,
) -> None:
    warehouse = duckdb_warehouse
    _, second = lose_catalog(warehouse)
    catalog = served_path(warehouse)
    catalog.write_bytes(contents)
    before = {
        name: (warehouse.anfra_config / name).read_bytes()
        for name in ("data_sources.yml", "served.json", "retired.json")
    }
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    assert value(warehouse) == []
    assert second in caplog.text and "serving_catalog_missing" in caplog.text
    assert {
        name: (warehouse.anfra_config / name).read_bytes() for name in before
    } == before


def test_a_new_config_directory_warns_when_the_published_catalog_is_missing(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "new_config"
    )
    assert value(warehouse) == []
    assert warehouse.current_run() == run
    assert "serving_catalog_missing" in caplog.text and run in caplog.text


def test_rollback_to_a_changed_lake_file_refuses_and_a_later_start_still_works(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
) -> None:
    warehouse = duckdb_warehouse
    first, _ = lose_catalog(warehouse)
    (warehouse.anfra_config / f"serve-{first}.duckdb").unlink()
    (warehouse.marts / first / "fct_orders" / "0.parquet").write_bytes(b"not parquet")
    with pytest.raises(WarehouseError, match="export_unsealed_generation"):
        warehouse.rollback()
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    assert value(warehouse) == []


@pytest.mark.parametrize("config_name", ["config", "not a valid DuckDB database file"])
def test_a_healthy_catalog_at_mode_zero_is_preserved_at_unpublished_start(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    config_name: str,
) -> None:
    warehouse = DuckdbWarehouse(
        build_path=duckdb_warehouse.build_path,
        marts=duckdb_warehouse.marts,
        anfra_config=tmp_path / config_name,
    )
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 11)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    catalog = served_path(warehouse)
    before = catalog.read_bytes()
    history = (warehouse.anfra_config / "served.json").read_bytes()
    catalog.chmod(0)
    try:
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
        )
        assert catalog.stat().st_mode & 0o777 == 0
        assert "serving_catalog" in caplog.text and run in caplog.text
        assert value(warehouse) == []
    finally:
        catalog.chmod(0o644)
    assert catalog.read_bytes() == before
    assert (warehouse.anfra_config / "served.json").read_bytes() == history
    assert warehouse.current_run() == run
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 13)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert value(warehouse) == [(13,)]


def test_an_unpublished_catalog_at_mode_zero_survives_repeated_starts(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
) -> None:
    warehouse = duckdb_warehouse
    manifest = orders_manifest(tmp_path / "manifest.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    original = served_path(warehouse)
    before = original.read_bytes()
    original.chmod(0)
    try:
        for _ in range(2):
            warehouse.prepare_serving(manifest, warehouse.anfra_config)
            assert original.stat().st_mode & 0o777 == 0
            assert warehouse.current_run() is None
            assert value(warehouse) == []
    finally:
        original.chmod(0o644)
    assert original.read_bytes() == before


def test_a_busy_healthy_catalog_is_preserved_and_reused_after_access_recovers(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    catalog = served_path(warehouse)
    inode = catalog.stat().st_ino
    before = catalog.read_bytes()
    manifest = orders_manifest(tmp_path / "manifest.json")
    with duckdb.connect(str(catalog)):
        with pytest.raises(WarehouseError, match="serving_catalog_unavailable"):
            warehouse.serving_catalog_missing()
        warehouse.prepare_serving(manifest, warehouse.anfra_config)
        assert catalog.stat().st_ino == inode
        assert warehouse.current_run() == run
        assert value(warehouse) == []
        assert warehouse.serving_catalog_missing()
    assert catalog.read_bytes() == before
    assert value(warehouse) == []
    assert warehouse.serving_catalog_missing()
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    assert served_path(warehouse) == catalog
    assert value(warehouse) == [(7,)]
    assert not warehouse.serving_catalog_missing()


def test_unpublished_fallback_catalogs_get_the_runs_reader_grace_and_are_swept(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    monkeypatch.setattr(duckdb_module.time, "time", lambda: 1000.0)
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    catalog = served_path(warehouse)
    catalog.chmod(0)
    try:
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
        )
        fallback = served_path(warehouse)
    finally:
        catalog.chmod(0o644)
    assert fallback != catalog
    for amount in (11, 13, 17, 19):
        following = str(uuid4())
        write_duckdb_run(warehouse, following, amount)
        warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert fallback.exists()
    monkeypatch.setattr(
        duckdb_module.time, "time", lambda: 1000.0 + READER_GRACE_SECONDS + 1
    )
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 23)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert not fallback.exists()
    assert value(warehouse) == [(23,)]
