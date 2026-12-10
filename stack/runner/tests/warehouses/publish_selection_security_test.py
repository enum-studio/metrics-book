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
        warehouse._exports((), None)  # type: ignore[call-arg]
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


def mart_manifest(materialized: str) -> dict[str, object]:
    model = "model.shop.fct_orders"
    tests = {
        kind: {
            "unique_id": kind,
            "resource_type": "test",
            "depends_on": {"nodes": [model]},
            "test_metadata": {"name": kind, "kwargs": {"column_name": "order_id"}},
            "config": {"severity": "ERROR"},
        }
        for kind in ("unique", "not_null")
    }
    return {
        "metadata": {"project_name": "shop"},
        "nodes": {
            model: {
                "unique_id": model,
                "resource_type": "model",
                "package_name": "shop",
                "alias": "fct_orders",
                "schema": "marts",
                "fqn": ["shop", "marts", "fct_orders"],
                "config": {
                    "materialized": materialized,
                    "contract": {"enforced": True},
                },
                "columns": {"order_id": {"name": "order_id", "data_type": "text"}},
            },
            **tests,
        },
    }


@pytest.mark.parametrize(
    ("materialized", "eligible"),
    [
        ("table", True),
        ("external", False),
        ("view", False),
        ("incremental", False),
        ("ephemeral", False),
    ],
)
def test_only_a_table_mart_is_eligible_for_export(
    materialized: str, eligible: bool
) -> None:
    # A duckdb mart is a table of the lake (D3). `external` was the per-run
    # Parquet path, which no longer exists, so it never makes a mart eligible.
    from metrics_book_runner.warehouses.export import eligible_marts

    found = eligible_marts(mart_manifest(materialized), ("model.shop.fct_orders",))
    assert found == (("fct_orders",) if eligible else ())
