from pathlib import Path
from uuid import uuid4

import duckdb
import pytest
from warehouses_support import (
    PUBLISH_MANIFEST,
    orders_manifest,
    served_path,
    tables_path,
    write_duckdb_run,
)

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_publish_pins_held_readers_and_moves_the_manifest(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    first, second = (str(uuid4()) for _ in range(2))
    write_duckdb_run(warehouse, first, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    first_path = served_path(warehouse)
    assert first_path == tables_path(warehouse, first)
    with duckdb.connect(str(first_path), read_only=True) as held:
        write_duckdb_run(warehouse, second, 11)
        warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
        assert held.execute("select net_sales from marts.fct_orders").fetchone() == (7,)
        assert served_path(warehouse) == tables_path(warehouse, second)
        assert warehouse.rollback() == first
        assert served_path(warehouse) == first_path


@pytest.mark.parametrize("empty_tail", [False, True])
def test_retention_removes_serving_files_with_their_marts(
    duckdb_warehouse: DuckdbWarehouse,
    empty_tail: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import duckdb as module

    monkeypatch.setattr(module, "READER_GRACE_SECONDS", 0)
    warehouse = duckdb_warehouse
    runs = [str(uuid4()) for _ in range(5)]
    for index, run in enumerate(runs):
        empty = empty_tail and index > 0
        if not empty:
            write_duckdb_run(warehouse, run, index)
        warehouse.publish(run, export_models=(), empty=empty, manifest=PUBLISH_MANIFEST)
    kept = [runs[0], *runs[-3:]] if empty_tail else runs[-3:]
    assert sorted(
        p.name for p in warehouse.anfra_config.glob("serve-*.duckdb")
    ) == sorted(f"serve-{run}.duckdb" for run in kept)
    targets = [runs[0]] if empty_tail else list(reversed(runs[-3:-1]))
    for run in targets:
        assert warehouse.rollback() == run
        assert served_path(warehouse).is_file()


@pytest.mark.parametrize("failure", ["lake_file", "manifest"])
def test_failed_publish_leaves_the_old_path_and_history_served(
    duckdb_warehouse: DuckdbWarehouse,
    failure: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    first, second = (str(uuid4()) for _ in range(2))
    write_duckdb_run(warehouse, first, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    old_path = served_path(warehouse)
    history = (warehouse.anfra_config / "served.json").read_bytes()
    write_duckdb_run(warehouse, second, 11)
    if failure == "lake_file":
        # A step changed a lake file after the build: it is no longer the size the
        # catalog records, and publish copies nothing it cannot vouch for.
        for path in warehouse.lake.folder.rglob("*.parquet"):
            path.write_bytes(path.read_bytes() + b"changed")
        error = WarehouseError
    else:
        import os

        replace = os.replace

        def blocked(
            source: Path | str, destination: Path | str, **kwargs: int | None
        ) -> None:
            if os.path.basename(os.fspath(destination)) == "data_sources.yml":
                raise PermissionError("manifest replacement refused")
            replace(source, destination, **kwargs)

        monkeypatch.setattr(os, "replace", blocked)
        error = PermissionError
    with pytest.raises(error):
        warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_path(warehouse) == old_path
    assert (warehouse.anfra_config / "served.json").read_bytes() == history
    assert warehouse.current_run() == first


def test_rollback_uses_the_served_path_when_the_compatibility_link_is_stale(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    first, second = (str(uuid4()) for _ in range(2))
    for run in (first, second):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert not (warehouse.anfra_config / "current").is_symlink()
    (warehouse.anfra_config / "current").symlink_to(first)
    assert warehouse.current_run() == second
    assert warehouse.rollback_target() == (second, first)
    assert warehouse.rollback(expected=(second, first)) == first
    assert served_path(warehouse) == tables_path(warehouse, first)


def test_prepare_uses_the_active_manifest_before_changing_config_directory(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
) -> None:
    warehouse = duckdb_warehouse
    first, second = (str(uuid4()) for _ in range(2))
    write_duckdb_run(warehouse, first, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    destination = tmp_path / "other_config"
    destination.mkdir()
    (destination / "data_sources.yml").write_bytes(
        (warehouse.anfra_config / "data_sources.yml").read_bytes()
    )
    write_duckdb_run(warehouse, second, 11)
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.prepare_serving(orders_manifest(tmp_path / "manifest.json"), destination)
    assert warehouse.current_run() == second
    assert served_path(warehouse) == tables_path(warehouse, second)
