"""What a step may have left in the raw lake, and who may open it (B5)."""

import os
import re
import shutil
from pathlib import Path

import duckdb
import pytest
from lake_container_support import LAKE_BUILD
from lake_support import StepFailedError
from raw_lake_support import RUN, build_view, catalog, copy, document, load, relation
from runner_support import REPOSITORY
from testkit.postgres import container_name, docker

from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.warehouses import WarehouseError, lake, raw_lake_step
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

VIEW = {"view": relation("stg_docs", "staging", raw=False)}


@pytest.fixture
def loaded(duckdb_warehouse: DuckdbWarehouse, tmp_path: Path) -> DuckdbWarehouse:
    load(duckdb_warehouse, tmp_path, [document(n, 1) for n in range(300)], "append")
    build_view(
        duckdb_warehouse, "stg_docs", "select id from raw_lake.raw_shop.documents"
    )
    return duckdb_warehouse


def name_the_file(warehouse: DuckdbWarehouse, path: Path) -> None:
    """Edits the catalog, as a step could, to name another file for the table."""
    with catalog(warehouse) as connection:
        edited = connection.execute(
            "update ducklake_data_file set path = ?, path_is_relative = false "
            "where table_id = (select table_id from ducklake_table "
            "where table_name = 'documents' and end_snapshot is null and schema_id = "
            "(select schema_id from ducklake_schema where schema_name = 'raw_shop' "
            "and end_snapshot is null)) returning data_file_id",
            [str(path)],
        ).fetchall()
    assert len(edited) == 1


def test_a_reader_opens_no_file_outside_the_lake_that_its_catalog_names(
    loaded: DuckdbWarehouse, tmp_path: Path
) -> None:
    assert set(loaded.read_model_previews(VIEW)) == {"view"}
    (file,) = loaded.raw_lake.folder.glob("data-*/raw_shop/documents/*.parquet")
    outside = tmp_path / "outside.parquet"
    inside = file.with_name("moved.parquet")

    # The same edit, to a place inside the lake, reads: the next refusal is the
    # folder's and not the edit's.
    shutil.copy(file, inside)
    name_the_file(loaded, inside)
    assert set(loaded.read_model_previews(VIEW)) == {"view"}

    shutil.copy(file, outside)
    name_the_file(loaded, outside)
    assert loaded.read_model_previews(VIEW) == {}


def test_a_view_that_reads_a_file_outside_the_lake_shows_nothing(
    loaded: DuckdbWarehouse, tmp_path: Path
) -> None:
    secret = tmp_path / "secret.csv"
    secret.write_text("id\nsecret\n")
    build_view(loaded, "stg_docs", f"select id from read_csv('{secret}')")

    assert loaded.read_model_previews(VIEW) == {}


def test_explain_refuses_a_macro_of_the_raw_lake(loaded: DuckdbWarehouse) -> None:
    # A view of the build file could call it, beside the build file's own guard.
    query = "select * from staging.stg_docs"
    assert loaded.explain_model(query).plan
    connection = raw_lake_step.connect(lake.extension_directory(), {})
    try:
        raw_lake_step.attach(connection, loaded.raw_lake.catalog, "raw_lake")
        connection.execute("create macro raw_lake.raw_shop.peek() as 1")
    finally:
        connection.close()

    with pytest.raises(WarehouseError, match=r"^diagnostics_sql$"):
        loaded.explain_model(query)


# A macro that takes the place of DuckDB's own list of tables, and lists none.
NO_TABLES = (
    "duckdb_tables() as table select null as schema_name, null as table_name, "
    "null as database_name where false"
)


