"""Raw tables in a DuckLake of their own (docs/specs/2026-12-18-raw-lake.md)."""

import os
import signal
import subprocess
import sys
import tempfile
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any

import dlt
import duckdb
import pytest
import yaml
from dlt.pipeline.exceptions import PipelineStepFailed
from lake_support import Step, StepFailedError, built_lake, orders, prepare
from raw_lake_support import (
    HARD_DELETE,
    MERGE,
    UPSERT,
    build_view,
    catalog,
    contents,
    copy,
    data_files,
    document,
    lake_rows,
    load,
    relation,
    step_command,
)
from testkit.dbt import run_dbt

from metrics_book.output import codes
from metrics_book.project import load_project
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner import disk_floor
from metrics_book_runner.context import (
    BASE_STEP_ENVIRONMENT,
    JobContext,
    StepFailed,
)
from metrics_book_runner.jobs import find_job
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseRefusal,
    lake,
    raw_lake,
    raw_lake_step,
)
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

VERSIONS = (
    "select cast(document->>'version' as int) as version, count(*) "
    "from raw_lake.raw_shop.documents group by 1 order by 1"
)


def test_each_write_disposition_lands_in_the_raw_lake_alone(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(n, 1) for n in range(300)], "append")
    load(warehouse, tmp_path, [document(n, 2) for n in range(50)], MERGE)
    load(warehouse, tmp_path, [document(n, 3) for n in range(50, 80)], UPSERT)

    assert lake_rows(warehouse, VERSIONS) == [(1, 220), (2, 50), (3, 30)]

    gone = [document(n, 4, gone=n < 10) for n in range(20)]
    load(warehouse, tmp_path, gone, UPSERT, columns=HARD_DELETE)
    gone = [document(n, 5, gone=True) for n in range(20, 25)]
    load(warehouse, tmp_path, gone, MERGE, columns=HARD_DELETE)

    assert lake_rows(warehouse, VERSIONS) == [(1, 220), (2, 25), (3, 30), (4, 10)]

    for version in (1, 2):
        rows = [document(n, version) for n in range(5)]
        load(warehouse, tmp_path, rows, "replace", table="small")
    assert lake_rows(warehouse, "select count(*) from raw_lake.raw_shop.small") == [
        (5,)
    ]
    assert not warehouse.build_path.exists()


@pytest.mark.parametrize("strategy", ["truncate-and-insert", "insert-from-staging"])
def test_a_table_of_the_raw_lake_is_emptied_by_either_way_to_replace_it(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    strategy: str,
) -> None:
    monkeypatch.setenv("DESTINATION__REPLACE_STRATEGY", strategy)
    for rows in ([document(1, 1)], [], [document(2, 1)]):
        load(duckdb_warehouse, tmp_path, rows, "replace")
        assert lake_rows(duckdb_warehouse, VERSIONS) == ([(1, 1)] if rows else [])


def test_documents_are_json_columns_in_zstd_files(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(2000)], "append")

    assert lake_rows(
        duckdb_warehouse,
        "select data_type from duckdb_columns() where database_name = 'raw_lake' "
        "and table_name = 'documents' and column_name = 'document'",
    ) == [("JSON",)]
    files = data_files(duckdb_warehouse)
    assert files
    compression = duckdb.execute(
        "select distinct compression from parquet_metadata(?)",
        [files],
    ).fetchall()
    assert compression == [("ZSTD",)]


def test_a_pipeline_takes_up_its_state_from_the_lake(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    first = load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    second = load(duckdb_warehouse, tmp_path, [document(2, 1)], "append")

    assert first.working_dir != second.working_dir
    assert second.default_schema.version_hash == first.default_schema.version_hash
    assert second.state["_state_version"] >= first.state["_state_version"]
    assert first.state["_state_version"] >= 1


def test_a_failed_load_leaves_the_last_one_readable(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(50)], "append")
    # A file dlt hands over unread, whose second row DuckDB cannot load.
    broken = tmp_path / "broken.jsonl"
    broken.write_text(
        '{"id": "d1", "document": {"version": 2}, "amount": 1}\n'
        '{"id": "d2", "document": {"version": 2}, "amount": "none"}\n'
    )
    with pytest.raises(PipelineStepFailed):
        load(
            duckdb_warehouse,
            tmp_path,
            [dlt.mark.with_file_import(str(broken), "jsonl", 2)],
            MERGE,
            columns={
                "id": {"data_type": "text"},
                "amount": {"data_type": "bigint"},
            },
        )

    assert lake_rows(duckdb_warehouse, VERSIONS) == [(1, 50)]


