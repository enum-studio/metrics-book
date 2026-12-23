from pathlib import Path

import pytest

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


@pytest.fixture
def duckdb_warehouse(tmp_path: Path) -> DuckdbWarehouse:
    """A duckdb warehouse whose build file and marts store are in tmp_path."""
    marts = tmp_path / "marts"
    marts.mkdir()
    return DuckdbWarehouse(build_path=tmp_path / "build" / "build.duckdb", marts=marts)
