"""Publish treats the lake's catalog as input a step wrote (D4 3.1 to 3.5, D11).

Each hostile catalog here is a real lake, built and compacted by `lake_maintain`,
then edited with plain DuckDB, no extension, the way a step could edit it.
Publish must refuse it with `publish.lake_refused` before anything is served:
no generation folder, no serving file, no switch.
"""

import copy
import json
import os
import stat
import uuid
from pathlib import Path
from typing import Any

import duckdb
import pytest
from warehouses.lake_support import (
    attach,
    built_lake,
    generation_files,
    lake_rows,
    maintain,
    orders,
    prepare,
    served_rows,
)
from warehouses_support import PUBLISH_MANIFEST

from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    lake_catalog_child,
)
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

SYNCED = ("model.acme.fct_orders",)
DELETE_FILE = "ducklake-01a25b34-0000-7000-8000-000000000001.parquet"


def catalog(warehouse: DuckdbWarehouse, statement: str, **values: object) -> None:
    """Edits the closed catalog with plain DuckDB, as a step could."""
    with duckdb.connect(str(warehouse.lake.catalog)) as connection:
        connection.execute(statement, values or None)


def latest(warehouse: DuckdbWarehouse) -> int:
    with duckdb.connect(str(warehouse.lake.catalog), read_only=True) as connection:
        value = connection.execute(
            "select max(snapshot_id) from ducklake_snapshot"
        ).fetchone()
    assert value is not None
    return int(value[0])


def lake_files(warehouse: DuckdbWarehouse, mart: str = "fct_orders") -> list[Path]:
    return sorted(Path(warehouse.lake.data_path).rglob(f"marts/{mart}/*.parquet"))


def written(warehouse: DuckdbWarehouse) -> list[Path]:
    """Every file a publish could have written or rendered SQL into."""
    return [
        path
        for path in (
            *warehouse.anfra_config.glob("*serve*"),
            *warehouse.marts.rglob("*"),
        )
        if path.is_file() and path.name != ".serve.lock"
    ]


def refused(warehouse: DuckdbWarehouse, exports: tuple[str, ...] = ()) -> str:
    """Publishes a new run and returns the refused field; nothing is served."""
    return refusal(warehouse, exports).field


def refusal(
    warehouse: DuckdbWarehouse, exports: tuple[str, ...] = ()
) -> WarehouseRefusal:
    before = written(warehouse)
    run = str(uuid.uuid4())
    with pytest.raises(WarehouseRefusal) as caught:
        warehouse.publish(run, manifest=PUBLISH_MANIFEST, export_models=exports)
    assert caught.value.code == "publish.lake_refused", str(caught.value)
    assert caught.value.rule and caught.value.suggestion
    assert warehouse.current_run() is None
    assert not (warehouse.marts / run).exists()
    assert not (warehouse.anfra_config / "served.json").exists()
    assert written(warehouse) == before
    return caught.value


def export_manifest() -> dict[str, Any]:
    """PUBLISH_MANIFEST with fct_orders eligible for a sync: an enforced contract
    and unique, not null tests on its key."""
    manifest = copy.deepcopy(PUBLISH_MANIFEST)
    model = "model.acme.fct_orders"
    manifest["nodes"][model]["config"]["contract"] = {"enforced": True}
    for kind in ("unique", "not_null"):
        manifest["nodes"][f"test.acme.{kind}"] = {
            "resource_type": "test",
            "test_metadata": {"name": kind, "kwargs": {"column_name": "order_id"}},
            "depends_on": {"nodes": [model]},
        }
    return manifest


def published(warehouse: DuckdbWarehouse, exports: tuple[str, ...] = ()) -> str:
    run = str(uuid.uuid4())
    manifest = export_manifest() if exports else PUBLISH_MANIFEST
    warehouse.publish(run, manifest=manifest, export_models=exports)
    assert warehouse.current_run() == run
    if exports:
        record = json.loads((warehouse.marts / run / ".publication.json").read_text())
        assert record["exports"] == ["fct_orders"]
    return run


