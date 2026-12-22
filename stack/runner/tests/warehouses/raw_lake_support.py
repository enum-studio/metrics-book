"""Loads into the raw lake, the way the load child writes one."""

import sys
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

import dlt
import duckdb
from dlt.common.schema.typing import TColumnSchema
from lake_support import Step
from testkit import ducklake

from metrics_book_runner.warehouses import lake, raw_lake, raw_lake_step
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation

RUN = "00000000-0000-4000-8000-00000000000a"
MERGE = {"disposition": "merge", "strategy": "delete-insert"}
UPSERT = {"disposition": "merge", "strategy": "upsert"}
HARD_DELETE: dict[str, TColumnSchema] = {
    "gone": {"data_type": "bool", "hard_delete": True}
}


def document(number: int, version: int, **more: object) -> dict[str, object]:
    return {
        "id": f"d{number}",
        "document": {"number": number, "version": version, "tags": ["a", "b"]},
        **more,
    }


def load(
    warehouse: DuckdbWarehouse,
    work: Path,
    rows: Iterable[Mapping[str, object]],
    write_disposition: Any,
    *,
    table: str = "documents",
    package: str = "shop",
    columns: Mapping[str, TColumnSchema] | None = None,
    in_lake: bool = True,
) -> dlt.Pipeline:
    """One load of a package from an empty working folder, as each run has."""
    destination = (
        warehouse.dlt_lake_destination if in_lake else warehouse.dlt_destination
    )
    pipeline = dlt.pipeline(
        pipeline_name=package,
        destination=destination(),
        dataset_name=f"raw_{package}",
        pipelines_dir=str(work / f"dlt_{len(list(work.glob('dlt_*')))}"),
    )
    resource = dlt.resource(
        list(rows),
        name=table,
        primary_key="id",
        write_disposition=write_disposition,
        columns={"document": {"data_type": "json"}, **(columns or {})},
        max_table_nesting=0,
    )
    pipeline.sync_destination()
    pipeline.extract(resource, loader_file_format="jsonl")
    pipeline.normalize()
    pipeline.load(destination()).raise_on_failed_jobs()
    return pipeline


def catalog(warehouse: DuckdbWarehouse) -> duckdb.DuckDBPyConnection:
    """The raw lake's catalog as the plain DuckDB file it is."""
    return duckdb.connect(str(warehouse.raw_lake.catalog))


def lake_rows(warehouse: DuckdbWarehouse, sql: str) -> list[tuple[Any, ...]]:
    with duckdb.connect(
        config={
            "extension_directory": str(ducklake.extension_directory()),
            "autoinstall_known_extensions": False,
        }
    ) as connection:
        connection.load_extension("ducklake")
        connection.execute(
            f"attach 'ducklake:{warehouse.raw_lake.catalog}' as raw_lake (read_only)"
        )
        return connection.execute(sql).fetchall()


def data_files(warehouse: DuckdbWarehouse) -> list[str]:
    """Every data file on disk, named by the catalog or not."""
    return sorted(str(path) for path in warehouse.raw_lake.folder.rglob("*.parquet"))


def contents(warehouse: DuckdbWarehouse) -> dict[str, list[tuple[Any, ...]]]:
    """Every row of every table, dlt's own included, in one order."""
    tables = lake_rows(
        warehouse,
        "select schema_name || '.\"' || table_name || '\"' from duckdb_tables() "
        "where database_name = 'raw_lake' order by 1",
    )
    return {
        table: lake_rows(warehouse, f"from raw_lake.{table} order by all")
        for (table,) in tables
    }


def step_command(warehouse: DuckdbWarehouse, *, floor: int = 0) -> list[str]:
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


def copy(warehouse: DuckdbWarehouse, *, floor: int = 0) -> None:
    """The weekly copy, as the jobs lane starts it."""
    command = step_command(warehouse, floor=floor)
    Step().run_step(raw_lake.STEP, "dbt_build", command)


def build_view(warehouse: DuckdbWarehouse, name: str, query: str) -> None:
    """A staging view over the raw lake, as dbt makes it in the build file."""
    warehouse.build_path.parent.mkdir(parents=True, exist_ok=True)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        warehouse.raw_lake.attach_read_only(connection)
        connection.execute("create schema if not exists staging")
        connection.execute(f"create or replace view staging.{name} as {query}")


def relation(name: str, schema: str, *, raw: bool) -> ModelPreviewRelation:
    return ModelPreviewRelation(
        name=name,
        schema=schema,
        alias=name,
        columns=("id",),
        publication_run=RUN,
        mart=False,
        synthetic=True,
        raw=raw,
    )
