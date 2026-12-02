"""The catalog job reads the warehouse and the project and changes neither.

It runs in the jobs container with the warehouse owner's login and the
project's secrets in its environment, so reading sources must not run a
package's code, write to the warehouse or leave dlt's working files behind.
"""

import tempfile
from pathlib import Path

import dlt
import pytest
from catalog_support import load_packages, snapshot, write_package
from jobs.jobs_support import Runs
from testkit.postgres import Database
from warehouses.warehouses_support import empty_warehouse, warehouse_url

from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


def test_reading_sources_is_read_only_and_never_runs_packages(
    runs: Runs,
    warehouse: Warehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = runs.project.root
    write_package(root, "shop", "import dlt\n")
    before = snapshot(warehouse)
    graph = read_sources(root, warehouse)
    checks = {
        "empty sources": sorted(graph.nodes) == ["source:shop"],
        "empty warehouse unchanged": snapshot(warehouse) == before,
    }
    if isinstance(warehouse, DuckdbWarehouse):
        checks["no build file"] = not warehouse.build_path.exists()
        checks["no build directory contents"] = (
            not warehouse.build_path.parent.exists()
            or not list(warehouse.build_path.parent.iterdir())
        )
    load_packages(runs)
    write_package(root, "pending", "import dlt\n")
    marker = tmp_path / "package_ran"
    write_package(
        root,
        "hostile",
        f"from pathlib import Path\nPath({str(marker)!r}).write_text('ran')\n",
    )
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(scratch))
    before = snapshot(warehouse)
    graph = read_sources(root, warehouse)
    checks.update(
        {
            "loaded tables exist": bool(before["tables"]),
            "pending source found": "source:pending" in graph.nodes,
            "hostile source found": "source:hostile" in graph.nodes,
            "warehouse unchanged": snapshot(warehouse) == before,
            "package never ran": not marker.exists(),
            "working files removed": list(scratch.iterdir()) == [],
        }
    )
    assert all(checks.values()), [name for name, passed in checks.items() if not passed]


def test_the_duckdb_read_destination_refuses_a_write(tmp_path: Path) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    dlt.pipeline(
        pipeline_name="shop",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_shop",
    ).run([{"order_id": "o1"}], table_name="orders")
    before = snapshot(warehouse)
    destination = warehouse.dlt_read_destination()
    assert destination is not None
    reading = dlt.pipeline(
        pipeline_name="shop_reader",
        pipelines_dir=str(tmp_path / "dlt_reader"),
        destination=destination,
        dataset_name="raw_shop",
    )

    with reading.sql_client() as client:
        with pytest.raises(Exception, match="read-only"):
            client.execute_sql("create table raw_shop.written (id integer)")
        with pytest.raises(Exception, match="read-only"):
            client.execute_sql("delete from raw_shop.orders")

    assert snapshot(warehouse) == before


def test_the_postgres_read_destination_refuses_a_write(
    database: Database, tmp_path: Path
) -> None:
    url = warehouse_url(database)
    empty_warehouse(url)
    warehouse = PostgresWarehouse(url=url)
    dlt.pipeline(
        pipeline_name="shop",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_shop",
    ).run([{"order_id": "o1"}], table_name="orders")
    before = snapshot(warehouse)
    reading = dlt.pipeline(
        pipeline_name="shop_reader",
        pipelines_dir=str(tmp_path / "dlt_reader"),
        destination=warehouse.dlt_read_destination(),
        dataset_name="raw_shop",
    )

    with reading.sql_client() as client:
        with pytest.raises(Exception, match="read-only transaction"):
            client.execute_sql("create table raw_shop.written (id integer)")
        with pytest.raises(Exception, match="read-only transaction"):
            client.execute_sql("delete from raw_shop.orders")

    assert snapshot(warehouse) == before
