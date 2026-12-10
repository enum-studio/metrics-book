"""The serving views read what the lake holds at the published snapshot, and a
second publish links the files it did not change."""

import os
import uuid

import duckdb
from lake_support import attach, built_lake, generation_files, lake_rows, orders
from warehouses_support import served_path

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

A, B = str(uuid.uuid4()), str(uuid.uuid4())
MANIFEST = {
    "metadata": {"project_name": "acme"},
    "nodes": {
        f"model.acme.{name}": {
            "resource_type": "model",
            "package_name": "acme",
            "name": name,
            "alias": name,
            "fqn": ["acme", "orders_base", "marts", name],
            "config": {"materialized": "table"},
            "columns": {},
        }
        for name in (
            "m_plain",
            "m_renamed",
            "m_added",
            "m_widened",
            "m_empty",
            "m_list",
        )
    },
}


def served(warehouse: DuckdbWarehouse, sql: str) -> list[tuple[object, ...]]:
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        return connection.execute(sql).fetchall()


def test_every_view_equals_the_lake_row_for_row_and_column_for_column(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    names = ("m_plain", "m_renamed", "m_added", "m_widened", "m_empty", "m_list")
    built_lake(
        warehouse,
        {
            "m_plain": "select 1 as id, 'a' as name union all select 2, 'b'",
            "m_renamed": "select 1 as old_name, 7 as keep",
            "m_added": "select 1 as id",
            "m_widened": "select cast(1 as int) as amount",
            "m_empty": "select 1 as id where false",
            "m_list": "select 1 as id, [1, 2, 3] as scores, ['x', 'y'] as tags",
        },
    )
    warehouse.publish(A, export_models=(), manifest=MANIFEST)
    # A schema change in the next build: a renamed column, an added column with a
    # default, a widened type, a mart emptied and a list column that stays.
    built_lake(warehouse, {}, maintained=False)
    with attach(warehouse) as connection:
        connection.execute(
            "alter table lake.marts.m_renamed rename old_name to new_name"
        )
        connection.execute(
            "alter table lake.marts.m_added add column flag integer default 5"
        )
        connection.execute("insert into lake.marts.m_added (id) values (2)")
        connection.execute("alter table lake.marts.m_widened alter amount type bigint")
        connection.execute("insert into lake.marts.m_widened values (3000000000)")
        connection.execute("delete from lake.marts.m_plain")
    built_lake(warehouse, {}, prepared=False)
    warehouse.publish(B, export_models=(), manifest=MANIFEST)
    for name in names:
        columns = lake_rows(
            warehouse,
            "select column_name, data_type from information_schema.columns "
            f"where table_catalog = 'lake' and table_name = '{name}' "
            "order by ordinal_position",
        )
        assert (
            served(
                warehouse,
                "select column_name, data_type from information_schema.columns "
                f"where table_schema = 'marts' and table_name = '{name}' "
                "order by ordinal_position",
            )
            == columns
        ), name
        listed = ", ".join(column for column, _ in columns)
        query = f"select {listed} from {{}}.{name} order by all"
        assert served(warehouse, query.format("marts")) == lake_rows(
            warehouse, query.format("lake.marts").replace("lake.marts.", "lake.marts.")
        ), name
    assert served(warehouse, "select flag from marts.m_added order by id") == [
        (5,),
        (5,),
    ]
    assert served(warehouse, "select amount from marts.m_widened order by 1") == [
        (1,),
        (3000000000,),
    ]
    assert served(warehouse, "select * from marts.m_plain") == []
    assert served(warehouse, "select scores, tags from marts.m_list") == [
        ([1, 2, 3], ["x", "y"])
    ]
    assert served(warehouse, "select new_name from marts.m_renamed") == [(1,)]


def test_a_second_publish_links_the_files_it_did_not_change_and_copies_new_ones(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    manifest = {
        "metadata": {"project_name": "acme"},
        "nodes": {
            f"model.acme.{name}": {
                "resource_type": "model",
                "package_name": "acme",
                "name": name,
                "alias": name,
                "fqn": ["acme", "orders_base", "marts", name],
                "config": {"materialized": "table"},
                "columns": {},
            }
            for name in ("fct_orders", "dim_customers")
        },
    }
    built_lake(
        warehouse,
        {**orders(1), "dim_customers": "select 'c1' as customer_id"},
    )
    warehouse.publish(A, export_models=(), manifest=manifest)
    # Only fct_orders changes: dim_customers keeps its lake file.
    built_lake(warehouse, orders(2))
    warehouse.publish(B, export_models=(), manifest=manifest)

    [kept_first] = generation_files(warehouse, A, "dim_customers")
    [kept_second] = generation_files(warehouse, B, "dim_customers")
    assert os.path.samefile(kept_first, kept_second)
    assert kept_second.stat().st_nlink == 2
    [old] = generation_files(warehouse, A, "fct_orders")
    [new] = generation_files(warehouse, B, "fct_orders")
    assert not os.path.samefile(old, new)
    assert new.stat().st_nlink == 1
    assert served(warehouse, "select net_sales from marts.fct_orders") == [(2,)]
