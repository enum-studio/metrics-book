"""The lake's settings and what refuses a build or a publish (spec D14, D17)."""

import uuid
from pathlib import Path

import pytest
from lake_support import StepFailedError, attach, built_lake, maintain, orders, prepare
from warehouses_support import PUBLISH_MANIFEST

from metrics_book_runner import disk_floor
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import WarehouseRefusal, lake
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

A = str(uuid.uuid4())


def test_a_lake_inside_the_marts_store_stops_the_runner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    monkeypatch.setenv("LAKE_URI", (marts / "lake").as_uri())
    with pytest.raises(WarehouseRefusal) as refused:
        DuckdbWarehouse(build_path=tmp_path / "build" / "build.duckdb", marts=marts)
    assert refused.value.code == "lake.location_refused"
    assert refused.value.field == "LAKE_URI"


@pytest.mark.parametrize("value", ["1023", "17179869185", "many", "-1"])
def test_a_catalog_cap_out_of_bounds_stops_the_runner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("LAKE_CATALOG_MAX_BYTES", value)
    with pytest.raises(WarehouseRefusal) as refused:
        DuckdbWarehouse(
            build_path=tmp_path / "build" / "build.duckdb", marts=tmp_path / "marts"
        )
    assert refused.value.code == "lake.setting_out_of_range"
    assert refused.value.field == "LAKE_CATALOG_MAX_BYTES"


def test_a_catalog_over_the_cap_is_refused_by_publish(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    built_lake(duckdb_warehouse, orders(1))
    size = duckdb_warehouse.lake.catalog.stat().st_size
    # The cap's own lower bound is 1 MiB, and a fresh catalog is already past it.
    monkeypatch.setenv("LAKE_CATALOG_MAX_BYTES", str(1024 * 1024))
    capped = DuckdbWarehouse(
        build_path=duckdb_warehouse.build_path, marts=duckdb_warehouse.marts
    )
    assert size > capped.lake.catalog_max_bytes
    with pytest.raises(WarehouseRefusal) as refused:
        capped.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert refused.value.code == "publish.lake_refused"
    assert capped.current_run() is None


def test_a_table_option_set_by_hand_stops_maintenance_and_nothing_publishes(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1), maintained=False)
    with attach(warehouse) as connection:
        connection.execute(
            "call lake.set_option('parquet_compression', 'snappy', "
            "schema => 'marts', table_name => 'fct_orders')"
        )
    with pytest.raises(StepFailedError, match=r"lake\.option_refused"):
        maintain(warehouse)
    assert warehouse.current_run() is None


@pytest.mark.parametrize("operation", [prepare, maintain])
def test_a_step_stops_with_the_disk_floor_when_free_space_is_under_it(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    operation: object,
) -> None:
    built_lake(duckdb_warehouse, orders(1))
    monkeypatch.setenv("BUILD_DISK_FLOOR_BYTES", "1000000")
    monkeypatch.setattr(disk_floor, "free_bytes", lambda target: 999_999)
    with pytest.raises(StepRefusal) as refused:
        operation(duckdb_warehouse)  # type: ignore[operator]
    assert refused.value.code == "build.disk_floor"
    assert refused.value.refused.value == 999_999


@pytest.mark.parametrize("value", [None, "", "relative/extensions"])
def test_a_missing_or_relative_extension_folder_refuses_before_any_fetch(
    monkeypatch: pytest.MonkeyPatch, value: str | None
) -> None:
    # Without the baked folder, dbt-duckdb would install the extension over the
    # network into the step's home while a build runs (D9).
    if value is None:
        monkeypatch.delenv("MB_DUCKDB_EXTENSION_DIR", raising=False)
    else:
        monkeypatch.setenv("MB_DUCKDB_EXTENSION_DIR", value)
    with pytest.raises(WarehouseRefusal) as refusal:
        lake.extension_directory()
    assert refusal.value.code == "lake.option_refused"
