"""Raw tables in a DuckLake of their own (docs/specs/2026-12-18-raw-lake.md)."""

from pathlib import Path

import dlt
import duckdb
import pytest
import yaml
from dlt.pipeline.exceptions import PipelineStepFailed
from lake_support import Step, StepFailedError, prepare
from raw_lake_support import (
    HARD_DELETE,
    MERGE,
    UPSERT,
    age,
    build_view,
    catalog,
    document,
    lake_rows,
    load,
    relation,
)
from testkit.dbt import run_dbt

from metrics_book.output import codes
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.warehouses import WarehouseRefusal, raw_lake_step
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


def test_documents_are_json_columns_in_zstd_files(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(2000)], "append")

    assert lake_rows(
        duckdb_warehouse,
        "select data_type from duckdb_columns() where database_name = 'raw_lake' "
        "and table_name = 'documents' and column_name = 'document'",
    ) == [("JSON",)]
    files = list((duckdb_warehouse.raw_lake.data / "raw_shop").rglob("*.parquet"))
    assert files
    compression = duckdb.execute(
        "select distinct compression from parquet_metadata(?)",
        [[str(f) for f in files]],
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


def test_the_upkeep_merges_small_files_and_keeps_every_row(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    for batch in range(4):
        rows = [document(batch * 100 + n, batch) for n in range(100)]
        load(warehouse, tmp_path, rows, "append")
    live = (
        "select count(*) from ducklake_data_file f join ducklake_table t "
        "using (table_id) where t.table_name = 'documents' and f.end_snapshot is null"
    )
    before = lake_rows(warehouse, VERSIONS)

    steps = prepare(warehouse).steps

    assert steps[0] == "lake_raw_maintain"
    assert lake_rows(warehouse, VERSIONS) == before
    with catalog(warehouse) as connection:
        assert connection.execute(live).fetchone() == (1,)


def test_a_project_without_a_raw_lake_runs_no_upkeep(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    assert "lake_raw_maintain" not in prepare(duckdb_warehouse).steps
    assert not duckdb_warehouse.raw_lake.folder.exists()
    attached = duckdb_warehouse.dbt_target()["attach"]
    assert isinstance(attached, list)
    assert [item["alias"] for item in attached] == ["lake"]


def test_a_deleted_row_leaves_the_disk_within_fifteen_days(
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

    prepare(warehouse)
    # Young files are left alone: a rewrite each night would copy the table.
    assert holds(warehouse, "note-0000-end")

    age(warehouse, raw_lake_step.KEEP_DAYS + 1)
    prepare(warehouse)
    age(warehouse, raw_lake_step.KEEP_DAYS + 1)
    prepare(warehouse)

    assert not holds(warehouse, "note-0000-end")
    assert b"note-0000-end" not in warehouse.raw_lake.catalog.read_bytes()
    with catalog(warehouse) as connection:
        assert "note-0000-end" not in str(
            connection.execute("from ducklake_table_column_stats").fetchall()
        )
    assert holds(warehouse, "note-0001-end")
    assert warehouse.raw_lake.catalog.stat().st_mode == mode
    # The new catalog takes the next load.
    load(warehouse, tmp_path, [document(1, 2, note="again")], UPSERT)
    assert lake_rows(warehouse, "select count(*) from raw_lake.raw_shop.documents") == [
        (399,)
    ]


def holds(warehouse: DuckdbWarehouse, text: str) -> bool:
    """Whether any data file on disk holds the text, named by the catalog or not."""
    files = [str(path) for path in warehouse.raw_lake.data.rglob("*.parquet")]
    return any(
        duckdb.execute(
            "select count(*) from parquet_scan(?) as rows "
            "where contains(cast(rows as varchar), ?)",
            [path, text],
        ).fetchone()
        != (0,)
        for path in files
    )


def test_a_rewrite_without_room_stops_before_it_writes(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(50)], "append")
    gone = [document(7, 1, gone=True)]
    load(duckdb_warehouse, tmp_path, gone, UPSERT, columns=HARD_DELETE)
    age(duckdb_warehouse, raw_lake_step.KEEP_DAYS + 1)
    context = Step()

    with pytest.raises(StepFailedError, match=r"build\.disk_floor: rewriting"):
        context.run_step(
            "lake_raw_maintain",
            "dbt_build",
            step_command(duckdb_warehouse, floor=2**62),
        )


def step_command(warehouse: DuckdbWarehouse, *, floor: int) -> list[str]:
    import sys

    from metrics_book_runner.warehouses import lake

    return [
        sys.executable,
        "-I",
        raw_lake_step.__file__,
        str(warehouse.raw_lake.folder),
        lake.extension_directory(),
        "1GiB",
        "2",
        str(floor),
    ]


@pytest.mark.parametrize("built", [True, False])
def test_prune_waits_for_a_schema_in_the_raw_lake(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    built: bool,
) -> None:
    # No run holds the build lock here; the prune tests prove that guard.
    monkeypatch.setattr(duckdb_warehouse, "confirm_prune_locks", lambda: None)
    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")
    if built:
        with duckdb.connect(str(duckdb_warehouse.build_path)) as connection:
            connection.execute("create schema staging")
    manifest = {"nodes": {}, "sources": {}, "macros": {}}
    entry = DropEntry("old_shop", "review", ("raw_shop",), ())

    plan = duckdb_warehouse.plan_prune(entry, manifest, frozenset())

    assert plan.exclusions == (("prune_raw_lake", "raw_shop"),)
    assert plan.statements == ()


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
    if loaded:
        built = run_dbt("build", *folders, check=False, timeout=300)
        assert built.returncode == 0, built.stdout + built.stderr
    documented = run_dbt("docs", "generate", *folders, check=False, timeout=300)

    assert documented.returncode == 0, documented.stdout + documented.stderr
    found = (project / "target/catalog.json").read_text()
    assert ("source.raw_lake.raw_shop.documents" in found) is loaded
    assert not (warehouse.raw_lake.exists() and not loaded)