def test_a_raw_schema_is_never_in_two_places(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    for in_lake in (True, False):
        warehouse.refuse_moved_raw("raw_shop", in_lake=in_lake)
    load(warehouse, tmp_path, [document(1, 1)], "append")
    warehouse.build_path.parent.mkdir(parents=True, exist_ok=True)
    load(warehouse, tmp_path, [document(1, 1)], "append", package="ads", in_lake=False)

    warehouse.refuse_moved_raw("raw_shop", in_lake=True)
    warehouse.refuse_moved_raw("raw_ads", in_lake=False)
    for schema, in_lake in (("raw_shop", False), ("raw_ads", True)):
        with pytest.raises(WarehouseRefusal, match=schema) as refused:
            warehouse.refuse_moved_raw(schema, in_lake=in_lake)
        assert refused.value.code == codes.PIPELINES_STORE_MOVED


def test_each_package_lists_the_tables_of_its_own_store(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(1, 1)], "append", table="lake_docs")
    warehouse.build_path.parent.mkdir(parents=True, exist_ok=True)
    load(
        warehouse,
        tmp_path,
        [document(1, 1)],
        "append",
        table="build_docs",
        package="ads",
        in_lake=False,
    )

    shop, ads = warehouse.source_tables(["shop", "ads"])  # type: ignore[misc]

    assert "lake_docs" in str(shop)
    assert "build_docs" not in str(shop)
    assert "build_docs" in str(ads)
    assert "lake_docs" not in str(ads)


def test_a_staging_view_and_a_raw_table_preview_through_the_lake(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(n, 1) for n in range(3)], "append")
    build_view(warehouse, "stg_docs", "select id from raw_lake.raw_shop.documents")

    previews = warehouse.read_model_previews(
        {
            "view": relation("stg_docs", "staging", raw=False),
            "raw": relation("documents", "raw_shop", raw=True),
        }
    )

    assert set(previews) == {"view", "raw"}
    for rows in previews.values():
        assert "d0" in str(rows)


def test_a_copy_keeps_every_row_and_what_a_table_is(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    for batch in range(4):
        rows = [document(batch * 100 + n, batch) for n in range(100)]
        load(warehouse, tmp_path, rows, "append")
    with duckdb_lake(warehouse) as connection:
        connection.execute(
            'create table raw_shop."Odd name" (id int not null default 7, '
            "made timestamptz, kind varchar, info struct(a int, b varchar[]))"
        )
        connection.execute(
            'alter table raw_shop."Odd name" '
            "set partitioned by (bucket(4, id), year(made), kind)"
        )
        connection.execute(
            "insert into raw_shop.\"Odd name\" select n, timestamptz '2026-01-01' "
            "+ to_days(n * 9), 'k' || n % 2, {'a': n, 'b': ['x', null]} "
            "from range(80) as r(n)"
        )
        connection.execute("create table raw_shop.empty (id int)")
    before, described = contents(warehouse), described_lake(warehouse)
    assert described["partition_column"]

    copy(warehouse)

    assert contents(warehouse) == before
    assert described_lake(warehouse) == described
    live = (
        "select count(*) from ducklake_data_file f join ducklake_table t "
        "using (table_id) where t.table_name = 'documents' and f.end_snapshot is null"
    )
    with catalog(warehouse) as connection:
        assert connection.execute(live).fetchone() == (1,)
    with duckdb_lake(warehouse) as connection, pytest.raises(duckdb.Error):
        connection.execute('insert into raw_shop."Odd name" (id) values (null)')


def duckdb_lake(warehouse: DuckdbWarehouse) -> duckdb.DuckDBPyConnection:
    """The raw lake, open for writing."""
    connection = raw_lake_step.connect(lake.extension_directory(), {})
    raw_lake_step.attach(connection, warehouse.raw_lake.catalog, raw_lake_step.ALIAS)
    connection.execute("use raw_lake")
    assert isinstance(connection, duckdb.DuckDBPyConnection)
    return connection


def described_lake(warehouse: DuckdbWarehouse) -> dict[str, list[tuple[object, ...]]]:
    with duckdb_lake(warehouse) as connection:
        return raw_lake_step.described(connection, raw_lake_step.ALIAS)


@pytest.mark.parametrize(
    "change",
    [
        "create view raw_shop.seen as from raw_shop.documents",
        "comment on table raw_shop.documents is 'kept'",
        "alter table raw_shop.documents set sorted by (id)",
        "create macro raw_shop.twice(x) as x * 2",
    ],
)
def test_a_copy_that_would_lose_something_is_not_taken(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, change: str
) -> None:
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    with duckdb_lake(duckdb_warehouse) as connection:
        connection.execute(change)
    catalog_before = duckdb_warehouse.raw_lake.catalog.read_bytes()

    with pytest.raises(StepFailedError, match=r"lake\.copy_differs"):
        copy(duckdb_warehouse)

    assert duckdb_warehouse.raw_lake.catalog.read_bytes() == catalog_before


def broken_step(warehouse: DuckdbWarehouse, change: str) -> list[str]:
    """The copy with one of its functions changed, in a process of its own."""
    command = step_command(warehouse)
    script = (
        "import os, signal, sys\n"
        # The folder of the step holds a duckdb.py of ours, so no path to it.
        "import importlib.util as loader\n"
        f"spec = loader.spec_from_file_location('step', {raw_lake_step.__file__!r})\n"
        "step = loader.module_from_spec(spec)\n"
        "spec.loader.exec_module(step)\n"
        "def kill(*_, **__): os.kill(os.getpid(), signal.SIGKILL)\n"
        f"{change}\n"
        "step.main(sys.argv[1:])\n"
    )
    return [command[0], "-I", "-c", script, *command[3:]]


@pytest.mark.parametrize(
    ("expected", "change"),
    [
        (
            "differs from the raw lake's",
            "fill = step.fill\ndef less(connection, parts):\n"
            "    fill(connection, parts)\n"
            "    connection.execute('update fresh.raw_shop.documents set id = '\n"
            "        \"'other' where id = 'd1'\")\nstep.fill = less",
        ),
        (
            "the copy's partition_column differs",
            "fill = step.fill\nstep.fill = lambda connection, parts: "
            "fill(connection, [])",
        ),
        (
            "the copy's metadata differs",
            "make = step.make\ndef plain(connection, catalog, data, alias):\n"
            "    step.COMPRESSION = 'snappy'\n"
            "    make(connection, catalog, data, alias)\nstep.make = plain",
        ),
        (
            "the copy's column differs",
            "fill = step.fill\ndef looser(connection, parts):\n"
            "    fill(connection, parts)\n"
            "    connection.execute('alter table fresh.raw_shop._dlt_loads '\n"
            "        'alter column load_id drop not null')\nstep.fill = looser",
        ),
        (
            # dlt would read everything again, or leave a gap.
            '"_dlt_pipeline_state" differs from the raw lake\'s',
            "fill = step.fill\ndef moved(connection, parts):\n"
            "    fill(connection, parts)\n"
            "    connection.execute('update fresh.raw_shop._dlt_pipeline_state '\n"
            "        'set version = version + 1')\nstep.fill = moved",
        ),
    ],
    ids=["a row", "partitions", "compression", "not null", "dlt's position"],
)
def test_a_copy_that_differs_is_not_taken(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, expected: str, change: str
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(n, 1) for n in range(20)], "append")
    with duckdb_lake(warehouse) as connection:
        connection.execute(
            "alter table raw_shop.documents set partitioned by (bucket(2, id))"
        )
    before = contents(warehouse)

    with pytest.raises(StepFailedError) as failed:
        Step().run_step("copy", "dbt_build", broken_step(warehouse, change))

    assert "lake.copy_differs" in str(failed.value)
    assert expected in str(failed.value)
    assert contents(warehouse) == before