@pytest.fixture
def lake(duckdb_warehouse: DuckdbWarehouse) -> DuckdbWarehouse:
    """A lake as `lake_maintain` leaves it: fct_orders in one compacted file."""
    built_lake(duckdb_warehouse, orders(7))
    return duckdb_warehouse


PATHS = {
    "schema_absolute": (
        "update ducklake_schema set path = '/etc/', path_is_relative = false "
        "where schema_name = 'marts'",
        "schemas.marts",
    ),
    "schema_not_relative": (
        "update ducklake_schema set path_is_relative = false "
        "where schema_name = 'marts'",
        "schemas.marts",
    ),
    "schema_dotdot": (
        "update ducklake_schema set path = '../' where schema_name = 'marts'",
        "schemas.marts",
    ),
    "table_absolute": (
        "update ducklake_table set path = '/etc/', path_is_relative = false",
        "marts.fct_orders",
    ),
    "table_dotdot": ("update ducklake_table set path = '../../'", "marts.fct_orders"),
    "file_absolute": (
        "update ducklake_data_file set path = '/etc/' || path, "
        "path_is_relative = false",
        "marts.fct_orders",
    ),
    "file_dotdot": (
        "update ducklake_data_file set path = '../' || path",
        "marts.fct_orders",
    ),
    "file_name": (
        "update ducklake_data_file set path = 'served.parquet'",
        "marts.fct_orders",
    ),
    "file_nul": (
        "update ducklake_data_file set path = path || chr(0)",
        "marts.fct_orders",
    ),
}


@pytest.mark.parametrize("case", sorted(PATHS))
def test_publish_refuses_an_absolute_or_dotted_lake_path(
    lake: DuckdbWarehouse, case: str
) -> None:
    statement, field = PATHS[case]
    catalog(lake, statement)
    assert refused(lake).startswith(field)


@pytest.mark.parametrize(
    "statement",
    [
        "update ducklake_data_file set mapping_id = 1",
        "update ducklake_data_file set encryption_key = 'a2V5'",
    ],
    ids=["mapping_id", "encryption_key"],
)
def test_publish_refuses_a_file_by_name_or_an_encrypted_file(
    lake: DuckdbWarehouse, statement: str
) -> None:
    catalog(lake, statement)
    assert refused(lake).startswith("marts.fct_orders")


@pytest.mark.parametrize(
    "statement",
    [
        "update ducklake_metadata set value = '0.9' where key = 'version'",
        "update ducklake_metadata set value = '/tmp/elsewhere/' "
        "where key = 'data_path'",
    ],
    ids=["version", "data_path"],
)
def test_publish_refuses_another_version_or_data_path(
    lake: DuckdbWarehouse, statement: str
) -> None:
    catalog(lake, statement)
    refused(lake)


def delete_file(begin: int, end: int | None, delete_format: str) -> str:
    return (
        "insert into ducklake_delete_file (delete_file_id, table_id, begin_snapshot, "
        "end_snapshot, data_file_id, path, path_is_relative, format, delete_count, "
        "file_size_bytes, footer_size) values (99, 2, "
        f"{begin}, {'null' if end is None else end}, 0, '{DELETE_FILE}', true, "
        f"'{delete_format}', 1, 10, 5)"
    )


@pytest.mark.parametrize("delete_format", ["parquet", "puffin"])
def test_publish_refuses_a_live_delete_file_or_deletion_vector(
    lake: DuckdbWarehouse, delete_format: str
) -> None:
    catalog(lake, delete_file(latest(lake), None, delete_format))
    assert refused(lake) == "marts.fct_orders.delete_files"


def test_publish_accepts_a_stale_delete_file(lake: DuckdbWarehouse) -> None:
    now = latest(lake)
    catalog(lake, delete_file(now - 1, now, "parquet"))
    run = published(lake)
    assert served_rows(lake, "select net_sales from marts.fct_orders") == [(7,)]
    assert generation_files(lake, run, "fct_orders")


