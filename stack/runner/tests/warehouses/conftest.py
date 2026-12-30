from pathlib import Path
from typing import Any

import pytest

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


@pytest.fixture
def duckdb_warehouse(tmp_path: Path) -> DuckdbWarehouse:
    """A duckdb warehouse whose build file and marts store are in tmp_path."""
    marts = tmp_path / "marts"
    marts.mkdir()
    return DuckdbWarehouse(build_path=tmp_path / "build" / "build.duckdb", marts=marts)


@pytest.fixture(scope="session")
def served_shops() -> list[Any]:
    """The worker's one served shop, once the first test needs it (raw_copy_support.py).
    Here, since a fixture that two modules import is made once for each of them."""
    return []
