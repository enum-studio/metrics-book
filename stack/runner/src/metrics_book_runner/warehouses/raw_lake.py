"""Raw tables in a DuckLake of their own, beside the build file.

A pipeline with `store: lake` in its pipeline.yml loads here instead of into
`build.duckdb` (docs/specs/2026-12-18-raw-lake.md). It is not the marts' lake,
which every build restores from the served generation. The load child writes it,
`raw_lake_step.py` keeps it tidy, and everything else opens it read only, as the
step identity. Its catalog is step-written input: no process of the worker's
identity opens it with DuckDB.
"""

import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

import duckdb

from metrics_book_runner.disk_floor import FloorWatch, build_floor_bytes
from metrics_book_runner.warehouses import ddl, lake, local_file_uri, raw_lake_step

if TYPE_CHECKING:
    from dlt.common.destination import Destination

    from metrics_book_runner.context import JobContext

FOLDER = "raw_lake"
ALIAS = raw_lake_step.ALIAS
STEP = "lake_raw_maintain"
STEP_TIMEOUT_SECONDS = 4 * 3600


@dataclass(frozen=True)
class RawLake:
    folder: Path

    @property
    def catalog(self) -> Path:
        return self.folder / raw_lake_step.CATALOG

    @property
    def data(self) -> Path:
        return self.folder / raw_lake_step.DATA

    def exists(self) -> bool:
        """Whether a load has made it. A folder this process may not enter is an
        error: to call it missing would skip the upkeep without a word."""
        try:
            os.lstat(self.catalog)
        except FileNotFoundError:
            return False
        return True

    def attachment(self, scratch: Path | None = None) -> dict[str, object]:
        """How dbt attaches it: its sources are read there and nothing is built.
        scratch holds an empty one, for a catalog made before the first load."""
        if scratch is None:
            return {
                "path": f"ducklake:{self.catalog}",
                "alias": ALIAS,
                "read_only": True,
            }
        return {
            "path": f"ducklake:{scratch / raw_lake_step.CATALOG}",
            "alias": ALIAS,
            "options": {"data_path": f"{scratch / raw_lake_step.DATA}/"},
        }

    def connect(self) -> duckdb.DuckDBPyConnection:
        """A connection whose own database is the lake, read only."""
        return duckdb.connect(
            f"ducklake:{self.catalog}",
            read_only=True,
            config={
                "extension_directory": lake.extension_directory(),
                "autoinstall_known_extensions": False,
            },
        )

    def schemas(self) -> frozenset[str]:
        if not self.exists():
            return frozenset()
        with self.connect() as connection:
            rows = connection.execute(
                "select schema_name from duckdb_schemas() "
                "where database_name = current_database() and not internal"
            ).fetchall()
        return frozenset(name for (name,) in rows)

    def attach_read_only(self, connection: duckdb.DuckDBPyConnection) -> None:
        directory = ddl.string_literal(lake.extension_directory())
        connection.execute("set autoinstall_known_extensions = false")
        connection.execute(f"set extension_directory = {directory}")
        connection.load_extension("ducklake")
        catalog = ddl.string_literal(f"ducklake:{self.catalog}")
        connection.execute(f"attach {catalog} as raw_lake (read_only)")


def raw_lake(build_path: Path, marts_lake: Path) -> RawLake:
    """The raw lake's folder, which follows the build file and has no setting."""
    folder = build_path.parent / FOLDER
    others = {"LAKE_URI": marts_lake} | {
        name: local_file_uri(name)
        for name in lake.PROTECTED_LOCATIONS
        if name in os.environ
    }
    for name, other in others.items():
        if lake.inside(folder, other) or lake.inside(other, folder):
            raise lake.location_refused(
                str(other),
                f"{name} may not equal, contain or sit inside {folder}, where "
                "the raw lake is.",
            )
    return RawLake(folder)


def destination(
    place: RawLake, *, threads: int, memory_limit: str
) -> "Destination[Any, Any]":
    """dlt's own DuckLake destination. Its `duckdb` destination also opens a lake,
    but writes an upsert's deletes as DuckLake does not take them."""
    from metrics_book.dlt_json import dlt

    # isort: split
    from dlt.destinations.impl.ducklake.configuration import DuckLakeCredentials

    extension = lake.extension_directory()
    if not place.exists():
        raw_lake_step.create(place.folder, extension)
    credentials = DuckLakeCredentials(
        ALIAS, catalog=f"duckdb:///{place.catalog}", storage=place.data.as_uri()
    )
    credentials.global_config = {
        "autoinstall_known_extensions": False,
        "extension_directory": extension,
        "threads": threads,
        "memory_limit": memory_limit,
    }
    # dlt loads a listed extension before it applies the settings above.
    credentials.statements = ["load ducklake"]
    credentials.resolve()
    return dlt.destinations.ducklake(
        credentials=credentials,
        preferred_loader_file_format="jsonl",
        max_parallel_load_jobs=1,
    )


def maintain(
    place: RawLake, context: "JobContext", *, threads: int, memory_limit: str
) -> None:
    """Runs the upkeep step, when a load has made the lake."""
    if not place.exists():
        return
    floor = build_floor_bytes()
    context.run_watched_step(
        STEP,
        "dbt_build",
        [
            sys.executable,
            "-I",
            str(Path(raw_lake_step.__file__).resolve()),
            str(place.folder),
            lake.extension_directory(),
            memory_limit,
            str(threads),
            str(floor),
        ],
        {},
        timeout_seconds=STEP_TIMEOUT_SECONDS,
        watch=FloorWatch([place.folder], floor),
    )