def inlined_rows(
    lake: DuckdbWarehouse, begin: int, end: int | None, prefix: str = "_ducklake_"
) -> None:
    catalog(
        lake,
        f"create table ducklake_inlined_data_2_2 ({prefix}row_id bigint, "
        f"{prefix}begin_snapshot bigint, {prefix}end_snapshot bigint, "
        "order_id varchar, net_sales decimal(18, 4))",
    )
    catalog(
        lake,
        "insert into ducklake_inlined_data_2_2 values "
        f"(5, {begin}, {'null' if end is None else end}, 'o9', 99)",
    )
    catalog(
        lake,
        "insert into ducklake_inlined_data_tables values "
        "(2, 'ducklake_inlined_data_2_2', 2)",
    )


def as_version(lake: DuckdbWarehouse, version: str) -> str:
    """Makes the catalog say this version, and answers how it begins the names of the
    snapshot columns where rows are inlined."""
    catalog(
        lake, f"update ducklake_metadata set value = '{version}' where key = 'version'"
    )
    return {"1.0": "", "1.1": "_ducklake_"}[version]


@pytest.mark.parametrize("version", ["1.0", "1.1"])
def test_publish_refuses_a_live_inlined_row(
    lake: DuckdbWarehouse, version: str
) -> None:
    inlined_rows(lake, latest(lake), None, as_version(lake, version))
    assert refused(lake) == "marts.fct_orders.inlined"


@pytest.mark.parametrize("prefix", ["_ducklake_", "_DuckLake_"])
def test_publish_refuses_inlined_rows_with_two_snapshot_columns(
    lake: DuckdbWarehouse, prefix: str
) -> None:
    now = latest(lake)
    inlined_rows(lake, now, None, prefix)
    # Two snapshot columns are refused, in any case of their letters.
    for column in ("begin_snapshot", "end_snapshot"):
        catalog(
            lake,
            f"alter table ducklake_inlined_data_2_2 add column {column} "
            f"bigint default {now + 100}",
        )
    assert refused(lake) == "catalog.parse"


# DuckLake makes none of these in its catalog's file.
NOT_PLAIN_TABLES = {
    "view": "alter table ducklake_tag rename to kept; "
    "create view ducklake_tag as select * from kept",
    "view_in_another_schema": "create schema other; "
    "create view other.one as select 1 as a",
    "computed_column": "alter table ducklake_tag rename to kept; "
    "create table ducklake_tag(object_id bigint, begin_snapshot bigint, "
    "end_snapshot bigint, key varchar, value varchar as (current_database()))",
    "trigger": "create table kept(a int); create trigger planted "
    "after insert on ducklake_snapshot for each statement "
    "insert into main.kept select 1",
    "macro": "create macro double(a) as a * 2",
    "macros_that_hide_macros": "create macro duckdb_functions() as table "
    "select true as internal; create macro duckdb_views() as table "
    "select true as internal",
}


@pytest.mark.parametrize("case", sorted(NOT_PLAIN_TABLES))
def test_publish_refuses_a_catalog_that_is_not_plain_tables(
    lake: DuckdbWarehouse, case: str
) -> None:
    catalog(lake, NOT_PLAIN_TABLES[case])
    found = refusal(lake)
    # The reader's own refusal, and not the end of a reader that fell over.
    assert (found.field, found.value) == ("catalog.parse", "not_plain_tables")


