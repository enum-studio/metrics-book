"""`copy_raw` holds the cloud owner's credential and moves rows that nothing else has.

It reads only datasets this installation made, writes each table whole or not at all,
replaces nothing that it did not put there, and spends no byte it did not reserve. No
value of a row and no word of the warehouse's reaches a log."""

import json
import os
from dataclasses import replace
from pathlib import Path
from typing import Any

import duckdb
import pyarrow as pa
import pytest
from marts_copy_security_test import HOSTILE_NAMES
from marts_copy_support import SECRET_TEXT
from raw_copy_support import (
    INSTALLATION_LABEL,
    ORDERS,
    RawShop,
    loaded,
    served_shops,
    shop,
    unserved,
)

from metrics_book.output.refusal import RefusalError
from metrics_book.project import Schedule
from metrics_book.project.schedules import effective_schedules, maintenance_refusal
from metrics_book_runner import disk_floor
from metrics_book_runner.context import MARTS_COPY_ENVIRONMENT
from metrics_book_runner.jobs import copy_raw
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    bigquery,
    native,
    raw_copies,
    raw_copy,
    raw_copy_child,
)
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.marts_copy_child import CopyError

__all__ = ["loaded", "served_shops", "shop", "unserved"]
TABLE: dict[str, Any] = {
    "name": "orders",
    "columns": [["order_id", "BIGINT"]],
    "rows": 1,
    "partition": None,
    "sort": [],
    "most_bytes": 10 * 1024**2,
    "schema": "raw_shop",
    "modified": "2026-12-24T00:00:00+00:00",
}


def started(shop: RawShop) -> bool:
    return "raw_copy" in shop.step_names(shop.last)


def rewrite(shop: RawShop, table: str, change: Any) -> None:
    path = shop.cloud.folder / "raw_shop" / f"{table}.arrow"
    with pa.ipc.open_stream(path.read_bytes()) as reader:
        held = reader.read_all()
    changed = change(held)
    with pa.ipc.new_stream(path, changed.schema) as writer:
        writer.write_table(changed)


def test_the_credential_is_in_no_argument_environment_record_or_output(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch, capfd: Any
) -> None:
    key = json.loads(os.environ[OWNER_VARIABLE])["private_key"]
    monkeypatch.setenv("DBT_ENV_SECRET_SHOP", key)
    monkeypatch.setenv("HTTPS_PROXY", "http://192.0.2.1")
    capfd.readouterr()

    shop.copy()

    saw = json.loads((shop.cloud.folder / "saw_0.json").read_text())
    line = key.splitlines()[1]
    # The step did get it.
    assert saw["key_digest"]
    # macOS and Python add names of their own to a process.
    added = {"__CF_USER_TEXT_ENCODING", "LC_CTYPE"}
    assert set(saw["environment"]) - added <= MARTS_COPY_ENVIRONMENT
    assert "-I" in saw["arguments"]
    captured = capfd.readouterr()
    for text in (
        json.dumps(saw),
        json.dumps(shop.ledger.steps, default=str),
        captured.out + captured.err,
    ):
        assert line not in text


@pytest.mark.parametrize(
    ("labels", "owned"),
    [({}, True), ({INSTALLATION_LABEL: "other"}, True), (None, False)],
)
@pytest.mark.parametrize("dataset", ["raw_shop", "raw_elsewhere", "public"])
def test_a_dataset_that_is_not_this_installations_alone_is_not_read(
    shop: RawShop, dataset: str, labels: dict[str, str] | None, owned: bool
) -> None:
    if not shop.cloud.dataset_exists(dataset):
        shop.dataset(dataset)
    meta = shop.cloud._meta(dataset)
    document = json.loads(meta.read_text())
    if labels is not None:
        document["labels"] = labels
    meta.write_text(json.dumps({**document, "owned": owned}))
    for arguments in ({}, {"plan": True}, {"again": True}):
        error = shop.refused(WarehouseRefusal, **arguments)
        assert error.code == "publish_foreign_marts"
        assert not started(shop)
    assert not shop.build_file.exists()


def test_marts_and_staging_are_never_copied(shop: RawShop) -> None:
    shop.copy()
    assert {name.split(".")[0] for name in shop.results()} == {"raw_shop", "public"}
    assert shop.built(
        "select distinct schema_name from duckdb_tables() order by 1"
    ) == [("main",), ("mb_copy_raw",), ("raw_shop",)]


