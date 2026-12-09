"""First proof that a build in a lake publishes and serves."""

import uuid

from lake_support import (
    built_lake,
    generation_files,
    lake_rows,
    orders,
    served_rows,
)
from warehouses_support import PUBLISH_MANIFEST

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

A, B = str(uuid.uuid4()), str(uuid.uuid4())


def test_a_build_in_the_lake_is_served(duckdb_warehouse: DuckdbWarehouse) -> None:
    built_lake(duckdb_warehouse, orders(1))
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_rows(duckdb_warehouse, "select net_sales from marts.fct_orders") == [
        (1,)
    ]
    assert len(generation_files(duckdb_warehouse, A, "fct_orders")) == 1
    built_lake(duckdb_warehouse, orders(2))
    duckdb_warehouse.publish(B, export_models=(), manifest=PUBLISH_MANIFEST)
    assert lake_rows(
        duckdb_warehouse, "select net_sales from lake.marts.fct_orders"
    ) == [(2,)]
    assert served_rows(duckdb_warehouse, "select net_sales from marts.fct_orders") == [
        (2,)
    ]
    assert duckdb_warehouse.rollback() == A
    assert served_rows(duckdb_warehouse, "select net_sales from marts.fct_orders") == [
        (1,)
    ]