def test_a_macro_in_the_raw_lake_hides_no_table_from_a_prune(
    loaded: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No run holds the build lock here; the prune tests prove that guard.
    monkeypatch.setattr(loaded, "confirm_prune_locks", lambda: None)
    connection = raw_lake_step.connect(lake.extension_directory(), {})
    try:
        raw_lake_step.attach(connection, loaded.raw_lake.catalog, "raw_lake")
        connection.execute("create table raw_lake.raw_shop.by_hand (id int)")
        connection.execute(f"create macro raw_lake.main.{NO_TABLES}")
    finally:
        connection.close()

    plan = loaded.plan_prune(
        DropEntry("old_shop", "review", ("raw_shop",), ()),
        {"nodes": {}, "sources": {}, "macros": {}},
        frozenset(),
    )

    assert ("prune_unlisted_object", "raw_shop.by_hand") in plan.exclusions
    assert plan.statements == ()


def test_a_macro_in_the_catalog_hides_nothing_a_copy_would_lose(
    loaded: DuckdbWarehouse,
) -> None:
    connection = raw_lake_step.connect(lake.extension_directory(), {})
    try:
        raw_lake_step.attach(connection, loaded.raw_lake.catalog, "raw_lake")
        connection.execute("comment on table raw_lake.raw_shop.documents is 'kept'")
    finally:
        connection.close()
    with catalog(loaded) as plain:
        plain.execute(f"create macro {NO_TABLES}")

    with pytest.raises(raw_lake_step.Refused, match="would lose the lake's tag"):
        raw_lake_step.refuse_what_a_copy_would_lose(
            loaded.raw_lake.catalog, lake.extension_directory()
        )


def test_a_reader_cannot_write_to_the_lake(loaded: DuckdbWarehouse) -> None:
    with duckdb.connect() as connection:
        loaded.raw_lake.attach_read_only(connection)
        with pytest.raises(duckdb.InvalidInputException, match="read-only"):
            connection.execute("delete from raw_lake.raw_shop.documents")
    with (
        loaded.raw_lake.connect() as connection,
        pytest.raises(duckdb.InvalidInputException, match="read-only"),
    ):
        connection.execute("delete from raw_shop.documents")


@pytest.mark.parametrize("kind", ["link", "fifo"])
@pytest.mark.parametrize(
    "name",
    ["raw_lake.ducklake", "raw_lake.ducklake.wal", "planted", "x\nremove $(build)"],
)
def test_a_planted_link_or_fifo_is_refused_before_anything_opens_it(
    loaded: DuckdbWarehouse, tmp_path: Path, kind: str, name: str
) -> None:
    planted = loaded.raw_lake.folder / name
    elsewhere = tmp_path / "elsewhere"
    if planted.exists():
        planted.rename(elsewhere)
    else:
        elsewhere.write_bytes(b"")
    if kind == "link":
        planted.symlink_to(elsewhere)
    else:
        os.mkfifo(planted)

    # The path alone: whoever removes the folder it is in loses every load.
    # Quoted, as a step chose the name: no line or command of its own gets out.
    quoted = re.escape(repr(str(planted)))
    with pytest.raises(WarehouseError, match=f"{quoted} is not what") as refused:
        loaded.refuse_unsafe_build_file()
    assert "\n" not in str(refused.value)
    with pytest.raises(WarehouseError):
        loaded.refuse_moved_raw("raw_other", in_lake=False)
    assert loaded.read_model_previews(VIEW) == {}


def test_the_copy_refuses_a_lake_that_writes_somewhere_else(
    loaded: DuckdbWarehouse, tmp_path: Path
) -> None:
    other = tmp_path / "other"
    other.mkdir()
    kept = other / "kept.parquet"
    kept.write_bytes(b"not the lake's")
    with catalog(loaded) as connection:
        changed = connection.execute(
            "update ducklake_metadata set value = ? where key = 'data_path' "
            "returning key",
            [f"{other}/"],
        ).fetchall()
    assert len(changed) == 1

    with pytest.raises(StepFailedError, match=r"lake\.option_refused") as refused:
        copy(loaded)
    assert kept.read_bytes() == b"not the lake's"
    # The path came from a catalog another pipeline could write: never repeat it.
    assert str(other) not in str(refused.value)


def test_the_copy_reads_no_file_outside_the_lake_that_its_catalog_names(
    loaded: DuckdbWarehouse, tmp_path: Path
) -> None:
    (file,) = loaded.raw_lake.folder.glob("data-*/raw_shop/documents/*.parquet")
    outside = tmp_path / "outside.parquet"
    inside = file.with_name("moved.parquet")
    shutil.copy(file, outside)
    shutil.copy(file, inside)

    name_the_file(loaded, outside)
    before = loaded.raw_lake.catalog.stat().st_ino
    with pytest.raises(StepFailedError, match="disabled by configuration"):
        copy(loaded)
    assert loaded.raw_lake.catalog.stat().st_ino == before

    # The same edit, to a place inside the lake, copies: the refusal was the
    # folder's and not the edit's.
    name_the_file(loaded, inside)
    copy(loaded)
    assert loaded.raw_lake.catalog.stat().st_ino != before


def test_the_lakes_place_takes_nothing_from_the_projects_environment(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    other = tmp_path / "other"
    for name, value in {
        "CATALOG": f"duckdb:///{other}/planted.ducklake",
        "STORAGE": other.as_uri(),
        "DUCKLAKE_NAME": "planted",
    }.items():
        monkeypatch.setenv(f"DESTINATION__DUCKLAKE__CREDENTIALS__{name}", value)

    load(duckdb_warehouse, tmp_path, [document(1, 1)], "append")

    assert duckdb_warehouse.raw_lake.schemas() >= {"raw_shop"}
    assert not other.exists()


# Runs as the worker (uid 1001). It starts the load, dbt's reader and the copy
# as the step identity (uid 1000), as the jobs lane does, and never opens the
# lake's catalog itself.
WORKER = (
    """
import os, subprocess, sys
from pathlib import Path
os.environ['MARTS_URI'] = 'file:///data/marts'
os.environ['BUILD_ARTIFACTS_URI'] = 'file:///data/build/artifacts'
os.environ['LAKE_URI'] = 'file:///data/build/lake'
os.umask(0o002)  # as entry.py sets it for the worker and its children
from metrics_book.project import WarehouseConfig
from metrics_book_runner.context import BASE_STEP_ENVIRONMENT
from metrics_book_runner.identity import child_command
from metrics_book_runner.warehouses import child_environment, load_warehouse
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
"""
    + LAKE_BUILD
    + '''
load = """
import dlt
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import load_warehouse
here = load_warehouse(WarehouseConfig('duckdb', {}))
pipeline = dlt.pipeline('shop', destination=here.dlt_lake_destination(),
                        dataset_name='raw_shop', pipelines_dir='/tmp/dlt')
rows = dlt.resource([{'id': 'd1'}, {'id': 'd2'}], name='documents')
pipeline.run(rows, loader_file_format='jsonl').raise_on_failed_jobs()
import duckdb
with duckdb.connect(str(here.build_path)) as connection:
    here.raw_lake.attach_read_only(connection)
    connection.execute('create schema staging')
    connection.execute('create view staging.stg_docs as '
                       'select id from raw_lake.raw_shop.documents')
"""
# What a load child gets, and PYTHONPATH for the sources under test.
policy = child_environment(WarehouseConfig('duckdb', {}), 'dlt_pipeline', set())
inherited = {*BASE_STEP_ENVIRONMENT, *policy.inherited, 'PYTHONPATH'}
environment = {**{n: os.environ[n] for n in inherited if n in os.environ},
               'HOME': '/tmp', 'RUNTIME__DLTHUB_TELEMETRY': 'false'}
subprocess.run(child_command([sys.executable, '-c', load]), env=environment, check=True)
here = load_warehouse(WarehouseConfig('duckdb', {}))
assert os.getuid() == 1001
catalog = here.raw_lake.catalog
assert catalog.stat().st_uid == 1000, catalog.stat()
assert not os.access(catalog, os.W_OK), 'the worker may write the catalog'
here.refuse_unsafe_build_file()
before = catalog.stat().st_ino
lake_build(here, {'fct_orders': 'select 7 as value'})
assert catalog.stat().st_ino != before, 'the weekly copy did not run'
assert catalog.stat().st_uid == 1000, catalog.stat()
assert not os.access(catalog, os.W_OK), 'the worker may write the copy'
part = {part.kind: part.bytes for part in here.storage().parts}
assert part['raw_lake'] > 0, part
view = ModelPreviewRelation(
    name='stg_docs', schema='staging', alias='stg_docs', columns=('id',),
    publication_run='RUN_ID', mart=False, synthetic=True)
rows = here.read_model_previews({'view': view})
assert 'd1' in str(rows), rows
print('raw-lake-ok')
'''
).replace("RUN_ID", RUN)

LAUNCHER = """
import subprocess, sys
from metrics_book_runner.identity import worker_command
subprocess.run(worker_command([sys.executable, '-c', WORKER]), check=True)
"""


def test_the_worker_runs_the_raw_lake_without_owning_or_opening_it(
    runner_image: str,
) -> None:
    output = docker(
        "run",
        "--rm",
        f"--name={container_name()}_raw_lake",
        "--pids-limit=512",
        "--init",
        "--user=0:0",
        "--cap-drop=ALL",
        "--cap-add=SETUID",
        "--cap-add=SETGID",
        "--cap-add=SETPCAP",
        "--cap-add=CHOWN",
        "--cap-add=KILL",
        "--security-opt=no-new-privileges:true",
        "--volume",
        f"{REPOSITORY / 'stack/runner/src'}:/override:ro",
        "--volume",
        f"{REPOSITORY / 'apps/cli/src'}:/override_cli:ro",
        "--env=PYTHONPATH=/override:/override_cli",
        "--env=MB_SECRETS_PROVIDER=env",
        "--entrypoint=/app/.venv/bin/python",
        runner_image,
        "-c",
        f"WORKER = {WORKER!r}\n{LAUNCHER}",
        timeout=600,
    )
    assert "raw-lake-ok" in output
