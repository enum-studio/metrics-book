"""The marts as DuckDB tables: what anfra reads is a copy of the sealed Parquet,
so a copy that is not the one publish recorded is never served, and a publish that
cannot make one leaves the last run served (docs/security/threat_model.md, B5)."""

import hashlib
import json
import logging
import os
import shutil
import stat
from collections.abc import Callable, Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import duckdb
import pytest
from duckdb import ColumnExpression, ConstantExpression, FunctionExpression
from warehouses.lake_support import (
    ORDERS,
    Step,
    built_lake,
    generation_files,
    lake_rows,
    served_rows,
)
from warehouses_support import (
    ORDER_COLUMNS,
    PUBLISH_MANIFEST,
    forget_tables,
    mart_node,
    orders_manifest,
    served_path,
    tables_path,
    views_path,
    write_duckdb_run,
)

from metrics_book.output.codes import BUILD_DISK_FLOOR, PUBLISH_SERVED_TABLES
from metrics_book_runner import disk_floor
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    ServingRefusalError,
    WarehouseError,
    WarehouseRefusal,
    anfra_limits,
    lake_generation,
    lake_step,
    serve_tables,
    serve_tables_child,
)
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

QUERY = "select net_sales from marts.fct_orders"
# How a manifest has anfra open every file, before the run's limits.
OPENED = "?access_mode=read_only&disabled_optimizers=statistics_propagation"
# Another run's limits, as a manifest names them.
LIMITED = (
    "&memory_limit=512MiB&temp_directory=/tmp/anfra_scratch/00000000"
    "&max_temp_directory_size=1MiB"
)
DAILY = (
    "select (i // 1000) as day, i as id, i % 7 as net "
    "from range(300000) t(i) order by i"
)
MANIFEST = {
    "metadata": {"project_name": "acme"},
    "nodes": {
        "model.acme.fct_orders": mart_node("fct_orders", ORDER_COLUMNS),
        "model.acme.fct_daily": mart_node("fct_daily", ()),
    },
}


def publish(warehouse: DuckdbWarehouse, net_sales: int) -> str:
    run = str(uuid4())
    write_duckdb_run(warehouse, run, net_sales)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    return run


def start(warehouse: DuckdbWarehouse, tmp_path: Path) -> None:
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )


def leftovers(warehouse: DuckdbWarehouse) -> list[str]:
    """A table file on the build disk, or a staged generation on the marts' disk."""
    return [
        path.name
        for folder, pattern in (
            (warehouse.lake.folder, ".serve-*"),
            (warehouse.marts, ".publish-*"),
        )
        for path in folder.glob(pattern)
    ]


def flip(path: Path) -> None:
    """Changes one byte and nothing a stat shows: not the size, not the mtime."""
    info = path.stat()
    with path.open("r+b") as stream:
        stream.seek(info.st_size // 2)
        byte = stream.read(1)
        stream.seek(info.st_size // 2)
        stream.write(bytes([byte[0] ^ 0xFF]))
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))


