"""The raw lake's upkeep, run as the step identity under `python -I`.

A pipeline with `store: lake` loads into a DuckLake beside the build file
(docs/specs/2026-12-18-raw-lake.md). Before each dbt build this step merges the
small files the loads left, rewrites the files that hold deleted rows, lets go of
old versions and writes the catalog anew, so a row that was deleted or replaced
leaves the disk.

Only stdlib and duckdb are imported, so nothing the project ships can change
what runs here.

argv: `<folder> <extension dir> <memory> <threads> <floor bytes>`.
"""

import os
import stat
import sys
from pathlib import Path
from typing import Any, NoReturn

import duckdb

# The SQL below writes this name as literal text.
ALIAS = "raw_lake"
CATALOG = "raw_lake.ducklake"
DATA = "data"
COMPRESSION = "zstd"
# A small file is one a merge may combine; a large one is left as it is.
SMALL_FILE_BYTES = 128 * 1024**2
# How long a file may hold deleted rows, and an old version is kept after that.
KEEP_DAYS = 7
OPTION_REFUSED = "lake.option_refused"


def refuse(code: str, message: str) -> NoReturn:
    print(f"{code}: {message}", flush=True)
    sys.exit(1)


def quote(text: str) -> str:
    """A SQL string literal, for a path ATTACH cannot bind."""
    if "\x00" in text:
        refuse("lake.path", "a path holds NUL")
    return "'" + text.replace("'", "''") + "'"


def attach(folder: Path, extension: str, settings: dict[str, Any]) -> Any:
    """A connection with the raw lake attached, made when there is none."""
    connection = duckdb.connect(
        config={
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            "extension_directory": extension,
            **settings,
        }
    )
    connection.load_extension("ducklake")
    catalog = quote("ducklake:" + str(folder / CATALOG))
    data = quote(str(folder / DATA) + "/")
    connection.execute(f"attach {catalog} as raw_lake (data_path {data})")
    return connection


def set_options(connection: Any) -> None:
    """JSON documents take about a third of the room under zstd."""
    current = connection.execute(
        "select value from raw_lake.options() where option_name = ? and scope = ?",
        ["parquet_compression", "GLOBAL"],
    ).fetchone()
    if current != (COMPRESSION,):
        connection.execute(
            "call raw_lake.set_option(?, ?)", ["parquet_compression", COMPRESSION]
        )


def create(folder: Path, extension: str) -> None:
    """An empty lake, for the first load into it."""
    for path in (folder, folder / DATA):
        path.mkdir(mode=0o750, parents=True, exist_ok=True)
    connection = attach(folder, extension, {})
    try:
        set_options(connection)
    finally:
        connection.close()


def plain_file(path: Path) -> None:
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        refuse("build_file_unsafe", f"{path.name} is not a plain file")


def tables(connection: Any) -> list[tuple[str, str]]:
    return [
        (schema, table)
        for schema, table in connection.execute(
            "select schema_name, table_name from duckdb_tables() "
            "where database_name = ? order by 1, 2",
            [ALIAS],
        ).fetchall()
    ]


def holds_old_deletes(connection: Any) -> set[tuple[str, str]]:
    """The tables with a file that holds deleted rows and is over KEEP_DAYS old.

    The file's age counts, not the delete's: each load that deletes from a file
    writes its delete file anew, so a busy file's deletes would never grow old.
    A file whose first version is gone from the catalog is an old one."""
    return {
        (schema, table)
        for schema, table in connection.execute(
            "select distinct s.schema_name, t.table_name "
            "from __ducklake_metadata_raw_lake.ducklake_data_file f "
            "join __ducklake_metadata_raw_lake.ducklake_delete_file d "
            "on d.data_file_id = f.data_file_id and d.end_snapshot is null "
            "join __ducklake_metadata_raw_lake.ducklake_table t "
            "on t.table_id = f.table_id and t.end_snapshot is null "
            "join __ducklake_metadata_raw_lake.ducklake_schema s "
            "on s.schema_id = t.schema_id and s.end_snapshot is null "
            "left join __ducklake_metadata_raw_lake.ducklake_snapshot n "
            "on n.snapshot_id = f.begin_snapshot "
            "where f.end_snapshot is null and (n.snapshot_time is null "
            "or n.snapshot_time < now() - to_days(?))",
            [KEEP_DAYS],
        ).fetchall()
    }