@pytest.mark.parametrize(
    "macro",
    [
        "count_star() as 0",
        "query_table(name) as table select 0 as begin_snapshot, "
        "0 as end_snapshot, 0 as file_id where false",
        "duckdb_tables() as table select 'x' as table_name where false",
        "duckdb_columns() as table select 'x' as column_name where false",
    ],
)
def test_the_reader_counts_with_duckdbs_own_functions(
    lake: DuckdbWarehouse, capfd: pytest.CaptureFixture[str], macro: str
) -> None:
    # Past the refusal above, which keeps such a macro out of a real publish.
    snapshot = latest(lake)
    inlined_rows(lake, snapshot, None)
    catalog(
        lake,
        "create table ducklake_inlined_delete_2 as select data_file_id as file_id, "
        f"0 as row_id, {snapshot} as begin_snapshot from ducklake_data_file",
    )
    catalog(lake, f"create macro {macro}")
    with duckdb.connect(str(lake.lake.catalog), read_only=True) as connection:
        lake_catalog_child.inlined(connection, snapshot)
    answer = [json.loads(line) for line in capfd.readouterr().out.splitlines()]
    assert answer == [
        {"key": "inlined", "rows": [[2, "ducklake_inlined_data_2_2", 1]]},
        {"key": "inlined_deletes", "rows": [[2, 1]]},
    ]


@pytest.mark.parametrize("compacted", [False, True], ids=["as_built", "compacted"])
def test_publish_accepts_the_catalog_of_a_partitioned_mart_built_twice(
    duckdb_warehouse: DuckdbWarehouse, compacted: bool
) -> None:
    """All that a build may put in the catalog: partitions, sort keys, rows added
    and deleted, a new column, comments, and a macro of the lake's own."""
    warehouse = duckdb_warehouse
    rows = (
        "select 'o' || i as order_id, cast(i as decimal(18, 4)) as net_sales, "
        "date '2026-01-01' + cast(i % 90 as integer) as ordered_on "
        "from range({}, {}) as made(i)"
    )
    prepare(warehouse)
    with attach(warehouse) as connection:
        for statement in (
            f"create table lake.marts.fct_orders as {rows.format(0, 0)}",
            "alter table lake.marts.fct_orders set partitioned by "
            "(year(ordered_on), month(ordered_on))",
            "alter table lake.marts.fct_orders set sorted by (ordered_on)",
            f"insert into lake.marts.fct_orders {rows.format(0, 900)}",
            "comment on table lake.marts.fct_orders is 'one row an order'",
            "comment on column lake.marts.fct_orders.net_sales is 'in euro'",
            "create macro lake.marts.double(a) as a * 2",
        ):
            connection.execute(statement)
    if compacted:
        maintain(warehouse)
    published(warehouse)

    # The next build starts from what is served, and adds to it.
    prepare(warehouse)
    with attach(warehouse) as connection:
        connection.execute("alter table lake.marts.fct_orders add column note varchar")
        if compacted:
            # A deleted row is a delete file until the lake is compacted.
            connection.execute("delete from lake.marts.fct_orders where net_sales < 9")
        connection.execute(
            "insert into lake.marts.fct_orders "
            f"select *, 'late' from ({rows.format(900, 1000)})"
        )
    if compacted:
        maintain(warehouse)
    published(warehouse)

    folders = {file.parent.name for file in warehouse.lake.data.rglob("*.parquet")}
    assert {"month=1", "month=2", "month=3"} <= folders
    counted = "select count(*), sum(net_sales), count(note) from {}marts.fct_orders"
    expected = lake_rows(warehouse, counted.format("lake."))
    assert expected[0][0] == (991 if compacted else 1000)
    assert served_rows(warehouse, counted.format("")) == expected


@pytest.mark.parametrize("version", ["1.0", "1.1"])
def test_publish_accepts_a_stale_inlined_row(
    lake: DuckdbWarehouse, version: str
) -> None:
    now = latest(lake)
    inlined_rows(lake, now - 1, now, as_version(lake, version))
    published(lake)
    assert served_rows(lake, "select net_sales from marts.fct_orders") == [(7,)]


def test_publish_refuses_a_live_inlined_delete(lake: DuckdbWarehouse) -> None:
    catalog(
        lake,
        "create table ducklake_inlined_delete_2 (file_id bigint, row_id bigint, "
        "begin_snapshot bigint)",
    )
    catalog(
        lake,
        "insert into ducklake_inlined_delete_2 "
        f"select data_file_id, 0, {latest(lake)} from ducklake_data_file",
    )
    assert refused(lake) == "marts.fct_orders.inlined_deletes"