def test_publish_serves_exactly_the_marts_as_tables_its_record_names(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    built_lake(
        warehouse,
        {
            "fct_orders": ORDERS.format(net_sales=7),
            "fct_daily": DAILY,
            "operator_private": "select 'secret' as payload",
        },
    )
    warehouse.publish(run, export_models=(), manifest=MANIFEST)
    path = tables_path(warehouse, run)
    assert served_path(warehouse) == path
    info, folder = path.lstat(), path.parent.lstat()
    assert stat.S_IMODE(info.st_mode) == 0o640 and info.st_nlink == 1
    assert stat.S_IMODE(folder.st_mode) & 0o022 == 0
    assert [item.name for item in path.parent.iterdir()] == ["serve.duckdb"]
    record = json.loads((warehouse.marts / run / ".publication.json").read_text())
    assert record["served_tables"] == {
        "size": info.st_size,
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    }
    with duckdb.connect(str(path), read_only=True) as connection:
        assert sorted(
            connection.execute(
                "select schema_name, table_name from duckdb_tables()"
            ).fetchall()
        ) == [("marts", "fct_daily"), ("marts", "fct_orders")]
        assert connection.execute(
            "select count(*) from duckdb_views() where not internal"
        ).fetchone() == (0,)
        # Each row at its place in the Parquet, whose order the pruning relies on.
        [parquet] = generation_files(warehouse, run, "fct_daily")
        assert connection.execute(
            "select count(*), bool_and(t.id = p.id) from marts.fct_daily t "
            "join read_parquet(?, file_row_number = true) p "
            "on p.file_row_number = t.rowid",
            [str(parquet)],
        ).fetchone() == (300_000, True)
    for text in (b"operator_private", b"secret", str(warehouse.marts).encode()):
        assert text not in path.read_bytes()
    assert leftovers(warehouse) == []
    expected = lake_rows(warehouse, "select * from lake.marts.fct_daily order by id")
    daily = "select * from marts.fct_daily order by id"
    assert served_rows(warehouse, daily) == expected
    forget_tables(warehouse)
    assert served_path(warehouse) == views_path(warehouse, run)
    assert served_rows(warehouse, daily) == expected


def test_readers_stay_on_the_old_run_and_serving_is_free_while_tables_are_built(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    seen: list[object] = []
    compare = serve_tables.refuse_other_contents

    def during(*args: Any, **kwargs: Any) -> None:
        compare(*args, **kwargs)
        # The whole file exists here and nothing has switched; another writer of
        # serving state waits for nobody.
        with warehouse.serving_lock():
            seen.append((warehouse.current_run(), served_rows(warehouse, QUERY)))

    monkeypatch.setattr(serve_tables, "refuse_other_contents", during)
    second = publish(warehouse, 11)
    assert seen == [(first, [(7,)])]
    assert warehouse.current_run() == second
    assert served_rows(warehouse, QUERY) == [(11,)]


def swap_for_link(path: Path) -> None:
    moved = path.with_name("moved.duckdb")
    path.rename(moved)
    path.symlink_to(moved)


def share(path: Path) -> None:
    os.link(path, path.with_name("second.duckdb"))


def open_to_writes(path: Path) -> None:
    path.chmod(0o660)


def replace_with_views(path: Path) -> None:
    """A catalog whose SQL anfra would run with its own file access."""
    path.unlink()
    with duckdb.connect(str(path)) as connection:
        connection.execute("create schema marts")
        connection.execute("create view marts.fct_orders as select 666 as net_sales")
    path.chmod(0o640)


def log_beside(path: Path) -> None:
    """A write-ahead log DuckDB replays when it opens the file, read-only too. The
    file keeps every byte, and its digest with them."""
    folder = path.parent.with_name(".elsewhere")
    folder.mkdir()
    copy = folder / path.name
    shutil.copyfile(path, copy)
    with duckdb.connect(str(copy)) as connection:
        connection.execute("pragma disable_checkpoint_on_shutdown")
        connection.execute("update marts.fct_orders set net_sales = 666")
    log = copy.with_name(copy.name + ".wal")
    log.rename(path.with_name(log.name))
    shutil.rmtree(folder)
    with duckdb.connect(str(path), read_only=True) as replayed:
        assert replayed.execute(QUERY).fetchall() == [(666,)]


def add_file(path: Path) -> None:
    path.with_name("other").write_bytes(b"")


def link_folder(path: Path) -> None:
    folder = path.parent
    moved = folder.with_name(".moved")
    folder.rename(moved)
    folder.symlink_to(moved)


def open_folder_to_writes(path: Path) -> None:
    path.parent.chmod(0o2770)


TAMPERING = [
    flip,
    Path.unlink,
    swap_for_link,
    share,
    open_to_writes,
    replace_with_views,
    lambda path: path.write_bytes(b""),
    lambda path: path.write_bytes(path.read_bytes() + b"x"),
    log_beside,
    add_file,
    link_folder,
    open_folder_to_writes,
]
NAMES = [
    "flipped",
    "missing",
    "link",
    "shared",
    "writable",
    "views",
    "empty",
    "longer",
    "log_beside",
    "other_file",
    "linked_folder",
    "writable_folder",
]


@pytest.mark.parametrize("tamper", TAMPERING, ids=NAMES)
@pytest.mark.parametrize("operation", ["start", "rollback"])
def test_tables_that_do_not_match_their_record_are_never_served(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    tamper: Callable[[Path], object],
    operation: str,
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    if operation == "rollback":
        publish(warehouse, 11)
    tamper(tables_path(warehouse, first))
    with caplog.at_level(logging.WARNING):
        if operation == "start":
            start(warehouse, tmp_path)
        else:
            assert warehouse.rollback() == first
    # The run stays, with the right number, from its own sealed Parquet.
    assert warehouse.current_run() == first
    assert served_path(warehouse) == views_path(warehouse, first)
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert "served_tables_refused" in caplog.text and first in caplog.text
    assert not warehouse.serving_catalog_missing()
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, first)
    # The next publish serves tables again.
    second = publish(warehouse, 13)
    assert served_path(warehouse) == tables_path(warehouse, second)
    assert served_rows(warehouse, QUERY) == [(13,)]


def test_matching_tables_are_served_again_after_a_start_and_a_rollback(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    manifest = warehouse.anfra_config / "data_sources.yml"
    before = manifest.stat().st_ino
    start(warehouse, tmp_path)
    assert manifest.stat().st_ino == before
    publish(warehouse, 11)
    assert warehouse.rollback() == first
    assert served_path(warehouse) == tables_path(warehouse, first)
    assert served_rows(warehouse, QUERY) == [(7,)]
    # Views answer while the file is away, and the file again once it is back.
    path = tables_path(warehouse, first)
    path.rename(path.with_name("away"))
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, first)
    path.with_name("away").rename(path)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == path


def unread(warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Counts the times the warehouse reads a whole table file for its digest."""
    reads: list[str] = []
    copy = warehouse._copy

    def counted(operation: str, *args: Any, **kwargs: Any) -> Any:
        if operation == "hash":
            reads.append(operation)
        return copy(operation, *args, **kwargs)

    monkeypatch.setattr(warehouse, "_copy", counted)
    return reads


def test_a_start_and_a_rollback_do_not_read_untouched_tables_again(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    second = publish(warehouse, 11)
    reads = unread(warehouse, monkeypatch)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == tables_path(warehouse, second)
    assert warehouse.rollback() == first
    assert served_path(warehouse) == tables_path(warehouse, first)
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert reads == []


@pytest.mark.parametrize(
    "state",
    [None, "x", [], [1, 2, 3, 4, 5], [True] * 5, "as_restored"],
    ids=["absent", "text", "short", "other", "booleans", "restored"],
)
def test_tables_without_their_sealed_state_are_read_whole(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    state: object,
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    path = tables_path(warehouse, run)
    record = warehouse.marts / run / ".publication.json"
    document = json.loads(record.read_text())
    assert document["served_tables_state"] == list(serve_tables.inode_state(path))
    if state == "as_restored":
        # The same bytes, mode and times under another inode, as a restore leaves.
        copy = path.parent.with_name("copy")
        shutil.copy2(path, copy)
        os.replace(copy, path)
    else:
        document["served_tables_state"] = state
        if state is None:
            del document["served_tables_state"]
        record.write_text(json.dumps(document))
    reads = unread(warehouse, monkeypatch)
    start(warehouse, tmp_path)
    assert reads == ["hash"]
    assert served_path(warehouse) == path
    flip(path)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, run)


def test_tables_changed_between_their_digest_and_the_switch_are_not_trusted(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    compare = serve_tables.refuse_other_contents

    def changed(marts: Any, path: Path, resources: Any) -> None:
        compare(marts, path, resources)
        flip(path)

    monkeypatch.setattr(serve_tables, "refuse_other_contents", changed)
    run = publish(warehouse, 7)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, run)


def test_tables_replaced_after_the_check_are_not_served(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    publish(warehouse, 11)
    path = tables_path(warehouse, first)
    check = warehouse._checked_tables

    def checked(run: str) -> serve_tables.ServedTables | None:
        found = check(run)
        assert found is not None
        replace_with_views(path)
        return found

    monkeypatch.setattr(warehouse, "_checked_tables", checked)
    assert warehouse.rollback() == first
    assert served_path(warehouse) == views_path(warehouse, first)
    assert served_rows(warehouse, QUERY) == [(7,)]


def test_a_run_published_before_tables_rolls_back_to_its_views(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    forget_tables(warehouse)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, first)
    publish(warehouse, 11)
    assert warehouse.rollback() == first
    assert served_path(warehouse) == views_path(warehouse, first)
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert "served_tables_refused" not in caplog.text


@pytest.mark.parametrize("tamper", [flip, log_beside, add_file])
def test_a_retried_publish_refuses_a_generation_whose_tables_changed(
    duckdb_warehouse: DuckdbWarehouse, tamper: Callable[[Path], object]
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_path(warehouse) == tables_path(warehouse, first)
    tamper(tables_path(warehouse, first))
    with pytest.raises(WarehouseError, match="export_changed"):
        warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)


def refuse_second(
    warehouse: DuckdbWarehouse, code: str, *, manifest: Mapping[str, object]
) -> WarehouseRefusal:
    """Publishes a second run that must refuse, and proves the first is untouched."""
    first = warehouse.current_run()
    before = (warehouse.anfra_config / "data_sources.yml").read_bytes()
    history = (warehouse.anfra_config / "served.json").read_bytes()
    second = str(uuid4())
    with pytest.raises(WarehouseRefusal) as refused:
        warehouse.publish(second, export_models=(), manifest=manifest)
    assert refused.value.code == code
    assert warehouse.current_run() == first
    assert (warehouse.anfra_config / "data_sources.yml").read_bytes() == before
    assert (warehouse.anfra_config / "served.json").read_bytes() == history
    assert not (warehouse.marts / second).exists()
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert leftovers(warehouse) == []
    return refused.value


def test_a_mart_the_writer_cannot_read_refuses_the_publish(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    for path in warehouse.lake.folder.rglob("*.parquet"):
        path.write_bytes(b"x" * path.stat().st_size)
    refusal = refuse_second(warehouse, PUBLISH_SERVED_TABLES, manifest=PUBLISH_MANIFEST)
    assert str(warehouse.marts) not in str(refusal)
    publish(warehouse, 13)
    assert served_rows(warehouse, QUERY) == [(13,)]


def extra(statement: str) -> Callable[[dict[str, Any]], None]:
    def change(request: dict[str, Any]) -> None:
        request["tables"][-1] += f"; {statement}"

    return change


HIDDEN_MACROS = (
    "create macro main.duckdb_functions() as table "
    "select 'x' as function_name, true as internal"
)
CHANGED = {
    "view": extra("create view marts.planted as select 1 as x"),
    "macro": extra("create macro marts.planted() as 1"),
    "sequence": extra("create sequence marts.planted"),
    "type": extra("create type marts.planted as enum ('a')"),
    "schema": extra("create schema planted"),
    "index": extra("create index planted on marts.fct_orders (order_id)"),
    "table": extra("create table marts.planted as select 1 as x"),
    "main_table": extra("create table main.planted as select 1 as x"),
    "missing_table": extra("drop table marts.fct_orders"),
    "row": extra("insert into marts.fct_orders values ('o2', 666)"),
    "column": extra("alter table marts.fct_orders add column planted integer"),
    "type_of_column": extra(
        "alter table marts.fct_orders alter net_sales type varchar"
    ),
    "default": extra("alter table marts.fct_orders alter net_sales set default 666"),
    "constraint": extra("alter table marts.fct_orders alter net_sales set not null"),
    "collation": extra(
        "create or replace table marts.fct_orders as select order_id collate nocase "
        "as order_id, net_sales from marts.fct_orders"
    ),
    "generated_column": extra(
        "create or replace table marts.fct_orders (order_id varchar, "
        "net_sales integer generated always as (666) virtual)"
    ),
    "table_comment": extra("comment on table marts.fct_orders is 'planted'"),
    "column_comment": extra("comment on column marts.fct_orders.order_id is 'planted'"),
    # Named like DuckDB's own, each hides itself and one thing more.
    "macro_that_hides_macros": extra(HIDDEN_MACROS),
    "macro_that_hides_a_view": extra(
        f"{HIDDEN_MACROS}; create view marts.planted as select 1 as x; "
        "create macro main.duckdb_views() as table "
        "select 'x' as view_name, true as internal"
    ),
    "macro_that_hides_a_row": extra(
        f"{HIDDEN_MACROS}; insert into marts.fct_orders values ('o2', 666); "
        "create macro main.count_star() as 1"
    ),
    "macro_that_hides_a_table": extra(
        f"{HIDDEN_MACROS}; create table marts.planted as select 1 as x; "
        "create macro main.duckdb_tables() as table select * "
        "from system.main.duckdb_tables() where table_name <> 'planted'"
    ),
}


@pytest.mark.parametrize("change", CHANGED.values(), ids=CHANGED)
def test_a_file_that_holds_anything_but_the_marts_refuses_the_publish(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    change: Callable[[dict[str, Any]], None],
) -> None:
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    converse = serve_tables.converse

    def writer_misbehaves(request: dict[str, Any], *limits: Any) -> dict[str, Any]:
        if request["operation"] == "build":
            change(request)
        return converse(request, *limits)

    monkeypatch.setattr(serve_tables, "converse", writer_misbehaves)
    refuse_second(warehouse, PUBLISH_SERVED_TABLES, manifest=PUBLISH_MANIFEST)


@pytest.mark.parametrize(
    "statement",
    [
        "create table marts.planted as select content from read_text('{outside}')",
        "copy (select 1) to '{outside}'",
        "attach '{outside}' as other",
        "set enable_external_access = true",
        "install httpfs",
        "load httpfs",
    ],
)
def test_the_writer_reaches_no_file_but_the_generation_and_its_own(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    statement: str,
) -> None:
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    outside = tmp_path / "outside.txt"
    outside.write_text("not the writer's")
    converse = serve_tables.converse

    def reaching(request: dict[str, Any], *limits: Any) -> dict[str, Any]:
        if request["operation"] == "build":
            request["tables"].append(statement.format(outside=outside))
        return converse(request, *limits)

    monkeypatch.setattr(serve_tables, "converse", reaching)
    refuse_second(warehouse, PUBLISH_SERVED_TABLES, manifest=PUBLISH_MANIFEST)
    assert outside.read_text() == "not the writer's"


@pytest.fixture
def tables_later(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every run counts as too large for publish to write its tables."""
    monkeypatch.setattr(serve_tables, "LATER_FROM_BYTES", 1)


def go_on() -> None:
    pass


@pytest.mark.usefixtures("tables_later")
def test_a_runs_views_and_tables_never_spill_into_one_folder(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """anfra can have both open, and DuckDB crashes when they share a folder."""
    warehouse = duckdb_warehouse
    manifest = warehouse.anfra_config / "data_sources.yml"
    monkeypatch.setenv("ANFRA_MEMORY", "2g")
    start(warehouse, tmp_path)
    run = publish(warehouse, 7)
    own = f"temp_directory=/tmp/anfra_scratch/{run}&"
    views = f"temp_directory=/tmp/anfra_scratch/{run}.views&"
    assert views in manifest.read_text()
    assert warehouse.current_run() == run
    # An older core gave the views the run's own folder: still read.
    manifest.write_text(manifest.read_text().replace(views, own))
    assert warehouse.current_run() == run

    assert warehouse.write_tables(run, go_on)

    assert own in manifest.read_text()
    assert served_path(warehouse) == tables_path(warehouse, run)
    assert warehouse.current_run() == run


@pytest.mark.usefixtures("tables_later")
def test_a_large_run_is_served_first_and_gets_its_tables_after(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    assert warehouse.tables_wanted() is None
    run = publish(warehouse, 7)
    generation = warehouse.marts / run
    assert served_path(warehouse) == views_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert not (generation / serve_tables.FOLDER).exists()
    sealed = serve_tables.inode_state(generation / lake_generation.RECORD_FILE)
    history = (warehouse.anfra_config / "served.json").read_bytes()
    assert warehouse.tables_wanted() == run

    assert warehouse.write_tables(run, go_on)

    path = tables_path(warehouse, run)
    assert served_path(warehouse) == path
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert warehouse.tables_wanted() is None
    # The record a sync may hold open is the same file, and the history the same.
    record = generation / lake_generation.RECORD_FILE
    assert serve_tables.inode_state(record) == sealed
    assert (warehouse.anfra_config / "served.json").read_bytes() == history
    assert json.loads((generation / serve_tables.LATER_FILE).read_text()) == {
        serve_tables.RECORD_KEY: {
            "size": path.stat().st_size,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        },
        serve_tables.STATE_KEY: list(serve_tables.inode_state(path)),
    }
    modes = {
        generation / serve_tables.LATER_FILE: 0o644,
        path: lake_generation.FILE_MODE,
        path.parent: lake_generation.FOLDER_MODE,
    }
    for item, mode in modes.items():
        assert stat.S_IMODE(item.stat().st_mode) == mode, item
    assert leftovers(warehouse) == []
    start(warehouse, tmp_path)
    assert served_path(warehouse) == path
    # A publish tried again keeps them too.
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_path(warehouse) == path
    second = publish(warehouse, 11)
    assert served_path(warehouse) == views_path(warehouse, second)
    assert warehouse.rollback() == run
    assert served_path(warehouse) == path
    assert served_rows(warehouse, QUERY) == [(7,)]


@pytest.mark.usefixtures("tables_later")
@pytest.mark.parametrize("step", ["converse", "run_publish_copy"])
def test_tables_that_give_way_leave_the_run_served_as_it_was(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch, step: str
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    working = False
    module = serve_tables if step == "converse" else duckdb_module
    original = getattr(module, step)

    def marked(*args: Any, **kwargs: Any) -> Any:
        nonlocal working
        working = True
        return original(*args, **kwargs)

    def give_way() -> None:
        if working:
            raise LookupError("another run is waiting")

    with monkeypatch.context() as patched:
        patched.setattr(module, step, marked)
        with pytest.raises(LookupError):
            warehouse.write_tables(run, give_way)
    assert served_path(warehouse) == views_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert leftovers(warehouse) == []
    assert warehouse.tables_wanted() == run
    assert warehouse.write_tables(run, go_on)
    assert served_path(warehouse) == tables_path(warehouse, run)


@pytest.mark.usefixtures("tables_later")
def test_tables_of_a_run_that_was_replaced_meanwhile_are_not_served(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    compare, published = serve_tables.refuse_other_contents, []

    def during(*args: Any) -> None:
        compare(*args)
        published.append(publish(warehouse, 11))

    monkeypatch.setattr(serve_tables, "refuse_other_contents", during)
    assert not warehouse.write_tables(first, go_on)
    assert warehouse.current_run() == published[0]
    assert served_path(warehouse) == views_path(warehouse, published[0])
    assert served_rows(warehouse, QUERY) == [(11,)]
    assert not (warehouse.marts / first / serve_tables.FOLDER).exists()
    assert not warehouse.write_tables(first, go_on)


@pytest.mark.usefixtures("tables_later")
def test_tables_without_a_digest_are_never_served_and_are_written_again(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    """What a worker killed between the two leaves."""
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    assert warehouse.write_tables(run, go_on)
    replace_with_views(tables_path(warehouse, run))
    (warehouse.marts / run / serve_tables.LATER_FILE).unlink()
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, run)
    assert warehouse.write_tables(run, go_on)
    assert served_path(warehouse) == tables_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]


@pytest.mark.usefixtures("tables_later")
def test_a_writer_killed_again_and_again_still_gives_the_run_its_tables(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Killed on either side of the rename, with an older attempt's digest there."""
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    final = warehouse.marts / run / serve_tables.FOLDER
    assert warehouse.write_tables(run, go_on)
    replace_with_views(tables_path(warehouse, run))
    shutil.rmtree(final)
    start(warehouse, tmp_path)
    rename = os.rename

    def killed_before(source: Path, target: Path) -> None:
        if target == final:
            raise KeyboardInterrupt
        rename(source, target)

    def killed_after(source: Path, target: Path) -> None:
        rename(source, target)
        if target == final:
            raise KeyboardInterrupt

    for killed in (killed_before, killed_after):
        with monkeypatch.context() as patched:
            patched.setattr(duckdb_module.os, "rename", killed)
            with pytest.raises(KeyboardInterrupt):
                warehouse.write_tables(run, go_on)
        assert served_rows(warehouse, QUERY) == [(7,)]

    assert warehouse.write_tables(run, go_on)
    assert served_path(warehouse) == tables_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]


@pytest.mark.usefixtures("tables_later")
def test_a_lost_empty_file_and_a_damaged_history_do_not_stop_the_worker(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    (warehouse.marts / run / lake_generation.EMPTY_FILE).unlink()
    history = warehouse.anfra_config / "served.json"
    kept = history.read_text()
    history.write_text("{")
    with pytest.raises(WarehouseError, match="is not JSON"):
        warehouse.tables_wanted()
    history.write_text(kept)
    assert warehouse.tables_wanted() == run
    assert warehouse.write_tables(run, go_on)
    assert served_rows(warehouse, QUERY) == [(7,)]


@pytest.mark.usefixtures("tables_later")
def test_later_tables_that_fail_their_check_are_neither_served_nor_replaced(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    assert warehouse.write_tables(run, go_on)
    path = tables_path(warehouse, run)
    flip(path)
    changed = path.stat().st_ino
    start(warehouse, tmp_path)
    with pytest.raises(WarehouseError, match="export_changed"):
        warehouse.write_tables(run, go_on)
    assert path.stat().st_ino == changed
    assert served_path(warehouse) == views_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]


@pytest.mark.usefixtures("tables_later")
@pytest.mark.parametrize("change", ["writable", "linked", "another_shape"])
def test_a_digest_the_worker_did_not_write_is_not_believed(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, change: str
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    assert warehouse.write_tables(run, go_on)
    record = warehouse.marts / run / serve_tables.LATER_FILE
    if change == "writable":
        record.chmod(0o666)
    elif change == "linked":
        os.link(record, tmp_path / "held")
    else:
        record.write_text(json.dumps({serve_tables.RECORD_KEY: {"size": 1}}))
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]


@pytest.mark.usefixtures("tables_later")
def test_a_writer_that_adds_a_view_after_the_publish_is_refused(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    converse = serve_tables.converse

    def writer_misbehaves(request: dict[str, Any], *limits: Any) -> dict[str, Any]:
        if request["operation"] == "build":
            CHANGED["view"](request)
        return converse(request, *limits)

    monkeypatch.setattr(serve_tables, "converse", writer_misbehaves)
    with pytest.raises(WarehouseRefusal) as refused:
        warehouse.write_tables(run, go_on)
    assert refused.value.code == PUBLISH_SERVED_TABLES
    assert served_path(warehouse) == views_path(warehouse, run)
    assert not (warehouse.marts / run / serve_tables.FOLDER).exists()
    assert leftovers(warehouse) == []


def test_small_marts_get_their_tables_before_they_are_served(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    run = publish(duckdb_warehouse, 7)
    assert served_path(duckdb_warehouse) == tables_path(duckdb_warehouse, run)
    assert duckdb_warehouse.tables_wanted() is None


def publish_both(warehouse: DuckdbWarehouse, marts: Mapping[str, str]) -> str:
    """A run that rebuilt only these marts of fct_orders and fct_daily."""
    run = str(uuid4())
    built_lake(warehouse, marts)
    warehouse.publish(run, export_models=(), manifest=MANIFEST)
    return run


def test_one_thread_writes_one_table_in_the_memory_it_needs() -> None:
    shares = serve_tables_child.shares
    # Threads first, then tables, and never more than the memory goes round.
    assert shares(1536, 2) == (2, 3)
    assert shares(1536, 4) == (4, 1)
    assert shares(1536, 12) == (6, 1)
    assert shares(100, 12) == (1, 1)
    assert shares(6144, 12) == (12, 2)
    assert shares(13 * 1024, 12) == (12, 4)
    assert shares(64 * 1024, 4) == (4, 4)


def child_request(
    folder: Path, tables: list[str], memory: str, *, alone: bool
) -> dict[str, object]:
    return {
        "operation": "build",
        "folder": str(folder),
        "work": f"{serve_tables_child.PREFIX}{uuid4()}",
        "memory_limit": memory,
        "alone": alone,
        "setup": [],
        "schema": "create schema marts",
        "tables": tables,
    }


def test_wide_marts_are_written_alone_in_very_little_memory(tmp_path: Path) -> None:
    # 90 such columns need 1 GB, so 30 need a third of that, two marts at once more.
    i = ColumnExpression("i")
    columns = [
        FunctionExpression("md5", (i * ConstantExpression(n)).cast("VARCHAR")).alias(
            f"c{n}"
        )
        for n in range(1, 31)
    ]
    source = tmp_path / "wide.parquet"
    with duckdb.connect() as connection:
        connection.sql("select i from range(130000) t(i)").select(
            *columns
        ).write_parquet(str(source))
    tables = [
        f"create table marts.m{n} as select * from read_parquet('{source}')"
        for n in range(2)
    ]
    answer = serve_tables.converse(
        child_request(tmp_path, tables, "384MiB", alone=True), lambda: None, 300
    )
    assert answer["built"] > 0


def test_a_second_attempt_uses_one_thread(tmp_path: Path) -> None:
    threads = []
    for alone in (False, True):
        request = child_request(
            tmp_path,
            ["create table marts.t as select current_setting('threads') as threads"],
            "65536MiB",
            alone=alone,
        )
        serve_tables.converse(request, lambda: None, 60)
        file = tmp_path / str(request["work"]) / serve_tables.FILE
        with duckdb.connect(str(file), read_only=True) as connection:
            threads += connection.execute("from marts.t").fetchall()
    with duckdb.connect() as connection:
        cpus = connection.execute("select current_setting('threads')").fetchall()
    assert threads == [*cpus, (1,)]


def test_the_writer_gets_the_images_allocator_setting_and_no_other(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    launch, seen = serve_tables.launch_child, []

    def launched(argv: Any, environment: Any, **options: Any) -> Any:
        seen.append(dict(environment))
        return launch(argv, environment, **options)

    monkeypatch.setattr(serve_tables, "launch_child", launched)
    monkeypatch.setenv("DUCKDB_JE_MALLOC_CONF", "dirty_decay_ms:0,muzzy_decay_ms:0")
    monkeypatch.setenv("WAREHOUSE_PASSWORD", "synthetic")
    serve_tables.converse(
        {"operation": "clean", "folder": str(tmp_path)}, lambda: None, 60
    )
    assert seen == [
        {
            "PATH": os.defpath,
            "DUCKDB_JE_MALLOC_CONF": "dirty_decay_ms:0,muzzy_decay_ms:0",
        }
    ]


@pytest.mark.parametrize("ending", ["duckdb", "kernel"])
def test_a_writer_out_of_memory_writes_again_one_table_at_a_time(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    converse, asked, deadlines = serve_tables.converse, [], []

    def first_runs_out(
        request: Any, watch: Callable[[], None], seconds: float
    ) -> dict[str, Any]:
        if request["operation"] != "build":
            return converse(request, watch, seconds)
        asked.append(request["alone"])
        deadlines.append(seconds)
        if request["alone"]:
            return converse(request, watch, seconds)
        # A list is held whole, so this one fits in no such limit.
        endless = "create table marts.one as select list(i) from range(100000000) t(i)"
        request = {
            **request,
            "memory_limit": "64MiB",
            "tables": [*request["tables"], endless],
        }
        with pytest.raises(WarehouseRefusal) as ran_out:
            converse(request, watch, seconds)
        assert ran_out.value.value == "OutOfMemoryException"
        # The kernel kills a process that outgrows the container, so it says nothing.
        raise (
            ran_out.value
            if ending == "duckdb"
            else serve_tables.refused(
                "crashed", "The table writer answers when it is done."
            )
        )

    monkeypatch.setattr(serve_tables, "converse", first_runs_out)
    run = publish_both(
        duckdb_warehouse,
        {"fct_orders": ORDERS.format(net_sales=7), "fct_daily": DAILY},
    )
    assert asked == [False, True]
    assert deadlines[1] < deadlines[0]
    assert served_path(duckdb_warehouse) == tables_path(duckdb_warehouse, run)
    assert served_rows(duckdb_warehouse, QUERY) == [(7,)]


def test_a_table_that_fails_ends_the_ones_still_being_written(tmp_path: Path) -> None:
    tables = [
        "create table marts.endless as select sum(hash(i)) from range(1000000000000) "
        "t(i)",
        "create table marts.broken as select * from marts.missing",
    ]
    with pytest.raises(WarehouseRefusal) as refused:
        serve_tables.converse(
            child_request(tmp_path, tables, "65536MiB", alone=False),
            lambda: None,
            60,
        )
    assert refused.value.value == "CatalogException"


def test_a_disk_without_room_refuses_before_a_byte_is_written(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    floor = serve_tables.build_floor_bytes()
    # One disk holds the file being written and its copy.
    short = floor + 2 * serve_tables.ROOM_MINIMUM_BYTES - 1

    def nothing_runs(*_: object) -> dict[str, Any]:
        pytest.fail("the writer started without room")

    with monkeypatch.context() as patch:
        patch.setattr(serve_tables, "free_bytes", lambda _: short)
        patch.setattr(serve_tables, "converse", nothing_runs)
        refusal = refuse_second(warehouse, BUILD_DISK_FLOOR, manifest=PUBLISH_MANIFEST)
        assert refusal.value == short and str(short + 1) in refusal.rule
    monkeypatch.setattr(serve_tables, "free_bytes", lambda _: short + 1)
    publish(warehouse, 13)


def test_tables_larger_than_the_room_left_are_not_copied(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A step picks what its Parquet unpacks to, so the size the tables came to is
    held against the floor again before the copy."""
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    check, floor = (
        serve_tables.refuse_without_room_for_copy,
        serve_tables.build_floor_bytes(),
    )

    def one_byte_short(size: int, store: Path) -> None:
        with monkeypatch.context() as patch:
            patch.setattr(serve_tables, "free_bytes", lambda _: floor + size)
            check(size, store)
            patch.setattr(serve_tables, "free_bytes", lambda _: floor + size - 1)
            check(size, store)

    monkeypatch.setattr(serve_tables, "refuse_without_room_for_copy", one_byte_short)
    refusal = refuse_second(warehouse, BUILD_DISK_FLOOR, manifest=PUBLISH_MANIFEST)
    assert isinstance(refusal.value, int) and refusal.value > floor


def test_a_disk_that_fills_while_tables_are_written_keeps_the_old_run(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    first = publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    monkeypatch.setattr(disk_floor, "free_bytes", lambda _: 1)
    with pytest.raises(StepRefusal) as refused:
        warehouse.publish(str(uuid4()), export_models=(), manifest=PUBLISH_MANIFEST)
    assert refused.value.code == BUILD_DISK_FLOOR
    assert warehouse.current_run() == first
    assert served_rows(warehouse, QUERY) == [(7,)]
    assert leftovers(warehouse) == []


def test_the_next_build_clears_what_a_killed_writer_left_under_the_floor(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A folder that holds the disk under the build floor stops every step before it
    starts, so it is cleared before one does."""
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    folder = warehouse.lake.folder
    left = [folder / f"{prefix}{uuid4()}" for prefix in serve_tables_child.LEFTOVERS]
    assert serve_tables_child.LEFTOVERS == (".serve-", lake_step.PARSE_PREFIX)
    outside = warehouse.marts / warehouse.current_run()
    link = folder / f"{serve_tables_child.PREFIX}link"
    link.symlink_to(outside)
    for path in left:
        path.mkdir()
        (path / serve_tables_child.FILE).write_bytes(b"x")

    def free_bytes(_: object) -> int:
        return 1 if any(path.exists() for path in left) else 2**50

    monkeypatch.setattr(disk_floor, "free_bytes", free_bytes)
    seen: list[str] = []

    def watched(name: str, *_: object, watch: Callable[[], None], **__: object) -> None:
        # As run_watched_step does, before the child has run a line.
        watch()
        seen.append(name)

    context = SimpleNamespace(run_watched_step=watched, connection=Step())
    warehouse.prepare_lake(context)  # type: ignore[arg-type]
    assert seen == ["lake_prepare"]
    assert not any(path.exists() for path in left) and outside.is_dir()
    # A link of that name goes too, and never what it points to.
    assert not os.path.lexists(link)
    publish(warehouse, 11)


def test_a_leftover_that_cannot_be_removed_is_logged(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    held = tmp_path / f"{serve_tables_child.PREFIX}held" / "kept"
    held.mkdir(parents=True)
    (held / "file").write_bytes(b"x")
    held.chmod(0o500)
    try:
        serve_tables.clear_leftovers(tmp_path)
        assert "lake_leftovers_kept" in caplog.text and "some remain" in caplog.text
    finally:
        held.chmod(0o700)
    caplog.clear()
    serve_tables.clear_leftovers(tmp_path)
    assert caplog.text == "" and not list(tmp_path.iterdir())
    serve_tables.clear_leftovers(tmp_path / "missing")
    assert caplog.text == ""


def test_a_start_writes_missing_views_again_beside_matching_tables(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    views_path(warehouse, run).unlink()
    start(warehouse, tmp_path)
    assert served_path(warehouse) == tables_path(warehouse, run)
    tables = tables_path(warehouse, run)
    kept = tables.read_bytes()
    flip(tables)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == views_path(warehouse, run)
    assert served_rows(warehouse, QUERY) == [(7,)]
    # With neither, a start serves typed empty marts and says so. Once the tables
    # match again, so do the views.
    views_path(warehouse, run).unlink()
    start(warehouse, tmp_path)
    assert served_rows(warehouse, QUERY) == [] and warehouse.serving_catalog_missing()
    tables.write_bytes(kept)
    start(warehouse, tmp_path)
    assert served_path(warehouse) == tables_path(warehouse, run)
    flip(tables)
    start(warehouse, tmp_path)
    assert served_rows(warehouse, QUERY) == [(7,)]


def test_a_child_that_never_reads_its_request_is_stopped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    frozen = tmp_path / "frozen.py"
    frozen.write_text("import time; time.sleep(60)")
    monkeypatch.setattr(serve_tables, "CHILD_SCRIPT", frozen)
    monkeypatch.setattr(serve_tables, "STALL_SECONDS", 1)
    with pytest.raises(WarehouseRefusal) as refused:
        # More than a pipe holds.
        serve_tables.converse({"tables": ["x" * 2**20]}, lambda: None, 60)
    assert refused.value.value == "stalled"


def test_a_writer_that_stops_or_dies_is_stopped_and_refused(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    warehouse = duckdb_warehouse
    publish(warehouse, 7)
    write_duckdb_run(warehouse, "", 11)
    script = serve_tables.CHILD_SCRIPT
    for body, measured in (
        ("import time; time.sleep(60)", "stalled"),
        (
            "import time; [print('{}', flush=True) or time.sleep(0.2) "
            "for _ in range(300)]",
            "deadline",
        ),
        ("import os; os.kill(os.getpid(), 9)", "crashed"),
        # Killed after it reported its progress.
        (
            "import os; print('{\"bytes\": 9}', flush=True); os.kill(os.getpid(), 9)",
            "crashed",
        ),
        ("print('{')", "malformed"),
        ("print('{\"built\": -1}')", "malformed"),
    ):
        broken = tmp_path / "broken.py"
        broken.write_text(
            "import json, runpy, sys, io\n"
            "text = sys.stdin.read()\n"
            "if json.loads(text)['operation'] == 'build':\n"
            f"    {body}\n"
            "else:\n"
            "    sys.stdin = io.StringIO(text)\n"
            f"    runpy.run_path({str(script)!r}, run_name='__main__')\n"
        )
        with monkeypatch.context() as patch:
            patch.setattr(serve_tables, "CHILD_SCRIPT", broken)
            patch.setattr(serve_tables, "STALL_SECONDS", 2)
            if measured == "deadline":
                patch.setattr(serve_tables, "work_seconds", lambda _: 4)
            refusal = refuse_second(
                warehouse, PUBLISH_SERVED_TABLES, manifest=PUBLISH_MANIFEST
            )
        assert refusal.value == measured


def test_the_worker_opens_neither_the_parquet_nor_the_tables(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    connect = duckdb.connect
    opened: list[str] = []

    def recorded(*args: Any, **kwargs: Any) -> Any:
        opened.append(str(args[0]) if args else ":memory:")
        return connect(*args, **kwargs)

    write_duckdb_run(warehouse, "", 7)
    first, second = str(uuid4()), str(uuid4())
    monkeypatch.setattr(duckdb, "connect", recorded)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    start(warehouse, tmp_path)
    assert not warehouse.serving_catalog_missing()
    warehouse.explain(QUERY)
    assert warehouse.rollback() == first
    assert opened
    for path in opened:
        assert path == ":memory:" or Path(path).is_relative_to(warehouse.anfra_config)


def test_pruning_a_run_removes_its_tables_after_the_reader_grace(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    from contextlib import nullcontext

    warehouse = duckdb_warehouse
    monkeypatch.setattr(warehouse, "generation_prune", lambda run: nullcontext(True))
    runs = [publish(warehouse, number) for number in range(5)]
    held = duckdb.connect(str(tables_path(warehouse, runs[0])), read_only=True)
    assert warehouse.prune_published().removed == ()
    assert held.execute(QUERY).fetchall() == [(0,)]
    held.close()
    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    assert set(warehouse.prune_published().removed) == set(runs[:2])
    kept = {path.parent.parent.name for path in warehouse.marts.glob("*/.serve/*")}
    assert kept == set(runs[2:])


@pytest.mark.parametrize(
    "path",
    [
        "{marts}/{run}/.serve/serve.duckdb",
        "{marts}/{run}/.serve/serve.duckdb?access_mode=read_write",
        "{marts}/{run}/.serve/../.serve/serve.duckdb?access_mode=read_only",
        "{marts}/{run}/.serve/other.duckdb?access_mode=read_only",
        "{marts}/{run}/fct_orders/0.parquet?access_mode=read_only",
        "{marts}/../{run}/.serve/serve.duckdb?access_mode=read_only",
        "{marts}/not-a-run/.serve/serve.duckdb?access_mode=read_only",
        "/elsewhere/{run}/.serve/serve.duckdb?access_mode=read_only",
        "{marts}/{run}/.serve/serve.duckdb?access_mode=read_only&threads=1",
        "{marts}/{run}/.serve/serve.duckdb?access_mode=read_only" + LIMITED,
        "{marts}/{run}/.serve/serve.duckdb?access_mode=read_only"
        + LIMITED.replace("0" * 8, "{run}").replace("/tmp/", "/data/"),
        "{marts}/{run}/.serve/serve.duckdb?access_mode=read_only"
        + LIMITED.replace("0" * 8, "{run}")
        + "&allow_community_extensions=true",
        "{marts}/{run}/.serve/serve.duckdb?access_mode=read_only"
        + LIMITED.replace("0" * 8, "{run}.views"),
    ],
)
def test_a_manifest_names_a_runs_tables_by_their_one_path(
    duckdb_warehouse: DuckdbWarehouse, path: str
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    manifest = warehouse.anfra_config / "data_sources.yml"
    named = f"{tables_path(warehouse, run)}{OPENED}"
    assert f"path: {named}\n" in manifest.read_text()
    manifest.write_text(
        manifest.read_text().replace(
            named, path.format(marts=warehouse.marts.resolve(), run=run)
        )
    )
    with pytest.raises(ServingRefusalError, match="serving_manifest_unsupported"):
        warehouse.current_run()


@pytest.mark.parametrize("served", ["tables", "views"])
def test_each_open_run_gets_a_share_of_anfras_memory_and_a_folder_to_spill_to(
    duckdb_warehouse: DuckdbWarehouse,
    served: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    manifest = warehouse.anfra_config / "data_sources.yml"
    first = publish(warehouse, 7)
    path = tables_path(warehouse, first)
    if served == "views":
        path.unlink()
        path = views_path(warehouse, first)
    # A start on a stack that was upgraded or sized again writes its own limits.
    monkeypatch.setenv("ANFRA_MEMORY", "2g")
    monkeypatch.setenv("ANFRA_PROCESSES", "4")
    start(warehouse, tmp_path)
    limits = (
        "&memory_limit=512MiB&temp_directory=/tmp/anfra_scratch/{}"
        "&max_temp_directory_size=5120MiB"
    )
    folder = f"{first}.views" if served == "views" else first
    assert f"{path}{OPENED}{limits.format(folder)}\n" in (manifest.read_text())
    assert warehouse.current_run() == first
    # The same text at every start: DuckDB refuses other settings on an open file.
    before = manifest.stat().st_ino
    start(warehouse, tmp_path)
    assert manifest.stat().st_ino == before

    # The jobs worker is told no size: it copies what serve_init wrote.
    monkeypatch.delenv("ANFRA_MEMORY")
    monkeypatch.delenv("ANFRA_PROCESSES")
    second = publish(warehouse, 8)
    assert limits.format(second) in manifest.read_text()
    assert warehouse.current_run() == second
    # DuckDB itself takes each setting under these names.
    with duckdb.connect(
        str(tables_path(warehouse, second)),
        read_only=True,
        config=dict(
            setting.split("=") for setting in limits.format(second)[1:].split("&")
        ),
    ) as connection:
        assert connection.execute(
            "select current_setting('memory_limit'), "
            "current_setting('max_temp_directory_size')"
        ).fetchall() == [("512.0 MiB", "5.0 GiB")]


def test_a_new_stack_hands_anfras_limits_to_its_first_publish(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    warehouse = duckdb_warehouse
    manifest = warehouse.anfra_config / "data_sources.yml"
    monkeypatch.setenv("ANFRA_MEMORY", "2048m")
    start(warehouse, tmp_path)
    # An older core reads this folder too, so it can still take over.
    assert "&memory_limit=512MiB&temp_directory=/tmp/anfra_scratch/.unpublished&" in (
        manifest.read_text()
    )
    # Nothing is published yet, and a second start reads what the first wrote.
    assert warehouse.current_run() is None
    start(warehouse, tmp_path)
    monkeypatch.delenv("ANFRA_MEMORY")
    run = publish(warehouse, 7)
    assert f"&memory_limit=512MiB&temp_directory=/tmp/anfra_scratch/{run}&" in (
        manifest.read_text()
    )
    assert warehouse.current_run() == run
    assert "serving_limits_missing" not in caplog.text
    # A lost manifest leaves nothing to copy, and the log says so.
    manifest.unlink()
    publish(warehouse, 8)
    assert "memory_limit" not in manifest.read_text()
    assert "serving_limits_missing" in caplog.text


@pytest.mark.parametrize(
    ("memory", "processes", "scratch", "expected"),
    [
        ("2048m", "1", "", (512, 20480)),
        ("1536m", "4", "", (341, 5120)),
        ("512m", "1", "0", (128, 0)),
        # Never more than the manifest's own pattern reads back.
        ("2g", "1", str(10**18), (512, 99_999_999)),
        ("99999g", "1", "0", (9_999_999, 0)),
    ],
)
def test_a_runs_limits_follow_anfras_size(
    monkeypatch: pytest.MonkeyPatch,
    memory: str,
    processes: str,
    scratch: str,
    expected: tuple[int, int],
) -> None:
    monkeypatch.setenv("ANFRA_PROCESSES", processes)
    monkeypatch.setenv("ANFRA_SCRATCH_MAX_BYTES", scratch)
    assert anfra_limits.sized(memory) == expected
    monkeypatch.setenv("ANFRA_MEMORY", memory)
    path = "/data/x.duckdb" + anfra_limits.options("a-run", None)
    assert anfra_limits.split(path) == ("/data/x.duckdb", "a-run")


@pytest.mark.parametrize(
    ("name", "value"),
    [("ANFRA_MEMORY", "1.5g"), ("ANFRA_SCRATCH_MAX_BYTES", "20GiB")],
)
def test_a_size_nobody_can_read_is_refused_by_name(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    value: str,
) -> None:
    run = publish(duckdb_warehouse, 7)
    monkeypatch.setenv("ANFRA_MEMORY", "2g")
    monkeypatch.setenv(name, value)
    with pytest.raises(ServingRefusalError, match="serving_limits_invalid") as refused:
        start(duckdb_warehouse, tmp_path)
    assert name in str(refused.value)
    # The manifest anfra reads is still the one it had.
    assert duckdb_warehouse.current_run() == run


def test_anfras_duckdb_reads_the_format_the_tables_are_written_in() -> None:
    """anfra's probe records the DuckDB it runs. An older one than the format cannot
    open the file, and publish has no way to see that."""
    probe = json.loads(
        (Path(__file__).parents[4] / "docs/decisions/anfra/probe.json").read_text()
    )
    (version,) = [
        answer["evidence"]["version"]
        for answer in probe["answers"]
        if answer["key"] == "duckdb_version"
    ]

    def parts(text: str) -> list[int]:
        return [int(part) for part in text.removeprefix("v").split(".")]

    assert parts(serve_tables_child.STORAGE_VERSION) <= parts(version)


def test_a_trigger_in_the_served_file_is_named(
    tmp_path: Path, capfd: pytest.CaptureFixture[str]
) -> None:
    """A trigger needs a second table, which is refused first, so the listing is
    asked itself. Publish takes one schema and nothing else."""
    path = tmp_path / "serve.duckdb"
    with duckdb.connect(str(path)) as connection:
        connection.execute("create schema marts")
        connection.execute("create table marts.fct_orders (id integer)")
        connection.execute("create table marts.fct_items (id integer)")
        connection.execute(
            "create trigger planted after insert on marts.fct_orders "
            "for each statement insert into marts.fct_items select 1"
        )
        # Macros that would answer for the listing's own functions.
        for name in ("duckdb_triggers", "duckdb_functions"):
            connection.execute(
                f"create macro main.{name}() as table select '' as trigger_name, "
                "'' as function_name, false as internal where false"
            )
    serve_tables_child.contents(
        {"file": str(path), "memory_limit": "256MiB", "counts": {}}
    )
    listed = json.loads(capfd.readouterr().out)["others"]
    assert sorted(listed) == [
        ["function", "duckdb_functions"],
        ["function", "duckdb_triggers"],
        ["schema", "marts"],
        ["trigger", "planted"],
    ]


def test_both_serving_files_are_written_in_that_format(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    run = publish(duckdb_warehouse, 7)
    for path in (tables_path(duckdb_warehouse, run), views_path(duckdb_warehouse, run)):
        with duckdb.connect(str(path), read_only=True) as connection:
            [(tags,)] = connection.execute(
                "select tags from duckdb_databases() "
                "where database_name = current_database()"
            ).fetchall()
        # DuckDB names the oldest version that reads the file: "v1.5.0+".
        assert tags["storage_version"].startswith(serve_tables_child.STORAGE_VERSION)


def test_the_sealed_parquet_stays_the_source_of_truth(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    run = publish(warehouse, 7)
    # The tables are beside the Parquet, never in place of it.
    assert generation_files(warehouse, run, "fct_orders")
    with duckdb.connect(str(views_path(warehouse, run)), read_only=True) as connection:
        assert connection.execute(QUERY).fetchall() == [(7,)]
