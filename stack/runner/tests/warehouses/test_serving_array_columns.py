"""A mart with array columns is served before its first run."""

from pathlib import Path

import duckdb
import pytest
from warehouses_support import mart_node, write_manifest

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

COLUMNS = (("order_id", "varchar"), ("tags", "varchar[]"), ("scores", "integer[]"))


def test_a_mart_with_array_columns_is_served_empty_before_its_first_run(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    manifest = write_manifest(
        tmp_path / "manifest.json",
        {"model.acme.fct_orders": mart_node("fct_orders", COLUMNS)},
    )

    duckdb_warehouse.prepare_serving(manifest, tmp_path / "anfra")
    (path,) = (tmp_path / "anfra").glob("serve-*.duckdb")
    with duckdb.connect(str(path), read_only=True) as connection:
        rows = connection.execute("from marts.fct_orders").fetchall()
        kinds = connection.execute(
            "select column_name, data_type from duckdb_columns() "
            "where table_name = 'fct_orders' order by column_index"
        ).fetchall()

    assert rows == []
    assert [name for name, _ in kinds] == ["order_id", "tags", "scores"]
    assert [kind for _, kind in kinds][1:] == ["VARCHAR[]", "INTEGER[]"]


def test_a_list_of_lists_is_refused(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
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
        duckdb_warehouse.prepare_serving(manifest, tmp_path / "anfra")
