from pathlib import Path
from uuid import uuid4

import pytest
from bigquery_support import CONFIG
from snowflake_support import SETTINGS

from metrics_book_runner.warehouses.bigquery import BigQueryWarehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.export import eligible_marts
from metrics_book_runner.warehouses.postgres import PostgresWarehouse
from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse


def test_publish_requires_a_selection_before_touching_the_store(tmp_path: Path) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    with pytest.raises(TypeError, match="export_models"):
        warehouse.publish(str(uuid4()))
    assert not list(tmp_path.iterdir())


def test_publication_files_requires_a_selection_before_touching_the_store(
    tmp_path: Path,
) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    with pytest.raises(TypeError, match="export_models"):
        warehouse._publication_files(tmp_path / "run", (), None)
    assert not list(tmp_path.iterdir())


def test_eligible_marts_requires_a_selection_even_without_a_manifest() -> None:
    with pytest.raises(TypeError, match="models"):
        eligible_marts(None)


@pytest.mark.parametrize("models", ["", "model.shop.fct_orders"])
@pytest.mark.parametrize("kind", ["duckdb", "postgres", "bigquery", "snowflake"])
def test_bare_string_selection_refuses_before_store_access(
    tmp_path: Path, models: str, kind: str
) -> None:
    warehouses = {
        "duckdb": DuckdbWarehouse(
            build_path=tmp_path / "build", marts=tmp_path / "marts"
        ),
        "postgres": PostgresWarehouse(
            url=None, reader_url="postgresql://reader@localhost/unused"
        ),
        "bigquery": BigQueryWarehouse(CONFIG),
        "snowflake": SnowflakeWarehouse(**SETTINGS),
    }
    with pytest.raises(TypeError, match="models"):
        warehouses[kind].publish(str(uuid4()), export_models=models)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("models", ["", "model.shop.fct_orders"])
def test_eligible_marts_refuses_bare_string_selection(models: str) -> None:
    with pytest.raises(TypeError, match="models"):
        eligible_marts(None, models)
