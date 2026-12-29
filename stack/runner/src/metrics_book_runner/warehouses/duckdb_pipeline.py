"""dlt's DuckDB and DuckLake destinations, with a JSON lines file without a row
loaded as no rows, and a connection that opens no file but the load's own.

For a replaced table without rows dlt writes a JSON lines file without a line.
DuckDB's read_json gives such a file one column named json, so dlt's insert by
name fails the load, on every run until a row comes back
(docs/decisions/runner.md, An emptied table on DuckDB).

The load has its pipeline's credentials, and dbt writes to the same build file and
could to the raw lake. So nothing those files hold may reach another file from here.
"""

import gzip
import zlib
from pathlib import Path

import metrics_book.dlt_json  # noqa: F401

# isort: split
from dlt.common.destination import DestinationCapabilitiesContext
from dlt.common.destination.client import LoadJob
from dlt.common.destination.typing import PreparedTableSchema
from dlt.common.schema import Schema
from dlt.common.storages.load_package import ParsedLoadJobFileName
from dlt.destinations import duckdb, ducklake
from dlt.destinations.impl.duckdb.configuration import (
    ConnStatement,
    DuckDbBaseCredentials,
    DuckDbClientConfiguration,
)
from dlt.destinations.impl.duckdb.duck import DuckDbClient, DuckDbCopyJob
from dlt.destinations.impl.ducklake.configuration import DuckLakeClientConfiguration
from dlt.destinations.impl.ducklake.ducklake import DuckLakeClient, DuckLakeCopyJob

from metrics_book_runner.warehouses import ddl


def confine(credentials: DuckDbBaseCredentials, *folders: str | Path | None) -> None:
    """Every connection dlt opens with credentials reads the files of folders alone.
    dlt runs these after its settings and after `load ducklake`, and once each."""
    assert credentials.conn_pool is not None
    credentials.conn_pool.add_statements(
        [ConnStatement(sql) for sql in ddl.confinement(*filter(None, folders))]
    )


def load_files(working_dir: str | None) -> Path | None:
    """The folder of a pipeline's load files, not its parent, where dlt keeps its
    trace and state."""
    return Path(working_dir) / "load" if working_dir else None


def holds_nothing(path: Path) -> bool:
    """Whether a load file is a whole JSON lines file without a byte in it. Only
    a compressed file, dlt's default, says where it ends. One that was cut short,
    or that is not compressed, is left to DuckDB to read or refuse."""
    file = ParsedLoadJobFileName.parse(str(path))
    if file.file_format != "jsonl" or not file.is_compressed:
        return False
    if path.stat().st_size == 0:
        return False
    try:
        with gzip.open(path) as lines:
            return not lines.read(1)
    except (EOFError, gzip.BadGzipFile, zlib.error):
        return False


class CopyJob(DuckDbCopyJob):
    """dlt's job stays the one that runs, so the jobs that follow it, such as
    the replace of a staged table, still do."""

    def run(self) -> None:
        if not holds_nothing(Path(self._file_path)):
            super().run()


class Client(DuckDbClient):
    def __init__(
        self,
        schema: Schema,
        config: DuckDbClientConfiguration,
        capabilities: DestinationCapabilitiesContext,
    ) -> None:
        super().__init__(schema, config, capabilities)
        confine(config.credentials, load_files(config.pipeline_working_dir))

    def create_load_job(
        self,
        table: PreparedTableSchema,
        file_path: str,
        load_id: str,
        restore: bool = False,
    ) -> LoadJob:
        job = super().create_load_job(table, file_path, load_id, restore)
        return CopyJob(file_path) if type(job) is DuckDbCopyJob else job


class DuckdbDestination(duckdb):
    @property
    def client_class(self) -> type[DuckDbClient]:
        return Client

    @property
    def destination_type(self) -> str:
        # dlt names a destination and finds its settings by its class.
        return "dlt.destinations.duckdb"


class LakeCopyJob(DuckLakeCopyJob):
    def run(self) -> None:
        if not holds_nothing(Path(self._file_path)):
            super().run()


class LakeClient(DuckLakeClient):
    def __init__(
        self,
        schema: Schema,
        config: DuckLakeClientConfiguration,
        capabilities: DestinationCapabilitiesContext,
    ) -> None:
        super().__init__(schema, config, capabilities)
        # The lake's data folder is beside its catalog.
        catalog = config.credentials.catalog.database
        assert catalog, "a lake without a path would open the working folder"
        confine(
            config.credentials,
            load_files(config.pipeline_working_dir),
            Path(catalog).parent,
        )

    def create_load_job(
        self,
        table: PreparedTableSchema,
        file_path: str,
        load_id: str,
        restore: bool = False,
    ) -> LoadJob:
        job = super().create_load_job(table, file_path, load_id, restore)
        return LakeCopyJob(file_path) if type(job) is DuckLakeCopyJob else job


class DucklakeDestination(ducklake):
    @property
    def client_class(self) -> type[DuckLakeClient]:
        return LakeClient

    @property
    def destination_type(self) -> str:
        return "dlt.destinations.ducklake"
