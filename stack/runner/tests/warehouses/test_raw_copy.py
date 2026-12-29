"""`copy_raw`: a project on BigQuery takes its raw data and its dbt snapshots with it to
DuckDB, and goes on from there."""

import json
import shutil
from decimal import Decimal

import duckdb
import pytest
from raw_copy_support import (
    ORDERS,
    SETTINGS,
    SNAPSHOT,
    RawShop,
    loaded,
    served_shops,
    shop,
    unserved,
    version,
)
from warehouses_support import mart_node

from metrics_book.output.refusal import RefusalError
from metrics_book_runner.jobs import transform
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.cloud_source import SourceColumn
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.raw_copies import Held
from metrics_book_runner.warehouses.raw_copy import must_compare

__all__ = ["loaded", "served_shops", "shop", "unserved"]
# Before a test puts its stand-in there.
REAL_DBT = transform.DBT


def test_a_source_goes_on_from_the_copied_position(shop: RawShop) -> None:
    said = shop.copy()
    assert set(shop.results().values()) == {"copied"}
    assert shop.step(shop.last, "raw_copy")["kind"] == "ops"
    before = shop.built("select table_name, sql from duckdb_tables() order by 1")
    versions = shop.built("select version_hash from raw_shop._dlt_version")
    assert said["snapshots_not_built"] == []

    shop.load(shop.build_file, [*ORDERS, (4, "cy")])

    assert shop.built("select order_id from raw_shop.orders order by 1") == [
        (1,),
        (2,),
        (3,),
        (4,),
    ]
    assert shop.built("select name from raw_shop.customers order by 1") == [
        ("ann",),
        ("bo",),
        ("cy",),
    ]
    # dlt found its schema and its tables, so it changed neither.
    assert (
        shop.built("select table_name, sql from duckdb_tables() order by 1") == before
    )
    assert shop.built("select version_hash from raw_shop._dlt_version") == versions


def test_every_value_arrives_in_the_column_dlt_would_have_made(shop: RawShop) -> None:
    shop.copy()
    with duckdb.connect(str(shop.build_file), read_only=True) as connection:
        connection.execute("set TimeZone = 'UTC'")
        connection.execute(f"attach '{shop.cloud_file}' as loaded (read_only)")
        tables = connection.execute(
            "select table_name from duckdb_tables() "
            "where database_name = 'loaded' and schema_name = 'raw_shop'"
        ).fetchall()
        assert len(tables) == 6
        columns = (
            "select table_name, column_name, data_type, is_nullable "
            "from duckdb_columns() where schema_name = 'raw_shop' and database_name = ?"
            " order by table_name, column_index"
        )
        assert (
            connection.execute(columns, ["build"]).fetchall()
            == connection.execute(columns, ["loaded"]).fetchall()
        )
        for (table,) in tables:
            copied, loaded = (
                connection.sql(f'select * from {place}.raw_shop."{table}"').fetchall()
                for place in ("build", "loaded")
            )
            assert copied and sorted(copied, key=repr) == sorted(loaded, key=repr)
    assert shop.built("select units, exact, shelf from raw_shop.orders order by 1")[
        0
    ] == (Decimal(10**30 + 1), Decimal("1.000000000000000001"), 1)