def live_bytes(connection: Any, schema: str, table: str) -> int:
    row = connection.execute(
        "select coalesce(sum(f.file_size_bytes), 0) "
        "from __ducklake_metadata_raw_lake.ducklake_data_file f "
        "join __ducklake_metadata_raw_lake.ducklake_table t "
        "on t.table_id = f.table_id and t.end_snapshot is null "
        "join __ducklake_metadata_raw_lake.ducklake_schema s "
        "on s.schema_id = t.schema_id and s.end_snapshot is null "
        "where f.end_snapshot is null and s.schema_name = ? and t.table_name = ?",
        [schema, table],
    ).fetchone()
    return int(row[0])


def refuse_without_room(folder: Path, needed: int, floor: int, table: str) -> None:
    """A rewrite holds the old files beside the new ones until they expire."""
    stats = os.statvfs(folder)
    free = stats.f_bavail * stats.f_frsize
    if free < needed + floor:
        refuse(
            "build.disk_floor",
            f"rewriting {table} needs {needed} bytes above the floor of {floor}; "
            f"{free} are free. Free disk on the host or give the volume more.",
        )


def write_catalog_anew(path: Path, settings: dict[str, Any]) -> None:
    """The same catalog in a new file, without what the old one still holds.

    DuckLake keeps the smallest and largest text of each column, and DuckDB leaves
    the bytes of a removed row in the file until it needs the room. A table's own
    smallest and largest never shrink, so those of text go: DuckLake reads none as
    unknown, and each file keeps its own."""
    catalog = path / CATALOG
    fresh = path / f"{CATALOG}.new"
    for leftover in (fresh, path / f"{CATALOG}.new.wal"):
        leftover.unlink(missing_ok=True)
    connection = duckdb.connect(config=settings)
    try:
        connection.execute(f"attach {quote(str(catalog))} as old")
        connection.execute(
            "update old.ducklake_table_column_stats as s "
            "set min_value = null, max_value = null from old.ducklake_column as c "
            "where c.table_id = s.table_id and c.column_id = s.column_id "
            "and lower(c.column_type) in ('varchar', 'json', 'blob')"
        )
        connection.execute(f"attach {quote(str(fresh))} as fresh")
        connection.execute("copy from database old to fresh")
        connection.execute("detach old")
        connection.execute("detach fresh")
    finally:
        connection.close()
    os.chmod(fresh, stat.S_IMODE(os.lstat(catalog).st_mode))
    os.replace(fresh, catalog)


def maintain(arguments: list[str]) -> None:
    folder, extension, memory, threads, floor = arguments
    path = Path(folder)
    os.umask(0o027)
    for suffix in ("", ".wal"):
        plain_file(path / f"{CATALOG}{suffix}")
    settings = {
        "memory_limit": memory,
        "threads": int(threads),
        "temp_directory": str(path / "spill"),
    }
    connection = attach(path, extension, settings)
    try:
        expected = str(path / DATA) + "/"
        row = connection.execute(
            "select value from raw_lake.options() where option_name = 'data_path'"
        ).fetchone()
        if row != (expected,):
            refuse(OPTION_REFUSED, f"the raw lake's data path is {row}, not {expected}")
        set_options(connection)
        connection.execute("set lock_configuration = true")
        connection.execute("call ducklake_flush_inlined_data('raw_lake')")
        old = holds_old_deletes(connection)
        for schema, table in tables(connection):
            if (schema, table) in old:
                refuse_without_room(
                    path,
                    live_bytes(connection, schema, table),
                    int(floor),
                    f"{schema}.{table}",
                )
                connection.execute(
                    "call ducklake_rewrite_data_files('raw_lake', ?, schema => ?, "
                    "delete_threshold => 0)",
                    [table, schema],
                )
            connection.execute(
                "call ducklake_merge_adjacent_files('raw_lake', ?, schema => ?, "
                "max_file_size => ?)",
                [table, schema, SMALL_FILE_BYTES],
            )
        # DuckLake never expires the latest version.
        connection.execute(
            "call ducklake_expire_snapshots('raw_lake', "
            "older_than => now() - to_days(?))",
            [KEEP_DAYS],
        )
        connection.execute(
            "call ducklake_cleanup_old_files('raw_lake', cleanup_all => true)"
        )
        connection.execute(
            "call ducklake_delete_orphaned_files('raw_lake', cleanup_all => true)"
        )
    finally:
        connection.close()
    write_catalog_anew(path, settings)


def main(arguments: list[str]) -> None:
    if len(arguments) != 5:
        refuse("lake.usage", "a folder, then four arguments")
    maintain(arguments)


if __name__ == "__main__":
    main(sys.argv[1:])