def test_a_wrong_count_changes_nothing(shop: RawShop) -> None:
    shop.copy()
    shop.load_in_cloud([*ORDERS, (4, "cy")])
    shop.cloud.miscount = 1
    error = shop.refused(StepRefusal)
    assert (error.code, error.refused.field) == (
        "copy.rows_differ",
        "raw_shop.customers",
    )
    assert set(shop.results().values()) == {"not_copied"}
    # The rows and the record are the earlier copy's.
    assert shop.built("select name from raw_shop.customers order by 1") == [
        ("ann",),
        ("bo",),
    ]
    assert shop.built(
        "select row_count from mb_copy_raw.copied where table_name = 'customers'"
    ) == [(2,)]
    shop.cloud.miscount = 0
    shop.copy()
    assert shop.built("select count(*) from raw_shop.orders") == [(4,)]


@pytest.mark.parametrize("again", [False, True])
def test_a_first_table_that_fails_leaves_the_whole_schema(
    shop: RawShop, again: bool
) -> None:
    """With `again` the schema is dropped in the first table's transaction."""
    shop.copy()
    shop.load_in_cloud([*ORDERS, (4, "cy")])
    shop.cloud.script(kill="after" if again else "before")
    held = "select count(*) from raw_shop.orders"
    if again:
        shop.cloud.script(stream_error="x", failing_stream="customers")
    with pytest.raises(Exception, match=r"raw_copy|copy\.failed"):
        shop.copy(again=again)
    assert shop.built(held) == [(3,)]
    assert len(shop.built("select * from mb_copy_raw.copied")) == 7


def test_rows_from_somewhere_else_are_never_replaced(shop: RawShop) -> None:
    """The build file of a project that was on duckdb once may hold rows that no
    source and no BigQuery table has."""
    with duckdb.connect(str(shop.build_file)) as connection:
        connection.execute("create schema raw_shop")
        connection.execute("create table raw_shop.old_orders as select 1 as id")
    for arguments in ({}, {"plan": True}):
        error = shop.refused(WarehouseRefusal, **arguments)
        assert (error.code, error.field) == ("copy.raw_in_use", "raw_shop.old_orders")
    assert shop.built("select id from raw_shop.old_orders") == [(1,)]
    shop.copy(again=True)
    assert shop.built(
        "select count(*) from duckdb_tables() where table_name = 'old_orders'"
    ) == [(0,)]


def test_rows_a_load_on_duckdb_added_are_never_replaced(shop: RawShop) -> None:
    shop.copy()
    shop.load(shop.build_file, [*ORDERS, (4, "cy")])
    shop.load_in_cloud([*ORDERS, (4, "cy"), (5, "di")])
    error = shop.refused(WarehouseRefusal)
    assert error.code == "copy.raw_in_use"
    assert shop.built("select max(order_id) from raw_shop.orders") == [(4,)]


def test_a_snapshot_of_the_same_name_is_never_replaced(shop: RawShop) -> None:
    with duckdb.connect(str(shop.build_file)) as connection:
        connection.execute("create table main.order_history as select 1 as id")
        connection.execute("create table main.other as select 1 as id")
    error = shop.refused(WarehouseRefusal)
    assert (error.code, error.field) == ("copy.raw_in_use", "main.order_history")
    shop.copy(again=True)
    assert shop.built("select id from main.other") == [(1,)]


def test_what_dlt_does_not_know_refuses_by_name(shop: RawShop) -> None:
    rewrite(
        shop, "orders", lambda held: held.append_column("by_hand", held.column("shelf"))
    )
    error = shop.refused(WarehouseRefusal, plan=True)
    assert (error.code, error.field) == (
        "copy.raw_unknown",
        "raw_shop.orders.by_hand",
    )
    rewrite(shop, "orders", lambda held: held.drop_columns("by_hand"))
    folder = shop.cloud.folder / "raw_shop"
    (folder / "by_hand.arrow").write_bytes((folder / "orders.arrow").read_bytes())
    error = shop.refused(WarehouseRefusal)
    assert (error.code, error.field) == ("copy.raw_unknown", "raw_shop.by_hand")
    (folder / "by_hand.arrow").unlink()
    (folder / "a_view.sql").write_text("select 1")
    error = shop.refused(WarehouseRefusal)
    assert (error.code, error.field) == ("copy.raw_unknown", "raw_shop.a_view")
    assert not shop.build_file.exists()


@pytest.mark.parametrize("text", ["not json", "{}", '{"name": "shop"}'])
def test_a_stored_schema_dlt_cannot_read_refuses(shop: RawShop, text: str) -> None:
    def spoiled(held: Any) -> Any:
        position = held.schema.get_field_index("schema")
        return held.set_column(position, "schema", pa.array([text], pa.string()))

    rewrite(shop, "_dlt_version", spoiled)
    error = shop.refused(WarehouseRefusal)
    assert (error.code, error.field) == ("copy.raw_unknown", "raw_shop._dlt_version")