def test_the_first_chain_on_duckdb_goes_on_from_everything(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With real dlt and dbt. Order 9 is only in the served mart, and the first name
    of order 1 only in the snapshot."""
    shop.cloud.source([*ORDERS, (9, "eve")])
    served = shop.run()
    shop.copy()
    monkeypatch.setattr(transform, "DBT", REAL_DBT)
    context = shop.load(shop.build_file, [(4, "dee")])
    transform.run(context)
    shop.publish(context)

    assert shop.warehouse.current_run() == context.run_id
    marts = shop.served_marts()
    assert [id for id, _ in marts["fct_orders"]] == [1, 2, 3, 4, 9]
    assert marts["dim_customers"] == [("ann",), ("bo",), ("dee",)]
    assert shop.built(
        "select order_id, customer, dbt_valid_to is null from main.order_history "
        "order by all"
    ) == [
        (1, "al", False),
        (1, "ann", True),
        (2, "bo", True),
        (3, "ann", True),
        (4, "dee", True),
    ]
    assert shop.roll_back() == served
    assert [id for id, _ in shop.served_marts()["fct_orders"]] == [1, 2, 3, 9]


def test_a_copy_that_stopped_goes_on_with_what_is_left(shop: RawShop) -> None:
    shop.cloud.script(stream_error="a row said it", failing_stream="_dlt_loads")
    error = shop.refused(StepRefusal)
    assert (error.code, error.refused.field) == ("copy.failed", "raw_shop._dlt_loads")
    first = shop.results()
    assert {name for name, result in first.items() if result == "not_copied"} == {
        "raw_shop._dlt_loads",
        "raw_shop._dlt_pipeline_state",
        "public.order_history",
    }
    assert shop.built(
        "select count(*) from duckdb_tables() where table_name = '_dlt_loads'"
    ) == [(0,)]

    shop.cloud.script()
    shop.copy()

    assert set(shop.queried()) == {"_dlt_loads", "_dlt_pipeline_state", "order_history"}
    assert shop.results() == {
        name: "copied" if result == "not_copied" else "skipped"
        for name, result in first.items()
    }
    shop.copy()
    assert shop.queried() == []


def test_what_stopped_a_copy_is_said_when_the_build_file_says_nothing(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    answers = [Held({}, {})]

    def held(warehouse: DuckdbWarehouse, schemas: object) -> Held:
        if not answers:
            raise WarehouseError("build_file_unsafe")
        return answers.pop()

    monkeypatch.setattr(DuckdbWarehouse, "raw_held", held)
    shop.cloud.script(stream_error="stop", failing_stream="orders")
    assert shop.refused(StepRefusal).code == "copy.failed"
    assert not answers


def test_a_position_is_copied_after_the_rows_it_speaks_of(shop: RawShop) -> None:
    shop.copy()
    order = [name for name in shop.queried() if name != "order_history"]
    assert order[-3:] == ["_dlt_version", "_dlt_loads", "_dlt_pipeline_state"]
    assert set(order[:-3]) == {"orders", "orders__lines", "customers"}


def test_what_a_load_changed_since_is_copied_again(shop: RawShop) -> None:
    """A table skipped for its old copy, beside a newer position, would lose the rows
    between them for good."""
    shop.copy()
    shop.load_in_cloud([*ORDERS, (4, "ann")])
    shop.copy()
    results = shop.results()
    assert results["raw_shop.orders"] == results["raw_shop._dlt_loads"] == "copied"
    assert results["raw_shop._dlt_version"] == "skipped"
    assert results["public.order_history"] == "skipped"
    shop.load(shop.build_file, [*ORDERS, (4, "ann"), (5, "bo")])
    assert shop.built("select order_id from raw_shop.orders order by 1") == [
        (id,) for id in range(1, 6)
    ]


def test_again_copies_every_table(shop: RawShop) -> None:
    shop.copy()
    shop.copy(again=True)
    assert set(shop.results().values()) == {"copied"}
    assert len(shop.queried()) == 7
    assert shop.built("select count(*) from raw_shop.orders") == [(3,)]


def test_again_that_stops_leaves_no_old_table_for_the_next_run(shop: RawShop) -> None:
    shop.copy()
    shop.cloud.script(stream_error="stop", failing_stream="_dlt_loads")
    shop.refused(StepRefusal, again=True)
    assert shop.results()["raw_shop._dlt_pipeline_state"] == "not_copied"
    shop.cloud.script()
    shop.copy()
    assert set(shop.queried()) == {"_dlt_loads", "_dlt_pipeline_state"}


def test_the_plan_says_what_it_takes_and_writes_nothing(
    shop: RawShop, capfd: pytest.CaptureFixture[str]
) -> None:
    reserved = list(shop.ledger.reserved)
    said = shop.copy(plan=True)
    assert not shop.build_file.exists()
    assert "raw_copy" not in shop.step_names(shop.last)
    assert shop.queried() == []
    assert shop.ledger.reserved == reserved
    orders = next(each for each in said["tables"] if each["table"] == "raw_shop.orders")
    assert orders["into"] == "raw_shop.orders"
    assert (orders["rows"], orders["result"]) == (3, "to_copy")
    assert orders["billed_bytes"] == 10 * 1024**2
    assert said["billed_bytes"] == 7 * 10 * 1024**2
    assert said["needed_disk_bytes"] == sum(each["bytes"] for each in said["tables"])
    assert said["free_disk_bytes"] > 0
    assert "snapshot" in said["note"]
    assert json.loads(capfd.readouterr().out.split("models\n")[-1]) == said
    assert all(most == 10 * 1024**2 for most in shop.cloud.stored_reads)

    shop.copy()
    assert {each["result"] for each in shop.copy(plan=True)["tables"]} == {"skipped"}


def test_a_snapshot_with_a_schema_of_its_own_keeps_it(shop: RawShop) -> None:
    path = shop.project.root / "transform/snapshots/order_history.sql"
    path.write_text(
        SNAPSHOT.format(name="order_history", own=", schema='history'").strip()
    )
    shop.run()
    assert shop.copy()["snapshots_not_built"] == ["history.order_history"]
    shop.snapshot_in_cloud([version(1, "ann")], dataset="history")
    shop.copy()
    assert shop.built("select order_id from history.order_history") == [(1,)]
    assert shop.queried() == ["order_history"]


def test_a_staging_dataset_is_no_raw_dataset(shop: RawShop) -> None:
    shop.dataset("raw_shop_staging")
    source = shop.cloud.folder / "raw_shop"
    for name in ("_dlt_version", "orders"):
        shutil.copy(source / f"{name}.arrow", source.parent / "raw_shop_staging")
    assert {name.split(".")[0] for name in shop.copy() and shop.results()} == {
        "raw_shop",
        "public",
    }


@pytest.mark.parametrize("kind", ["TINYINT", "HUGEINT", "TIMESTAMP_S", "TIMESTAMP_NS"])
def test_a_column_that_may_not_hold_every_value_is_compared(kind: str) -> None:
    lake = "BIGINT" if "INT" in kind else "TIMESTAMP WITH TIME ZONE"
    assert must_compare("raw_shop.orders", SourceColumn("a", lake, lake), kind)


@pytest.mark.parametrize(
    ("declared", "lake", "text", "kind"),
    [
        ("NUMERIC(38, 9)", "DECIMAL(38, 9)", False, "DECIMAL(38,2)"),
        ("NUMERIC(31, 2)", "DECIMAL(31, 2)", False, "DECIMAL(18,2)"),
        ("BIGNUMERIC", "VARCHAR", True, "DECIMAL(38,9)"),
        ("STRING", "VARCHAR", False, "DECIMAL(38,0)"),
        ("ARRAY<STRING>", "VARCHAR[]", False, "JSON"),
        ("RECORD", "", False, "JSON"),
        ("DATETIME", "TIMESTAMP", False, "TIMESTAMP WITH TIME ZONE"),
    ],
)
def test_a_type_that_cannot_hold_the_values_refuses(
    declared: str, lake: str, text: bool, kind: str
) -> None:
    column = SourceColumn("a", declared, lake, as_text=text)
    with pytest.raises(WarehouseRefusal, match=r"raw_shop.orders.a is") as refused:
        must_compare("raw_shop.orders", column, kind)
    assert refused.value.code == "copy.type_refused"


@pytest.mark.parametrize("arguments", [{"plan": 1}, {"tables": True}, {"again": "yes"}])
def test_an_argument_it_does_not_know_refuses(
    shop: RawShop, arguments: dict[str, object]
) -> None:
    error = shop.refused(RefusalError, **arguments)
    assert error.refusals[0].code == "copy.raw_argument"


def test_a_project_on_duckdb_is_told_what_to_do(shop: RawShop) -> None:
    shop.use("duckdb", path=str(shop.build_file))
    error = shop.refused(WarehouseRefusal)
    assert error.code == "copy.raw_warehouse"
    assert "mbr run chain" in error.suggestion


def test_nothing_served_names_no_snapshot_so_it_refuses(unserved: RawShop) -> None:
    assert unserved.refused(WarehouseRefusal).code == "copy.raw_nothing_served"


def test_a_run_in_the_cloud_after_the_copy_refuses_the_first_chain(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Order 4 is in the served marts and not in the copy. The next load would bring it
    again, and a mart that adds what a load brought would hold it twice."""
    shop.copy()
    shop.load_in_cloud([*ORDERS, (4, "cy")])
    served = shop.run()
    shop.copy(plan=True)
    shop.use("duckdb", path=str(shop.build_file))
    context = shop.context()

    with pytest.raises(WarehouseRefusal) as refused:
        context.warehouse.refuse_unreadable_served_generation(context)
    assert refused.value.code == "copy.raw_outdated"
    assert refused.value.value == served
    # Building from nothing adds no row to an old one. Part of the project would.
    for arguments, passes in (
        ({"full_refresh": True}, True),
        ({"full_refresh": True, "select": "fct_orders"}, False),
    ):
        context.args = arguments
        if passes:
            context.warehouse.refuse_unreadable_served_generation(context)
        else:
            with pytest.raises(WarehouseRefusal, match=r"copy\.raw_outdated"):
                context.warehouse.refuse_unreadable_served_generation(context)

    # A transform on its own asks too, before dbt starts.
    monkeypatch.setattr(transform, "DBT", REAL_DBT)
    alone = shop.context()
    with pytest.raises(WarehouseRefusal, match=r"copy\.raw_outdated"):
        transform.run(alone)
    assert "dbt build" not in shop.step_names(alone)

    shop.use("bigquery", **SETTINGS)
    shop.copy()
    shop.use("duckdb", path=str(shop.build_file))
    after = shop.context()
    after.warehouse.refuse_unreadable_served_generation(after)


def test_a_later_copy_that_stopped_refuses_the_first_chain(shop: RawShop) -> None:
    shop.copy()
    shop.cloud.script(stream_error="stop", failing_stream="_dlt_loads")
    shop.refused(StepRefusal, again=True)
    shop.use("duckdb", path=str(shop.build_file))
    context = shop.context()
    # A load would bring the copied rows again, because dlt's position is not there.
    for arguments in ({}, {"full_refresh": True}):
        context.args = arguments
        with pytest.raises(WarehouseRefusal, match=r"copy\.raw_outdated") as refused:
            context.warehouse.refuse_unreadable_served_generation(context)
        deletes = f"delete {shop.build_file} and {shop.build_file}.*, then"
        assert deletes in refused.value.suggestion
    shop.build_file.unlink()
    context.warehouse.refuse_unreadable_served_generation(context)


@pytest.mark.parametrize("own", [None, False])
def test_a_whole_rebuild_passes_unless_a_mart_keeps_its_rows(
    shop: RawShop, own: bool | None
) -> None:
    """dbt adds to a mart that sets full_refresh to false whatever the run says. Only
    the parsed project shows it, so prepare_lake asks."""
    shop.use("duckdb", path=str(shop.build_file))
    context = shop.context()
    context.args = {"full_refresh": True}
    node = mart_node("fct_orders", [], package="shop", materialized="incremental")
    node["config"]["full_refresh"] = own
    manifest = {
        "metadata": {"project_name": "shop"},
        "nodes": {"model.shop.fct_orders": node},
    }
    context.warehouse.refuse_unreadable_served_generation(context)
    asked = context.warehouse._refuse_outdated_copy
    if own is None:
        asked(context, manifest)
    else:
        with pytest.raises(WarehouseRefusal, match=r"copy\.raw_outdated"):
            asked(context, manifest)


def test_the_plan_names_the_incremental_models_that_start_again(shop: RawShop) -> None:
    assert shop.copy(plan=True)["incremental_models_not_copied"] == []
    (model,) = (shop.project.root / "transform/models").rglob("stg_orders.sql")
    text = model.read_text()
    assert "materialized='table'" in text
    model.write_text(text.replace("materialized='table'", "materialized='incremental'"))
    shop.run()
    assert shop.copy(plan=True)["incremental_models_not_copied"] == ["stg_orders"]
