"""The serving views read what the lake holds at the published snapshot, and a
second publish links the files it did not change."""

import json
import os
import uuid
from pathlib import Path
from typing import Any

import duckdb
import pytest
from lake_support import attach, built_lake, generation_files, lake_rows, orders
from warehouses_support import forget_tables, served_path

from metrics_book_runner.warehouses import WarehouseRefusal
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


def test_what_is_served_equals_the_lake_row_for_row_and_column_for_column(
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
    # The tables anfra reads, then the views that answer when those cannot.
    for reader in ("tables", "views"):
        if reader == "views":
            forget_tables(warehouse)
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
                warehouse,
                query.format("lake.marts").replace("lake.marts.", "lake.marts."),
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


def emitted(plan: dict[str, Any]) -> dict[str, int]:
    """Rows each Parquet scan of a profiled query passed on, by mart."""
    found: dict[str, int] = {}
    if plan["name"] == "READ_PARQUET":
        # A one-file mart's scan names the generation's empty file after its own.
        mart = Path(plan["extra_info"]["Filename(s)"].split(",")[0]).parent.name
        found[mart] = plan["intermediate_rows"]
    for child in plan.get("children", []):
        found.update(emitted(child))
    return found


def test_a_join_on_a_sorted_key_filters_the_fact_in_its_scan(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    # With a schema map DuckDB reads no footer when it binds a view. Unless the
    # view states its row count it plans the scan as 0 rows, builds the join's
    # hash table from the fact, and reads every row of it.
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
            for name in ("m_order_lines", "m_orders")
        },
    }
    built_lake(
        warehouse,
        {
            "m_order_lines": "select 'o' || lpad((i // 2)::varchar, 7, '0') "
            "as order_id, i % 7 as net from range(600000) t(i) order by i",
            "m_orders": "select 'o' || lpad(i::varchar, 7, '0') as order_id, "
            "date '2020-01-01' + (i // 1000)::int as created from range(300000) t(i)",
        },
    )
    warehouse.publish(A, export_models=(), manifest=manifest)
    forget_tables(warehouse)
    query = (
        "select sum(l.net) from marts.m_orders o join marts.m_order_lines l "
        "on l.order_id = o.order_id "
        "where o.created between date '2020-03-01' and date '2020-03-10'"
    )
    profile = tmp_path / "profile.json"
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        explained = connection.execute("explain select * from marts.m_order_lines")
        assert "~600,000 rows" in explained.fetchall()[0][1]
        connection.execute("set enable_profiling = 'json'")
        connection.execute("set profiling_output = ?", [str(profile)])
        answer = connection.execute(query).fetchall()
    assert answer == lake_rows(warehouse, query.replace("marts.", "lake.marts."))
    # The window holds 10,000 orders and their 20,000 lines. The join filters the
    # scan by a hash of the keys, which lets a few of the other 580,000 through.
    [plan] = json.loads(profile.read_text())["operator"]
    assert 20_000 <= emitted(plan)["m_order_lines"] < 30_000


def test_a_record_without_row_counts_still_serves_its_views(tmp_path: Path) -> None:
    from metrics_book_runner.warehouses import lake

    def record(**counted: int) -> dict[str, Any]:
        item = {
            "path": f"m/ducklake-{uuid.UUID(int=1)}.parquet",
            "file": "0.parquet",
            "size": 1,
            "sha256": "",
        }
        return {
            "files": {"m": [{**item, **counted}]},
            "schema": {
                "m": [{"field_id": 1, "name": "id", "type": "INTEGER", "default": None}]
            },
        }

    with duckdb.connect() as connection:
        older = lake.marts_from_record(record(), ["m"])["m"]
        assert older.files[0].rows is None
        body = lake.view_sql(connection, older, [Path("/data/marts/r/m/0.parquet")])
        assert "explicit_cardinality" not in body
        newer = lake.marts_from_record(record(rows=5), ["m"])["m"]
        body = lake.view_sql(connection, newer, [Path("/data/marts/r/m/0.parquet")])
        assert body.endswith(", explicit_cardinality = 5)")
        assert lake.record_of({"m": newer}, {"m": [""]})["files"]["m"][0]["rows"] == 5
        huge = lake.marts_from_record(record(rows=2**62), ["m"])["m"]
        huge = lake.LakeMart("m", huge.columns, huge.files * 4)
        # Binding reads no file, so a placeholder serves to create the view.
        paths = [tmp_path / f"{index}.parquet" for index in range(4)]
        for path in paths:
            path.write_bytes(b"not parquet")
        body = lake.view_sql(connection, huge, paths)
        assert body.endswith(f", explicit_cardinality = {2**62})")
        connection.execute(f"create view capped as {body}")
    for wrong in (-1, "5", 5.0, True):
        with pytest.raises(WarehouseRefusal, match="lake_refused"):
            lake.marts_from_record(record(rows=wrong), ["m"])  # type: ignore[arg-type]
