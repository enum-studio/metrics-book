"""Raw tables in a DuckLake of their own, beside the build file.

A pipeline with `store: lake` in its pipeline.yml loads here instead of into
`build.duckdb` (docs/specs/2026-12-18-raw-lake.md). It is not the marts' lake,
which every build restores from the served generation. The load child writes it,
`raw_lake_step.py` copies it into a new one each week, and everything else opens
it read only, as the step identity. Its catalog is step-written input: no process
of the worker's identity opens it with DuckDB.
"""

import os
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

import duckdb
from psycopg.sql import SQL, Identifier

from metrics_book import duckdb_open
from metrics_book.lake import CLOSED
from metrics_book.output.codes import LAKE_CATALOG_MISSING
from metrics_book_runner.disk_floor import FloorWatch, build_floor_bytes
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseRefusal,
    ddl,
    lake,
    local_file_uri,
    raw_lake_step,
)

if TYPE_CHECKING:
    from dlt.common.destination import Destination

    from metrics_book_runner.context import JobContext

FOLDER = "raw_lake"
ALIAS = raw_lake_step.ALIAS
# The api's ops doctor reads the steps of this name (services/ops-health.ts).
STEP = "lake_raw_copy"
STEP_TIMEOUT_SECONDS = 4 * 3600
DROP = f"drop schema if exists {ALIAS}."
# What a load or a copy that was stopped leaves beside the catalog.
LEFTOVERS = frozenset(
    {f"{raw_lake_step.CATALOG}.wal", raw_lake_step.NEW_CATALOG, raw_lake_step.SPILL}
)
# A night before the week is full, so a build that starts a little earlier than
# last week's does not wait a day more.
COPY_AFTER = timedelta(days=6, hours=12)
# A failed copy is tried again by the first build a day later.
RETRY_AFTER = timedelta(hours=20)


@dataclass(frozen=True)
class RawLake:
    folder: Path

    @property
    def catalog(self) -> Path:
        return self.folder / raw_lake_step.CATALOG

    def exists(self) -> bool:
        """Whether a load has made it. A folder this process may not enter is an
        error: to call it missing would skip the upkeep without a word."""
        try:
            os.lstat(self.catalog)
        except (FileNotFoundError, NotADirectoryError):
            return False
        return True

    def refuse_lost_catalog(self) -> None:
        """Stops when the data is there and the catalog is not. A load would make
        an empty lake, find no place to go on from, and read every source from its
        start."""
        if self.exists() or not raw_lake_step.holds_data(self.folder):
            return
        raise WarehouseRefusal(
            LAKE_CATALOG_MISSING,
            field="raw_lake",
            value=str(self.catalog),
            rule="The raw lake's data files are there and its catalog is not. "
            "Nothing was removed and no source was read.",
            suggestion="Put the catalog back from where it was moved or from an "
            "image of the server. Without it the data cannot be read: to load every "
            "source of the lake from its start, first check what that costs the "
            "source, then remove the whole raw_lake folder "
            "(docs/operations/serving-state.md).",
        )

    def has_leftovers(self) -> bool:
        """Whether `settle` has something to do, by the names in the folder."""
        if not self.exists():
            return False
        names = {child.name for child in self.folder.iterdir()}
        data = [name for name in names if raw_lake_step.DATA.fullmatch(name)]
        return len(data) > 1 or not names.isdisjoint(LEFTOVERS)

    def settle(self) -> None:
        raw_lake_step.settle(self.folder, lake.extension_directory(), {})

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
            "options": {"data_path": f"{scratch / 'raw_lake_data'}/"},
        }

    def connect(self) -> duckdb.DuckDBPyConnection:
        """A connection whose own database is the lake, read only. dlt needs that, as
        it works on copies of a connection. The lake is attached before anything is
        closed, so only the native child asks, which holds no credential."""
        return duckdb_open.connect(
            f"ducklake:{self.catalog}",
            read_only=True,
            config={
                "extension_directory": lake.extension_directory(),
                "autoinstall_known_extensions": False,
            },
        )

    def read(self) -> duckdb.DuckDBPyConnection:
        """The lake as the connection's own, for a process that may hold a
        credential."""
        connection: duckdb.DuckDBPyConnection = raw_lake_step.read(
            self.folder, lake.extension_directory()
        )
        connection.execute(f"use {ALIAS}")
        return connection

    def schemas(self) -> frozenset[str]:
        if not self.exists():
            return frozenset()
        with self.read() as connection:
            rows = connection.execute(
                "select schema_name from system.main.duckdb_schemas() where "
                "database_name = system.main.current_database() and not internal"
            ).fetchall()
        return frozenset(name for (name,) in rows)

    def loaded_schemas(self) -> frozenset[str]:
        """The schemas a load has completed in. A first load that failed leaves
        one too, and that holds no data anyone reads."""
        if not self.exists():
            return frozenset()
        with self.read() as connection:
            return loaded_schemas(connection)

    def drop(self, statement: str) -> None:
        """Drops a schema. Its rows leave the disk with the copies that follow."""
        connection = raw_lake_step.connect(lake.extension_directory(), {})
        try:
            raw_lake_step.attach(connection, self.catalog, ALIAS)
            connection.execute(statement)
        finally:
            connection.close()

    def attach_read_only(self, connection: duckdb.DuckDBPyConnection) -> None:
        connection.execute("set autoinstall_known_extensions = false")
        ddl.set_extension_directory(connection, lake.extension_directory())
        connection.load_extension("ducklake")
        connection.execute(
            raw_lake_step.attach_statement(self.catalog, ALIAS, "read_only")
        )


