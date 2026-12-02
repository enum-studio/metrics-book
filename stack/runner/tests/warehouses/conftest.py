from pathlib import Path

import pytest
from testkit.postgres import Database
from warehouses_support import empty_warehouse, warehouse_url

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


@pytest.fixture
def duckdb_warehouse(tmp_path: Path) -> DuckdbWarehouse:
    """A duckdb warehouse whose build file and marts store are in tmp_path."""
    marts = tmp_path / "marts"
    marts.mkdir()
    return DuckdbWarehouse(build_path=tmp_path / "build" / "build.duckdb", marts=marts)


@pytest.fixture
def postgres_warehouse(server: Database) -> PostgresWarehouse:
    """The warehouse database of this checkout's test server, with no schema
    but public."""
    url = warehouse_url(server)
    empty_warehouse(url)
    return PostgresWarehouse(
        url=url, reader_url=warehouse_url(server, "warehouse_reader")
    )