def column(column_id: int, order: int, name: str, kind: str, parent: int) -> str:
    return (
        f"insert into ducklake_column values ({column_id}, 2, null, 2, {order}, "
        f"'{name}', '{kind}', null, 'NULL', true, {parent}, 'literal', 'duckdb')"
    )


NESTED = {
    "struct": ("struct", [column(3, 1, "a", "int32", 2)]),
    "map": (
        "map",
        [column(3, 1, "key", "int32", 2), column(4, 2, "value", "int32", 2)],
    ),
    "list_of_lists": (
        "list",
        [column(3, 1, "element", "list", 2), column(4, 1, "element", "int32", 3)],
    ),
    "child_of_a_scalar": ("decimal(18,4)", [column(3, 1, "a", "int32", 2)]),
}


@pytest.mark.parametrize("case", sorted(NESTED))
def test_publish_refuses_a_nested_type(lake: DuckdbWarehouse, case: str) -> None:
    kind, children = NESTED[case]
    catalog(
        lake,
        "update ducklake_column set column_type = $kind "
        "where column_name = 'net_sales'",
        kind=kind,
    )
    for child in children:
        catalog(lake, child)
    assert refused(lake).startswith("marts.fct_orders")


@pytest.mark.parametrize(
    "column_type",
    [
        "varchar) as x from read_text('/etc/passwd') --",
        "decimal(18,4)); select 1; --",
        "int32 default (select 1)",
        "VARCHAR",
        "decimal(18,4) ",
        "geometry",
        "unknown",
    ],
)
def test_publish_refuses_a_type_outside_the_supervisor_table_before_rendering(
    lake: DuckdbWarehouse, column_type: str
) -> None:
    catalog(
        lake,
        "update ducklake_column set column_type = $kind where column_name = 'order_id'",
        kind=column_type,
    )
    assert refused(lake).startswith("marts.fct_orders")


@pytest.mark.parametrize(
    "default",
    [
        "1); select 1; --",
        "(select max(net_sales) from marts.fct_orders)",
        "read_text('/etc/passwd')",
    ],
)
def test_publish_refuses_a_default_its_type_cannot_cast(
    lake: DuckdbWarehouse, default: str
) -> None:
    catalog(
        lake,
        "update ducklake_column set initial_default = $value "
        "where column_name = 'net_sales'",
        value=default,
    )
    assert refused(lake).startswith("marts.fct_orders")


def test_a_text_default_carrying_sql_is_served_as_its_literal(
    lake: DuckdbWarehouse,
) -> None:
    """A column added after the file was written reads its default. The default is
    bound as a value, so SQL in it stays text and never runs."""
    text = "x' || (select count(*) from duckdb_tables()) || read_text('/etc/passwd"
    with attach(lake) as connection:
        connection.execute("alter table lake.marts.fct_orders add column note varchar")
    catalog(
        lake,
        "update ducklake_column set initial_default = $value "
        "where column_name = 'note'",
        value=text,
    )
    published(lake)
    assert served_rows(lake, "select note from marts.fct_orders") == [(text,)]