def test_a_copy_compares_every_column_of_a_table_with_one_named_t(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    with duckdb_lake(duckdb_warehouse) as connection:
        connection.execute("create table raw_shop.few as select 1 as t, 2 as other")
    change = (
        "fill = step.fill\ndef other(connection, parts):\n"
        "    fill(connection, parts)\n"
        "    connection.execute('update fresh.raw_shop.few set other = 3')\n"
        "step.fill = other"
    )

    with pytest.raises(StepFailedError) as failed:
        Step().run_step("copy", "dbt_build", broken_step(duckdb_warehouse, change))

    assert '"raw_shop"."few" differs from the raw lake\'s' in str(failed.value)


@pytest.mark.parametrize(
    "undone",
    [
        ("create macro raw_shop.m() as 1", "drop macro raw_shop.m"),
        (
            "alter table raw_shop.documents set sorted by (id)",
            "alter table raw_shop.documents reset sorted by",
        ),
    ],
    ids=["macro", "sort order"],
)
def test_what_was_made_and_undone_does_not_hold_a_copy(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, undone: tuple[str, str]
) -> None:
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    with duckdb_lake(duckdb_warehouse) as connection:
        for statement in undone:
            connection.execute(statement)
    before = contents(duckdb_warehouse)

    copy(duckdb_warehouse)

    assert contents(duckdb_warehouse) == before


@pytest.mark.parametrize("when", ["before", "after"])
@pytest.mark.parametrize(
    "moment",
    ["clear", "make", "fill", "described", "measured", "keep_on_disk", "take_the_name"],
)
def test_a_copy_killed_anywhere_leaves_a_whole_lake_and_no_litter(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, moment: str, when: str
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(n, 1) for n in range(50)], "append")
    copy(warehouse)
    load(warehouse, tmp_path, [document(n, 2) for n in range(10)], MERGE)
    before = contents(warehouse)
    killed = f"step.{moment} = kill"
    if when == "after":
        killed = (
            f"whole = step.{moment}\n"
            f"def stopped(*given, **named):\n    whole(*given, **named)\n    kill()\n"
            f"step.{moment} = stopped"
        )

    with pytest.raises(StepFailedError, match="exited -9"):
        Step().run_step("copy", "dbt_build", broken_step(warehouse, killed))

    assert contents(warehouse) == before
    # A load may be the next to open it, and then the next copy.
    load(warehouse, tmp_path, [document(70, 3)], "append")
    before = contents(warehouse)
    copy(warehouse)
    copy(warehouse)
    assert contents(warehouse) == before
    left = {path.name for path in warehouse.raw_lake.folder.iterdir()}
    data = {name for name in left if raw_lake_step.DATA.fullmatch(name)}
    # The lake's own, and the one before it for a reader that has it open.
    assert len(data) == 2
    assert left - data == {raw_lake_step.CATALOG}


