"""A mart with array columns is served on both warehouses before its first run."""

from pathlib import Path

import duckdb
import psycopg
import pytest
from warehouses_support import mart_node, write_manifest

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

COLUMNS = (("order_id", "varchar"), ("tags", "varchar[]"), ("scores", "integer[]"))


@pytest.fixture(params=["duckdb", "postgres"])
def warehouse(
    request: pytest.FixtureRequest,
) -> DuckdbWarehouse | PostgresWarehouse:
    served: DuckdbWarehouse | PostgresWarehouse = request.getfixturevalue(
        f"{request.param}_warehouse"
    )
    return served


def test_a_mart_with_array_columns_is_served_empty_before_its_first_run(
    warehouse: DuckdbWarehouse | PostgresWarehouse, tmp_path: Path
) -> None:
    manifest = write_manifest(
        tmp_path / "manifest.json",
        {"model.acme.fct_orders": mart_node("fct_orders", COLUMNS)},
    )

    if isinstance(warehouse, DuckdbWarehouse):
        warehouse.prepare_serving(manifest, tmp_path / "anfra")
        (path,) = (tmp_path / "anfra").glob("serve-*.duckdb")
        with duckdb.connect(str(path), read_only=True) as connection:
            rows = connection.execute("from marts.fct_orders").fetchall()
            kinds = connection.execute(
                "select column_name, data_type from duckdb_columns() "
                "where table_name = 'fct_orders' order by column_index"
            ).fetchall()
    else:
        assert warehouse.url is not None
        warehouse.create_unpublished_views(manifest)
        with psycopg.connect(warehouse.url) as connection:
            rows = connection.execute("select * from marts.fct_orders").fetchall()
            kinds = connection.execute(
                "select column_name, udt_name from information_schema.columns "
                "where table_schema = 'marts' and table_name = 'fct_orders' "
                "order by ordinal_position"
            ).fetchall()

    assert rows == []
    assert [name for name, _ in kinds] == ["order_id", "tags", "scores"]
    assert [kind for _, kind in kinds][1:] in (
        ["VARCHAR[]", "INTEGER[]"],
        ["_varchar", "_int4"],
    )


def test_a_list_of_lists_is_refused_on_both_warehouses(
    warehouse: DuckdbWarehouse | PostgresWarehouse, tmp_path: Path
) -> None:
    manifest = write_manifest(
        tmp_path / "manifest.json",
        {
            "model.acme.fct_orders": mart_node(
                "fct_orders", (("order_id", "varchar"), ("tags", "varchar[][]"))
            )
        },
    )

    with pytest.raises(WarehouseError, match="varchar"):
        if isinstance(warehouse, DuckdbWarehouse):
            warehouse.prepare_serving(manifest, tmp_path / "anfra")
        else:
            warehouse.create_unpublished_views(manifest)