def test_publish_refuses_a_mart_that_is_a_ducklake_view(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    prepare(duckdb_warehouse)
    with attach(duckdb_warehouse) as connection:
        connection.execute(
            "create view lake.marts.fct_orders as select 'o1' as order_id, "
            "cast(7 as decimal(18, 4)) as net_sales"
        )
    assert refused(duckdb_warehouse).startswith("marts.fct_orders")


@pytest.mark.parametrize("planted", ["lake_folder", "data_folder", "mart_folder"])
def test_publish_refuses_a_symlink_in_the_lake_folders(
    lake: DuckdbWarehouse, planted: str, tmp_path: Path
) -> None:
    if planted == "lake_folder":
        link = Path(lake.lake.catalog).parent
    elif planted == "data_folder":
        link = Path(str(lake.lake.data_path).rstrip("/"))
    else:
        (file,) = lake_files(lake)
        link = file.parent
    os.rename(link, tmp_path / "elsewhere")
    os.symlink(tmp_path / "elsewhere", link)
    assert refused(lake)


@pytest.mark.parametrize("planted", ["wal", "fifo_wal", "fifo", "second_link"])
def test_publish_refuses_a_wal_fifo_or_linked_catalog(
    lake: DuckdbWarehouse, planted: str, tmp_path: Path
) -> None:
    catalog_path = Path(lake.lake.catalog)
    wal = catalog_path.with_name(catalog_path.name + ".wal")
    if planted == "wal":
        wal.write_bytes(b"planted write-ahead log")
    elif planted == "fifo_wal":
        os.mkfifo(wal)
    elif planted == "fifo":
        catalog_path.unlink()
        os.mkfifo(catalog_path)
    else:
        os.link(catalog_path, tmp_path / "second")
    assert refused(lake).startswith("catalog")


def test_a_table_outside_the_manifest_gets_no_view_and_no_sealed_file(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    built_lake(
        duckdb_warehouse,
        {**orders(7), "operator_private": "select 'secret' as payload"},
    )
    run = published(duckdb_warehouse)
    generation = duckdb_warehouse.marts / run
    assert sorted(path.name for path in generation.iterdir()) == [
        ".empty.parquet",
        ".lake.ducklake",
        ".marts.json",
        ".publication.json",
        ".serve",
        "fct_orders",
    ]
    assert "operator_private" not in (generation / ".publication.json").read_text()
    payloads = [path.read_bytes() for path in generation.rglob("*.parquet")]
    assert payloads and not any(b"secret" in payload for payload in payloads)
    with pytest.raises(duckdb.CatalogException):
        served_rows(duckdb_warehouse, "select * from marts.operator_private")


def test_a_step_rewriting_the_lake_after_publish_changes_no_served_byte(
    lake: DuckdbWarehouse,
) -> None:
    run = published(lake)
    served = {path: path.read_bytes() for path in lake.marts.rglob("*.parquet")}
    (lake_file,) = lake_files(lake)
    lake_file.write_bytes(b"rewritten by a step")
    catalog(lake, "delete from ducklake_table")
    after = {path: path.read_bytes() for path in lake.marts.rglob("*.parquet")}
    assert after == served
    assert served_rows(lake, "select net_sales from marts.fct_orders") == [(7,)]
    # D3: the next build restores the served catalog, so the edit is gone too.
    prepare(lake)
    assert lake_rows(lake, "select count(*) from lake.marts.fct_orders") == [(1,)]
    assert lake.current_run() == run


def test_an_unchanged_file_is_linked_and_an_export_copy_never_is(
    lake: DuckdbWarehouse,
) -> None:
    first, second = published(lake), published(lake)
    (one,) = generation_files(lake, first, "fct_orders")
    (two,) = generation_files(lake, second, "fct_orders")
    # Same lake path and size and no digest: one sealed inode shared by both.
    assert one.stat().st_ino == two.stat().st_ino and two.stat().st_nlink == 2
    synced = published(lake, SYNCED)
    (three,) = generation_files(lake, synced, "fct_orders")
    assert three.stat().st_nlink == 1 and three.stat().st_ino != one.stat().st_ino
    record = json.loads((lake.marts / synced / ".publication.json").read_text())
    assert record["files"]["fct_orders"][0]["sha256"]
    # The export copy is never a link source for a later generation.
    later = published(lake)
    (four,) = generation_files(lake, later, "fct_orders")
    assert four.stat().st_ino != three.stat().st_ino
    assert three.stat().st_nlink == 1
    assert served_rows(lake, "select net_sales from marts.fct_orders") == [(7,)]


def test_rollback_refuses_a_linked_file_with_more_links_than_generations(
    lake: DuckdbWarehouse,
) -> None:
    first, second, third = published(lake), published(lake), published(lake)
    (shared,) = generation_files(lake, first, "fct_orders")
    assert shared.stat().st_nlink == 3
    assert stat.S_IMODE(shared.stat().st_mode) == 0o640
    # One link more than the generation folders that name the lake path.
    os.link(shared, lake.marts / "planted.parquet")
    history = (lake.anfra_config / "served.json").read_bytes()
    with pytest.raises(WarehouseError, match="export_unsealed_generation"):
        lake.rollback()
    assert lake.current_run() == third
    assert (lake.anfra_config / "served.json").read_bytes() == history
    os.unlink(lake.marts / "planted.parquet")
    assert lake.rollback() == second


def test_rollback_refuses_an_export_copy_with_a_second_link(
    lake: DuckdbWarehouse,
) -> None:
    first = published(lake, SYNCED)
    second = published(lake)
    (copy,) = generation_files(lake, first, "fct_orders")
    os.link(copy, lake.marts / "planted.parquet")
    with pytest.raises(WarehouseError, match="export_unsealed_generation"):
        lake.rollback()
    assert lake.current_run() == second


@pytest.mark.parametrize(
    ("database", "schema"),
    [("build", "marts"), ("lake", "staging"), ("main", "main"), ("lake", "")],
    ids=["build_file", "other_schema", "main", "empty_schema"],
)
def test_publish_refuses_a_mart_built_outside_lake_marts(
    lake: DuckdbWarehouse, database: str, schema: str
) -> None:
    # A project that edits its database macro can build a mart into the build file;
    # the lake still holds an older table of that name and would be served instead.
    manifest = copy.deepcopy(PUBLISH_MANIFEST)
    node = manifest["nodes"]["model.acme.fct_orders"]  # type: ignore[index]
    node["database"], node["schema"] = database, schema
    run = str(uuid.uuid4())
    with pytest.raises(WarehouseRefusal) as refusal:
        lake.publish(run, export_models=(), manifest=manifest)
    assert refusal.value.code == "publish.lake_refused"
    assert not (lake.marts / run).exists()


@pytest.mark.parametrize(
    "name",
    [
        'x"; select 1; --',
        "Order_Id",
        "ORDER_ID",
        "bestillingsnummer\u00e6",
        "\u0430bc",
        "a b",
        "a-b",
        "",
        "1abc",
        "net_sales",
    ],
    ids=[
        "quote_and_sql",
        "mixed_case",
        "upper_case",
        "unicode_letter",
        "cyrillic_lookalike",
        "space",
        "dash",
        "empty",
        "leading_digit",
        "duplicate_of_another_column",
    ],
)
def test_publish_refuses_a_hostile_or_duplicate_column_name(
    lake: DuckdbWarehouse, name: str
) -> None:
    catalog(
        lake,
        "update ducklake_column set column_name = $name where column_name = 'order_id'",
        name=name,
    )
    assert refused(lake).startswith("marts.fct_orders")


@pytest.mark.parametrize("column_id", [0, 2**31, -1, 2**63 - 1])
def test_publish_refuses_a_column_id_outside_int32(
    lake: DuckdbWarehouse, column_id: int
) -> None:
    catalog(
        lake,
        "update ducklake_column set column_id = $id where column_name = 'order_id'",
        id=column_id,
    )
    assert refused(lake).startswith("marts.fct_orders")


def test_publish_refuses_a_duplicate_column_id(lake: DuckdbWarehouse) -> None:
    catalog(
        lake,
        "update ducklake_column set column_id = (select column_id from "
        "ducklake_column where column_name = 'net_sales') "
        "where column_name = 'order_id'",
    )
    assert refused(lake).startswith("marts.fct_orders")


def test_publish_refuses_two_live_marts_schemas(lake: DuckdbWarehouse) -> None:
    catalog(
        lake,
        "insert into ducklake_schema (schema_id, schema_uuid, begin_snapshot, "
        "end_snapshot, schema_name, path, path_is_relative) "
        "select max(schema_id) + 1, uuid(), begin_snapshot, null, 'marts', "
        "'other/', true from ducklake_schema "
        "where schema_name = 'marts' group by begin_snapshot",
    )
    assert refused(lake)