def test_a_copy_does_not_start_while_a_load_has_the_lake_open(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    with (
        duckdb_lake(duckdb_warehouse) as connection,
        pytest.raises(StepFailedError, match="lock"),
    ):
        connection.execute("begin")
        connection.execute(
            "insert into raw_shop._dlt_loads select * from raw_shop._dlt_loads"
        )
        copy(duckdb_warehouse)


VISITS = """
import os, dlt

@dlt.resource(name='visits', write_disposition='merge', primary_key='number')
def visits(number=dlt.sources.incremental('number')):
    upto = int(os.environ['SOURCES__{NAME}__UPTO'])
    yield [{'number': n, 'asked_from': number.last_value or 0}
           for n in range((number.last_value or 0) + 1, upto + 1)]

@dlt.source(name='{name}', max_table_nesting=0)
def source():
    return visits
"""


Night = Callable[[int], None]
ASKED = "select asked_from, count(*), max(number) from {} group by 1 order by 1"


@pytest.fixture
def night(
    duckdb_warehouse: DuckdbWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> Night:
    """The load job, so each child has the environment the runner gives it, over a
    pipeline for each store whose source holds the numbers up to the one given."""
    warehouse = duckdb_warehouse
    root = context.project.root
    stack = yaml.safe_load((root / "stack.yml").read_text())
    stack["warehouse"] = {
        "type": "duckdb",
        "settings": {"path": str(warehouse.build_path)},
    }
    (root / "stack.yml").write_text(yaml.safe_dump(stack))
    for package in ("shop", "till"):
        (root / "pipelines" / package).mkdir(parents=True)
        source = VISITS.replace("{NAME}", package.upper()).replace("{name}", package)
        (root / "pipelines" / package / "__init__.py").write_text(source)
    (root / "pipelines/shop/pipeline.yml").write_text("store: lake\n")
    warehouse.build_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MARTS_URI", warehouse.marts.as_uri())
    job = JobContext(
        connection=context.connection,
        run_id=context.run_id,
        project=load_project(root),
        git_sha=context.git_sha,
        args={},
        secret_values=context.secret_values,
    )

    def night(upto: int) -> None:
        for package in ("SHOP", "TILL"):
            monkeypatch.setenv(f"SOURCES__{package}__UPTO", str(upto))
        find_job("load", root)(job)

    return night


def test_the_load_job_fills_both_stores_and_goes_on_from_its_place_after_a_copy(
    duckdb_warehouse: DuckdbWarehouse, night: Night
) -> None:
    """Read again from the start, a load would ask a live source for everything."""
    warehouse = duckdb_warehouse
    night(10)
    place = "select state, version from raw_lake.raw_shop._dlt_pipeline_state"
    before = lake_rows(warehouse, place)
    copy(warehouse)
    assert lake_rows(warehouse, place) == before
    assert len(data_folders(warehouse)) == 2
    night(20)

    # The load gave back the room of the lake before the copy.
    assert len(data_folders(warehouse)) == 1
    expected = [(0, 10, 10), (10, 10, 20)]
    assert lake_rows(warehouse, ASKED.format("raw_lake.raw_shop.visits")) == expected
    # The other pipeline loads into the build file, beside the lake.
    with duckdb.connect(str(warehouse.build_path), read_only=True) as connection:
        assert connection.execute(ASKED.format("raw_till.visits")).fetchall() == (
            expected
        )
        assert connection.execute(
            "select count(*) from duckdb_schemas() where schema_name = 'raw_shop'"
        ).fetchall() == [(0,)]


def data_folders(warehouse: DuckdbWarehouse) -> list[str]:
    return sorted(
        path.name
        for path in warehouse.raw_lake.folder.iterdir()
        if raw_lake_step.DATA.fullmatch(path.name)
    )


def test_data_without_its_catalog_is_kept_and_its_source_is_not_read_again(
    duckdb_warehouse: DuckdbWarehouse, night: Night, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    place = warehouse.raw_lake
    # More than DuckLake keeps in the catalog (10 rows), so the data is in files.
    night(100)
    files, moved = data_files(warehouse), tmp_path / "moved.ducklake"
    assert files
    place.catalog.rename(moved)

    with pytest.raises(WarehouseRefusal, match=str(place.catalog)) as refused:
        night(200)
    assert refused.value.code == codes.LAKE_CATALOG_MISSING
    # A build reads the lake as well, and the load child may be the one to find out.
    for refuses in (warehouse.refuse_unsafe_build_file, warehouse.dlt_lake_destination):
        with pytest.raises(WarehouseRefusal, match=codes.LAKE_CATALOG_MISSING):
            refuses()
    with pytest.raises(raw_lake_step.Refused, match=codes.LAKE_CATALOG_MISSING):
        raw_lake_step.create(place.folder, lake.extension_directory())
    warehouse.clear_stale_build()

    assert data_files(warehouse) == files
    # Refused before the first package, so the other one did not load either.
    with duckdb.connect(str(warehouse.build_path), read_only=True) as connection:
        assert connection.execute(ASKED.format("raw_till.visits")).fetchall() == [
            (0, 100, 100)
        ]
    moved.rename(place.catalog)
    night(200)
    assert lake_rows(warehouse, ASKED.format("raw_lake.raw_shop.visits")) == [
        (0, 100, 100),
        (100, 100, 200),
    ]


def test_a_first_load_killed_before_the_catalog_had_its_name_starts_again(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    folder = duckdb_warehouse.raw_lake.folder
    raw_lake_step.create(folder, lake.extension_directory())
    (folder / raw_lake_step.CATALOG).rename(folder / raw_lake_step.NEW_CATALOG)

    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")

    assert lake_rows(duckdb_warehouse, VERSIONS) == [(1, 1)]
    assert len(data_folders(duckdb_warehouse)) == 1


SLOW = (
    "import time\nfill = step.fill\ndef slow(connection, parts):\n"
    "    fill(connection, parts)\n    time.sleep(120)\nstep.fill = slow"
)


def full_while_two_lakes_stand(
    warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A disk with room for one lake: a second one beside it takes the last byte."""

    def free(_: object) -> int:
        holding = [
            name
            for name in data_folders(warehouse)
            if any((warehouse.raw_lake.folder / name).rglob("*.parquet"))
        ]
        return 0 if len(holding) > 1 else 2**40

    monkeypatch.setattr(disk_floor, "free_bytes", free)


def test_a_copy_stopped_by_the_floor_gives_its_room_back_to_the_build(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(n, 1) for n in range(300)], "append")
    before = contents(warehouse)
    script = tmp_path / "slow_copy.py"
    script.write_text(broken_step(warehouse, SLOW)[3])
    monkeypatch.setattr(raw_lake_step, "__file__", str(script))
    full_while_two_lakes_stand(warehouse, monkeypatch)

    assert prepare(warehouse).steps == [raw_lake.STEP, "lake_prepare"]

    assert "the raw lake was not copied (StepRefusal)" in capsys.readouterr().err
    disk_floor.refuse_if_below(warehouse.raw_lake.folder, 1)
    left = {path.name for path in warehouse.raw_lake.folder.iterdir()}
    assert left == {raw_lake_step.CATALOG, *data_folders(warehouse)}
    assert contents(warehouse) == before


def test_a_load_clears_a_stopped_copy_before_it_asks_for_room(
    duckdb_warehouse: DuckdbWarehouse, night: Night, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The runner was stopped with the copy, so nothing cleared what it wrote."""
    warehouse = duckdb_warehouse
    # More than DuckLake keeps in the catalog (10 rows), so both lakes hold files.
    night(100)
    assert data_files(warehouse)
    with pytest.raises(StepFailedError, match="exited -9"):
        Step().run_step(
            "copy", "dbt_build", broken_step(warehouse, "step.keep_on_disk = kill")
        )
    full_while_two_lakes_stand(warehouse, monkeypatch)
    with pytest.raises(StepRefusal):
        disk_floor.refuse_if_below(warehouse.raw_lake.folder, 1)

    night(200)

    assert len(data_folders(warehouse)) == 1
    assert lake_rows(warehouse, ASKED.format("raw_lake.raw_shop.visits")) == [
        (0, 100, 100),
        (100, 100, 200),
    ]


# Rows that are committed and still in the write-ahead log, and some that are not.
KILLED_LOAD = """
import os, signal, sys
from pathlib import Path
from metrics_book_runner.warehouses import raw_lake_step as step
connection = step.connect(sys.argv[2], {})
step.attach(connection, Path(sys.argv[1]), step.ALIAS)
insert = (
    "insert into raw_lake.raw_shop.documents by name select 'k' || n as id, "
    "'k' || n as _dlt_id, 'k' as _dlt_load_id from "
)
connection.execute(insert + "range(500) as r(n)")
connection.execute("begin")
connection.execute(insert + "range(500, 900) as r(n)")
os.kill(os.getpid(), signal.SIGKILL)
"""


def test_a_load_killed_while_it_writes_leaves_a_lake_everyone_can_read(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(n, 1) for n in range(300)], "append")
    # Only the committed rows in the write-ahead log start with k.
    build_view(
        warehouse,
        "stg_docs",
        "select id from raw_lake.raw_shop.documents where id like 'k%'",
    )
    catalog_file = str(warehouse.raw_lake.catalog)
    command = [sys.executable, "-c", KILLED_LOAD, catalog_file]
    killed = subprocess.run([*command, lake.extension_directory()], check=False)
    assert killed.returncode == -signal.SIGKILL
    log = Path(f"{catalog_file}.wal")
    assert log.stat().st_size > 0
    count = "select count(*) from raw_lake.raw_shop.documents"

    # Read only, as dbt and a preview open it before the next load or build.
    assert lake_rows(warehouse, count) == [(800,)]
    views = {"view": relation("stg_docs", "staging", raw=False)}
    rows = warehouse.read_model_previews(views)["view"]
    assert any(str(cell).startswith("k") for row in rows for cell in row), rows
    assert log.exists()

    warehouse.clear_stale_build()
    assert not log.exists()
    assert lake_rows(warehouse, count) == [(800,)]
    load(warehouse, tmp_path, [document(n, 2) for n in range(10)], MERGE)
    assert lake_rows(warehouse, count) == [(800,)]


READER = """
import sys
from pathlib import Path
from metrics_book_runner.warehouses import raw_lake_step as step
connection = step.connect(sys.argv[2], {})
step.attach(connection, Path(sys.argv[1]), step.ALIAS, "read_only")
print(connection.execute("select count(*) from raw_lake.raw_shop.visits").fetchone()[0],
      flush=True)
sys.stdin.read()
"""


def test_a_load_that_meets_a_reader_changes_nothing_and_the_next_goes_on(
    duckdb_warehouse: DuckdbWarehouse, night: Night
) -> None:
    """The build lock keeps the runner's own previews and loads apart. This is a
    reader that is there all the same, such as a person's on the host."""
    warehouse = duckdb_warehouse
    night(10)
    before = contents(warehouse)
    catalog_file = str(warehouse.raw_lake.catalog)
    with subprocess.Popen(
        [sys.executable, "-c", READER, catalog_file, lake.extension_directory()],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as reader:
        assert reader.stdout is not None
        assert reader.stdout.readline() == "10\n"
        with pytest.raises(StepFailed, match="shop"):
            night(20)
        assert contents(warehouse) == before
        reader.communicate("")

    night(20)
    assert lake_rows(warehouse, ASKED.format("raw_lake.raw_shop.visits")) == [
        (0, 10, 10),
        (10, 10, 20),
    ]


def test_a_load_into_the_lake_spills_to_the_packages_scratch(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The jobs container's own disk is read only, and DuckDB's default is there.
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path / "scratch"))
    pipeline = load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")

    with pipeline.sql_client() as client:
        ((folder,),) = client.execute_sql("select current_setting('temp_directory')")

    assert folder == str(tmp_path / "scratch/raw_lake_spill")


def test_a_project_without_a_raw_lake_copies_nothing(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    assert raw_lake.STEP not in prepare(duckdb_warehouse).steps
    assert not duckdb_warehouse.raw_lake.folder.exists()
    attached = duckdb_warehouse.dbt_target()["attach"]
    assert isinstance(attached, list)
    assert [item["alias"] for item in attached] == ["lake"]


@pytest.mark.parametrize(
    ("days", "tried", "copied"),
    [
        (None, None, True),
        (7, None, True),
        (6.6, None, True),
        (6, None, False),
        (0, None, False),
        # A copy that failed is tried again a day later, not by every build.
        (7, 0.5, False),
        (None, 0.5, False),
        (None, 1, True),
    ],
)
def test_a_build_copies_once_a_week(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    days: float | None,
    tried: float | None,
    copied: bool,
) -> None:
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    now = datetime.now(UTC)
    last = None if days is None else now - timedelta(days=days)
    attempt = None if tried is None else now - timedelta(days=tried)

    steps = prepare(duckdb_warehouse, Step(last_copy=last, last_try=attempt)).steps

    assert (raw_lake.STEP in steps) is copied
    assert steps[-1] == "lake_prepare"


def test_a_build_goes_on_when_the_copy_fails(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    with duckdb_lake(duckdb_warehouse) as connection:
        connection.execute("comment on table raw_shop.documents is 'kept'")
    before = contents(duckdb_warehouse)

    assert prepare(duckdb_warehouse).steps == [raw_lake.STEP, "lake_prepare"]

    assert "the raw lake was not copied (StepFailedError)" in capsys.readouterr().err
    assert contents(duckdb_warehouse) == before


@pytest.mark.parametrize("due", [False, True])
def test_a_size_that_cannot_be_read_stops_no_build(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    due: bool,
) -> None:
    """The lakes are measured only for a copy that is due, and one that cannot
    be measured is a failed copy, which mb ops doctor reports."""
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    recorded: list[tuple[str, str, str, object]] = []

    class Recorded(Step):
        def record_step(self, name: str, kind: str, **named: Any) -> None:
            recorded.append((name, kind, named["status"], named["detail"]))

    def unreadable(self: DuckdbWarehouse) -> int:
        raise PermissionError("the lake's folder")

    monkeypatch.setattr(DuckdbWarehouse, "_build_bytes", unreadable)
    last = None if due else datetime.now(UTC)

    assert prepare(duckdb_warehouse, Recorded(last_copy=last)).steps == ["lake_prepare"]

    assert recorded == (
        [(raw_lake.STEP, "dbt_build", "failed", {"error": "PermissionError"})]
        if due
        else []
    )


def test_a_deleted_row_is_off_the_disk_with_the_first_build_after_a_copy(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    rows = [document(n, 1, note=f"note-{n:04d}-end") for n in range(400)]
    load(warehouse, tmp_path, rows, "append")
    gone = [document(0, 1, note="note-5", gone=True)]
    load(warehouse, tmp_path, gone, UPSERT, columns=HARD_DELETE)
    copy(warehouse)
    assert holds(warehouse, "note-0000-end")

    prepare(warehouse, Step(last_copy=datetime.now(UTC)))

    assert not holds(warehouse, "note-0000-end")
    assert holds(warehouse, "note-0001-end")


def test_a_deleted_row_is_off_the_disk_after_two_copies(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    rows = [document(n, 1, note=f"note-{n:04d}-end") for n in range(400)]
    load(warehouse, tmp_path, rows, "append")
    # The smallest note, which the catalog keeps as a statistic too.
    gone = [document(0, 1, note="note-5", gone=True)]
    load(warehouse, tmp_path, gone, UPSERT, columns=HARD_DELETE)
    assert holds(warehouse, "note-0000-end")
    assert b"note-0000-end" in warehouse.raw_lake.catalog.read_bytes()
    mode = warehouse.raw_lake.catalog.stat().st_mode

    copy(warehouse)
    assert b"note-0000-end" not in warehouse.raw_lake.catalog.read_bytes()
    copy(warehouse)

    assert not holds(warehouse, "note-0000-end")
    assert holds(warehouse, "note-0001-end")
    for path in warehouse.raw_lake.folder.rglob("*"):
        assert path.is_dir() or b"note-0000-end" not in path.read_bytes()
    assert warehouse.raw_lake.catalog.stat().st_mode == mode
    load(warehouse, tmp_path, [document(1, 2, note="again")], UPSERT)
    assert lake_rows(warehouse, "select count(*) from raw_lake.raw_shop.documents") == [
        (399,)
    ]
    # Text before and between what the copied file holds is found by its range.
    for note, found in (("again", 1), ("note-0000-end", 0), ("note-0399-end", 1)):
        sql = f"select count(*) from raw_lake.raw_shop.documents where note = '{note}'"
        assert lake_rows(warehouse, sql) == [(found,)]


def holds(warehouse: DuckdbWarehouse, text: str) -> bool:
    """Whether any data file on disk holds the text, named by the catalog or not."""
    return any(
        duckdb.execute(
            "select count(*) from parquet_scan(?) as rows "
            "where contains(cast(rows as varchar), ?)",
            [path, text],
        ).fetchone()
        != (0,)
        for path in data_files(warehouse)
    )


def test_a_copy_without_room_stops_before_it_writes(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(50)], "append")
    files = data_files(duckdb_warehouse)

    with pytest.raises(StepFailedError, match=r"build\.disk_floor: a copy"):
        copy(duckdb_warehouse, floor=2**62)

    assert data_files(duckdb_warehouse) == files


def test_a_copy_asks_room_for_the_rows_its_catalog_holds(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(3)], "append")
    # DuckLake keeps so few rows in the catalog: no data file holds them.
    assert data_files(duckdb_warehouse) == []
    change = (
        "room = step.refuse_without_room\n"
        "asked = []\n"
        "def counted(folder, needed, kept):\n"
        "    asked.append(needed)\n"
        "    held = (folder / step.CATALOG).stat().st_size\n"
        "    if len(asked) == 1 and needed < held:\n"
        "        step.refuse('build.disk_floor', f'asked {needed} for {held}')\n"
        "    room(folder, needed, kept)\n"
        "step.refuse_without_room = counted"
    )

    Step().run_step("copy", "dbt_build", broken_step(duckdb_warehouse, change))


def test_a_copy_that_took_more_than_its_room_is_not_taken(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(50)], "append")
    before = duckdb_warehouse.raw_lake.catalog.stat().st_ino
    # Room enough when the copy starts, and none left once it is written.
    change = (
        "room = step.refuse_without_room\n"
        "step.refuse_without_room = lambda folder, needed, kept: "
        "room(folder, needed, 0 if needed else 2**62)"
    )

    with pytest.raises(StepFailedError, match=r"build\.disk_floor"):
        Step().run_step("copy", "dbt_build", broken_step(duckdb_warehouse, change))

    assert duckdb_warehouse.raw_lake.catalog.stat().st_ino == before


def test_a_copy_leaves_room_for_the_build_after_it(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    monkeypatch.setenv(disk_floor.BUILD_DISK_FLOOR, "1000")
    asked: list[int] = []

    class Asked(Step):
        def run_watched_step(
            self, name: str, kind: str, argv: Sequence[str], *more: Any, **named: Any
        ) -> None:
            if name == raw_lake.STEP:
                asked.append(int(argv[-1]) - 1000)
            super().run_watched_step(name, kind, argv, *more, **named)

    load(warehouse, tmp_path, [document(n, 1) for n in range(300)], "append")
    raw = sum(p.stat().st_size for p in warehouse.raw_lake.folder.rglob("*.*ke*"))
    prepare(warehouse, Asked())
    # Nothing is built yet, so what the build reads says how much it may write.
    assert asked[0] >= raw > 0

    built_lake(warehouse, orders(7))
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create table t as select n from range(200000) as r(n)")
    marts = sum(p.stat().st_size for p in warehouse.lake.folder.rglob("*.parquet"))
    prepare(warehouse, Asked())
    assert marts > 0
    assert asked[1] >= warehouse.build_path.stat().st_size + marts


@pytest.mark.parametrize("name", ["MARTS_URI", "BACKUP_URI"])
def test_a_project_without_a_raw_lake_keeps_its_own_folder_of_that_name(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    folder = duckdb_warehouse.raw_lake.folder
    folder.mkdir(parents=True)
    (folder / "current").symlink_to(folder)
    monkeypatch.setenv(name, folder.as_uri())
    monkeypatch.setenv("LAKE_URI", (folder.parent / "lake").as_uri())

    warehouse = DuckdbWarehouse(
        build_path=duckdb_warehouse.build_path, marts=duckdb_warehouse.marts
    )
    warehouse.refuse_unsafe_build_file()
    warehouse.clear_stale_build()

    for refuses in (warehouse.refuse_unsafe_raw_lake, warehouse.dlt_lake_destination):
        with pytest.raises(WarehouseRefusal, match=name) as refused:
            refuses()
        assert refused.value.code == codes.LAKE_LOCATION_REFUSED


@pytest.mark.parametrize("built", [True, False])
def test_prune_drops_a_schema_of_the_raw_lake(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    built: bool,
) -> None:
    warehouse = duckdb_warehouse
    # No run holds the build lock here; the prune tests prove that guard.
    monkeypatch.setattr(warehouse, "confirm_prune_locks", lambda: None)
    load(warehouse, tmp_path, [document(1, 1)], "append")
    load(warehouse, tmp_path, [document(1, 1)], "append", package="ads")
    if built:
        with duckdb.connect(str(warehouse.build_path)) as connection:
            connection.execute("create schema staging")
    manifest = {"nodes": {}, "sources": {}, "macros": {}}
    entry = DropEntry("old_shop", "review", ("raw_shop",), ())

    plan = warehouse.plan_prune(entry, manifest, frozenset())
    assert plan.exclusions == ()
    assert plan.statements == ("drop schema if exists raw_lake.raw_shop cascade",)
    warehouse.apply_prune(plan)

    assert warehouse.raw_lake.schemas() & {"raw_shop", "raw_ads"} == {"raw_ads"}
    assert warehouse.plan_prune(entry, manifest, frozenset()).statements == ()


def test_prune_waits_for_what_dlt_did_not_make_in_the_raw_lake(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    monkeypatch.setattr(warehouse, "confirm_prune_locks", lambda: None)
    load(warehouse, tmp_path, [document(1, 1)], "append")
    with duckdb_lake(warehouse) as connection:
        connection.execute("create table raw_shop.by_hand (id int)")
        connection.execute("create view raw_shop.by_view as select 1 as id")
        connection.execute("create macro raw_shop.by_macro() as 1")
        connection.execute("create schema raw_records")
    by_hand = ("by_hand", "by_view", "by_macro")
    manifest = {"nodes": {}, "sources": {}, "macros": {}}
    whole = DropEntry("old_shop", "review", ("raw_shop",), ())
    part = DropEntry("old_docs", "review", (), (("raw_records", "documents"),))

    for entry, waits in (
        (whole, {("prune_unlisted_object", f"raw_shop.{name}") for name in by_hand}),
        (part, {("prune_raw_lake", "raw_records")}),
    ):
        plan = warehouse.plan_prune(entry, manifest, frozenset())
        assert waits <= set(plan.exclusions)
        assert plan.statements == ()


def test_a_first_load_that_failed_does_not_hold_the_schema(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    broken = tmp_path / "broken.jsonl"
    broken.write_text('{"id": "d1", "amount": "none"}\n')
    with pytest.raises(PipelineStepFailed):
        load(
            duckdb_warehouse,
            tmp_path,
            [dlt.mark.with_file_import(str(broken), "jsonl", 1)],
            "append",
            columns={"id": {"data_type": "text"}, "amount": {"data_type": "bigint"}},
        )

    assert "raw_shop" in duckdb_warehouse.raw_lake.schemas()
    duckdb_warehouse.refuse_moved_raw("raw_shop", in_lake=False)

    # The package then loads into the build file, and is read there.
    load(duckdb_warehouse, tmp_path, [document(0, 1)], "append", in_lake=False)
    raw = {"raw": relation("documents", "raw_shop", raw=True)}
    assert "d0" in str(duckdb_warehouse.read_model_previews(raw)["raw"])


def test_storage_counts_the_raw_lake(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(500)], "append")

    parts = {part.kind: part.bytes for part in duckdb_warehouse.storage().parts}

    assert parts["raw_lake"] >= duckdb_warehouse.raw_lake.catalog.stat().st_size


@pytest.mark.parametrize("loaded", [True, False])
def test_dbt_builds_a_staging_view_and_describes_a_source_in_the_raw_lake(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, loaded: bool
) -> None:
    warehouse = duckdb_warehouse
    prepare(warehouse)
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    if loaded:
        load(warehouse, tmp_path, [document(n, 1) for n in range(3)], "append")
        target = warehouse.dbt_target()
    else:
        # A deployed source whose first load has not run yet.
        target = warehouse.dbt_catalog_target(scratch)
    project = tmp_path / "dbt_project"
    (project / "models").mkdir(parents=True)
    files = {
        "dbt_project.yml": {
            "name": "raw_lake",
            "version": "1.0.0",
            "config-version": 2,
            "profile": "metrics_book",
            "models": {"+materialized": "view"},
        },
        "profiles.yml": {"metrics_book": {"target": "run", "outputs": {"run": target}}},
        "models/sources.yml": {
            "version": 2,
            "sources": [
                {
                    "name": "raw_shop",
                    "database": "raw_lake",
                    "tables": [{"name": "documents"}],
                }
            ],
        },
    }
    for name, document_ in files.items():
        (project / name).write_text(yaml.safe_dump(document_))
    (project / "models/stg_docs.sql").write_text(
        "select id, document->>'number' as number "
        "from {{ source('raw_shop', 'documents') }}"
    )
    folders = ("--project-dir", str(project), "--profiles-dir", str(project))
    # What the runner's build child gets, not all that this process has.
    environment = {n: os.environ[n] for n in BASE_STEP_ENVIRONMENT if n in os.environ}
    dbt = partial(run_dbt, environment=environment, check=False, timeout=300)
    if loaded:
        built = dbt("build", *folders)
        assert built.returncode == 0, built.stdout + built.stderr
    documented = dbt("docs", "generate", *folders)

    assert documented.returncode == 0, documented.stdout + documented.stderr
    found = (project / "target/catalog.json").read_text()
    assert ("source.raw_lake.raw_shop.documents" in found) is loaded
    assert not (warehouse.raw_lake.exists() and not loaded)