def test_the_daily_limit_is_taken_before_a_row_is_read(shop: RawShop) -> None:
    spent = sum(shop.ledger.reserved)
    shop.ledger.daily_limit = spent + 6 * 10 * 1024**2
    error = shop.refused(WarehouseRefusal)
    assert error.code == "warehouse_budget_exhausted"
    # The raw dataset fitted, and the snapshots wait for the next day.
    assert shop.results()["raw_shop.orders"] == "copied"
    assert shop.results()["public.order_history"] == "not_copied"
    assert "order_history" not in shop.queried()
    shop.ledger.daily_limit = None
    shop.copy()
    assert shop.queried() == ["order_history"]


def test_a_query_may_bill_what_was_reserved_and_no_more(shop: RawShop) -> None:
    shop.copy()
    saw = json.loads((shop.cloud.folder / "saw_0.json").read_text())
    assert {query["maximum_bytes_billed"] for query in saw["queries"]} == {10 * 1024**2}
    assert all(query["job_retry"] is None for query in saw["queries"])


def test_a_table_over_the_cap_of_a_query_refuses_before_anything(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = dict(shop.project.stack.warehouse.settings)
    shop.use("bigquery", **{**settings, "max_bytes_billed_per_query": 1024})
    error = shop.refused(StepRefusal, plan=True)
    assert error.code == "copy.over_limit"
    assert "raw_shop.customers" in error.refused.rule


def test_a_disk_without_room_refuses_before_a_byte_is_reserved(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    reserved = list(shop.ledger.reserved)
    monkeypatch.setattr(raw_copy, "free_bytes", lambda target: 1)
    monkeypatch.setattr(disk_floor, "free_bytes", lambda target: 1)
    error = shop.refused(StepRefusal)
    assert error.code == "build.disk_floor"
    assert shop.ledger.reserved == reserved
    assert not started(shop)


@pytest.mark.parametrize("suffix", ["", ".wal"])
def test_a_link_in_the_build_files_place_is_not_followed(
    shop: RawShop, tmp_path: Path, suffix: str
) -> None:
    target = tmp_path / "elsewhere"
    target.write_bytes(b"")
    Path(f"{shop.build_file}{suffix}").symlink_to(target)
    with pytest.raises(WarehouseError, match="build_file_unsafe"):
        shop.copy()
    with pytest.raises(SystemExit):
        raw_copy_child.open_build(shop.build_file, "512MB", 1)
    assert target.read_bytes() == b""


@pytest.mark.parametrize(
    "script",
    [
        {"stream_error": f"a row said {SECRET_TEXT}"},
        {"query_error": "invalidQuery", "status": 400},
    ],
)
def test_the_warehouses_own_words_reach_no_log(
    shop: RawShop, script: dict[str, Any], capfd: Any
) -> None:
    shop.cloud.script(**script)
    error = shop.refused(StepRefusal)
    assert error.code == "copy.failed"
    captured = capfd.readouterr()
    assert SECRET_TEXT not in captured.out + captured.err + str(error)
    assert SECRET_TEXT not in json.dumps(shop.ledger.steps, default=str)


def test_a_value_its_column_would_change_drops_the_table(shop: RawShop) -> None:
    """A wei column holds whole numbers here; DuckDB would round this one."""

    def half(held: Any) -> Any:
        position = held.schema.get_field_index("units")
        kind = held.schema.field("units").type
        text = pa.array(["0.5"] * held.num_rows).cast(pa.decimal128(38, 1)).cast(kind)
        return held.set_column(position, "units", text)

    rewrite(shop, "orders", half)
    error = shop.refused(StepRefusal)
    assert (error.code, error.refused.field, error.refused.value) == (
        "copy.failed",
        "raw_shop.orders",
        "write_failed",
    )
    assert shop.results()["raw_shop.orders"] == "not_copied"


def test_each_word_the_child_can_say_has_its_sentence() -> None:
    assert set(raw_copy.FAILURES) | {raw_copy.marts_copy.ROWS_DIFFER} == set(
        raw_copy_child.CODES
    )


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_a_name_that_is_not_plain_reaches_no_statement(name: str) -> None:
    good = raw_copy_child.Table(**TABLE)
    for table in (
        replace(good, name=name),
        replace(good, schema=name),
        replace(good, columns=[[name, "BIGINT"]]),
        replace(good, added=[[name, "BIGINT"]]),
    ):
        with pytest.raises(WarehouseError):
            raw_copy_child.create_statement(table)


@pytest.mark.parametrize("kind", ["", "BIGINT); drop table x; --", "STRUCT(a INT)"])
def test_a_type_outside_the_list_reaches_no_statement(kind: str) -> None:
    good = raw_copy_child.Table(**TABLE)
    for table in (
        replace(good, columns=[["order_id", kind]]),
        replace(good, added=[["other", kind]]),
    ):
        with pytest.raises(CopyError):
            raw_copy_child.create_statement(table)
    with pytest.raises(CopyError):
        replace(good, compared={"order_id": kind}).written("order_id", "BIGINT")


@pytest.mark.parametrize(
    "answer",
    [
        None,
        [],
        [[], [], []],
        [[["raw_shop", "orders", "1"]], []],
        [[["raw_shop", "orders", True]], []],
        [[], [["raw_shop", "orders", "x", 1]]],
    ],
)
def test_an_answer_about_the_build_file_with_another_shape_refuses(answer: Any) -> None:
    with pytest.raises(native.WarehouseRefusalError):
        raw_copies.read_held(answer)


@pytest.mark.parametrize("trigger", ["schedule", "deploy", "bench"])
def test_only_a_person_starts_it(shop: RawShop, trigger: str) -> None:
    shop.ledger.trigger = trigger
    error = shop.refused(RefusalError)
    assert error.refusals[0].code == "copy.raw_started_by_hand"
    assert not shop.build_file.exists()


def test_a_schedule_of_it_is_refused_and_left_out() -> None:
    schedule = Schedule("copy_raw", "0 2 * * *", 600)
    refusal = maintenance_refusal(schedule, 0)
    assert refusal is not None and refusal["code"] == "copy.raw_started_by_hand"
    assert schedule not in effective_schedules([schedule])


def test_the_job_asks_the_warehouse_and_knows_no_type() -> None:
    assert "bigquery" not in Path(copy_raw.__file__).read_text().lower()


def test_no_process_of_the_project_is_left_when_the_build_file_is_read(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    order: list[str] = []
    module = "metrics_book_runner.warehouses.cloud_build"
    monkeypatch.setattr(f"{module}.end_step_processes", lambda: order.append("ended"))
    held, credential = DuckdbWarehouse.raw_held, bigquery.credential_info
    monkeypatch.setattr(
        DuckdbWarehouse,
        "raw_held",
        lambda *asked: order.append("held") or held(*asked),
    )
    monkeypatch.setattr(
        bigquery,
        "credential_info",
        lambda *asked: order.append("credential") or credential(*asked),
    )
    shop.copy()
    assert order[:2] == ["ended", "held"]
    assert "credential" in order[2:]


def test_a_live_process_keeps_the_credential_from_the_step(
    shop: RawShop, monkeypatch: pytest.MonkeyPatch
) -> None:
    def alive() -> None:
        raise StepRefusal(
            "copy.step_alive", field="lane", value="build", rule="r", suggestion="s"
        )

    monkeypatch.setattr(raw_copy, "refuse_live_steps", alive)
    given: list[str] = []
    monkeypatch.setattr(raw_copy.marts_copy, "run_copy_step", given.append)
    assert shop.refused(StepRefusal).code == "copy.step_alive"
    assert given == [] and not started(shop)


def test_a_macro_in_the_build_file_takes_no_part_in_the_copy(shop: RawShop) -> None:
    """Project code can write the file. A macro there may have a built-in's name."""
    rewrite(
        shop,
        "orders",
        lambda held: held.set_column(
            held.schema.get_field_index("shelf"),
            "shelf",
            pa.array([2**40] * held.num_rows, pa.int64()),
        ),
    )
    shop.build_file.parent.mkdir(exist_ok=True)
    with duckdb.connect(str(shop.build_file)) as connection:
        for macro in (
            "error(x) as null",
            "now() as timestamptz '2000-01-01'",
            "count(x) as 3",
        ):
            connection.execute(f"create macro main.{macro}")
    assert shop.refused(StepRefusal).code == "copy.failed"
    assert shop.built("select * from duckdb_tables() where table_name = 'orders'") == []


def test_no_sql_in_the_build_file_reaches_a_file_or_a_host(
    shop: RawShop, tmp_path: Path
) -> None:
    connection = raw_copy_child.open_build(tmp_path / "b.duckdb", "200MB", 1)
    with connection, pytest.raises(duckdb.PermissionException):
        connection.execute(f"select * from read_text('{__file__}')")
    # A view is SQL of the project's. What the file holds is asked of tables alone.
    shop.build_file.parent.mkdir(exist_ok=True)
    with duckdb.connect(str(shop.build_file)) as made:
        made.execute("create schema raw_shop")
        made.execute("create view raw_shop.planted as select error('it ran') as x")
    assert shop.warehouse.serve.raw_held(["raw_shop"]).tables == {}


def test_stored_schemas_over_the_limit_are_not_read(shop: RawShop) -> None:
    build = shop.warehouse.build
    with pytest.raises(WarehouseRefusal) as refused:
        build.stored_schemas("raw_shop", bigquery.MOST_STORED_SCHEMA_BYTES + 1)
    assert refused.value.field == "raw_shop._dlt_version"