def drop_statement(schema: str) -> str:
    return f"{DROP}{ddl.identifier(schema)} cascade"


def loaded_schemas(connection: duckdb.DuckDBPyConnection) -> frozenset[str]:
    """The schemas of the connection's own database with a completed dlt load."""
    schemas = connection.execute(
        "select schema_name from system.main.duckdb_tables() "
        "where table_name = '_dlt_loads' "
        "and database_name = system.main.current_database()"
    ).fetchall()
    return frozenset(
        schema
        for (schema,) in schemas
        if connection.execute(
            SQL("select exists(select 1 from {}._dlt_loads where status = 0)")
            .format(Identifier(ddl.identifier(schema)))
            .as_string()
        ).fetchone()
        == (True,)
    )


def raw_lake(build_path: Path) -> RawLake:
    """The raw lake's folder, which follows the build file and has no setting."""
    return RawLake(build_path.parent / FOLDER)


def refuse_shared_place(place: RawLake, marts_lake: Path) -> None:
    """Asked only of a project with a raw lake: another may keep what it likes in a
    folder of this name."""
    folder = place.folder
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


def destination(
    place: RawLake, *, threads: int, memory_limit: str
) -> "Destination[Any, Any]":
    """dlt's own DuckLake destination. Its `duckdb` destination also opens a lake,
    but writes an upsert's deletes as DuckLake does not take them."""
    import metrics_book.dlt_json  # noqa: F401
    from metrics_book_runner.warehouses.duckdb_pipeline import DucklakeDestination

    # isort: split
    from dlt.destinations.impl.ducklake.configuration import DuckLakeCredentials

    extension = lake.extension_directory()
    place.refuse_lost_catalog()
    try:
        if not place.exists():
            raw_lake_step.create(place.folder, extension)
        data = raw_lake_step.current_data(place.folder, extension)
    except raw_lake_step.Refused as refused:
        raise WarehouseRefusal(
            refused.code,
            field="raw_lake",
            value=str(place.folder),
            rule=f"The raw lake could not be opened: {refused.message.rstrip('.')}.",
            suggestion="The catalog holds the full path of its data: if the build "
            "folder was moved, move it back (docs/standards/pipelines.md). Otherwise "
            "ask a person to check the raw_lake folder beside the build file; mb ops "
            "doctor says whether its last copy worked.",
        ) from None
    credentials = DuckLakeCredentials(
        ALIAS, catalog=f"duckdb:///{place.catalog}", storage=data.as_uri()
    )
    credentials.global_config = {
        **CLOSED,
        **duckdb_open.OPTIONS,
        "extension_directory": extension,
        "threads": threads,
        "memory_limit": memory_limit,
        # The lake's connection has no file of its own to spill beside. This is
        # the package's scratch folder, whose size the load watches.
        "temp_directory": str(Path(tempfile.gettempdir()) / "raw_lake_spill"),
    }
    # dlt loads a listed extension before it applies the settings above.
    credentials.statements = ["load ducklake"]
    credentials.resolve()
    return DucklakeDestination(
        credentials=credentials,
        preferred_loader_file_format="jsonl",
        max_parallel_load_jobs=1,
    )


def copy_is_due(context: "JobContext") -> bool:
    """Whether the last copy that worked is a week old. One that failed counts
    for nothing, but the next try waits a day: a copy that fails late would
    otherwise hold every build's lock for as long again."""
    row = context.connection.execute(
        "select max(s.started_at) filter (where s.status = 'passed'), "
        "max(s.started_at) from run_step s join run r on r.id = s.run_id "
        "where s.name = %s and s.kind = 'dbt_build' and r.trigger <> 'bench'",
        (STEP,),
    ).fetchone()
    copied, tried = row if row else (None, None)
    now = datetime.now(UTC)
    return (copied is None or now - copied >= COPY_AFTER) and (
        tried is None or now - tried >= RETRY_AFTER
    )


def copy_weekly(
    place: RawLake,
    context: "JobContext",
    *,
    threads: int,
    memory_limit: str,
    build_bytes: Callable[[], int],
) -> bool:
    """Copies the raw lake when a load has made one and the week is over, and leaves
    build_bytes free for the build. False when the copy failed. The bytes are
    counted only for a copy that is due: that walks both lakes.

    A copy that fails leaves the lake as it was, so the build goes on with it, once
    the caller has cleared what the copy wrote. The step is recorded as failed and
    `mb ops doctor` says what is missed."""
    from metrics_book_runner.context import StepFailed

    if not place.exists() or not copy_is_due(context):
        return True
    floor = build_floor_bytes()
    started_at, start = datetime.now(UTC), time.monotonic()
    try:
        needed = floor + build_bytes()
    except OSError as error:
        context.record_step(
            STEP,
            "dbt_build",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status="failed",
            detail={"error": type(error).__name__},
        )
        _say_not_copied(error)
        return False
    try:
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
                str(needed),
            ],
            {},
            timeout_seconds=STEP_TIMEOUT_SECONDS,
            watch=FloorWatch([place.folder], floor),
        )
    except (StepFailed, StepRefusal, TimeoutError) as error:
        _say_not_copied(error)
        return False
    return True


def _say_not_copied(error: BaseException) -> None:
    print(
        f"mbr: the raw lake was not copied ({type(error).__name__}). The build "
        "goes on with the lake as it was; deleted rows stay on the disk until "
        "a copy works.",
        file=sys.stderr,
    )
