"""The raw lake's weekly copy, run as the step identity under `python -I`.

A pipeline with `store: lake` loads into a DuckLake beside the build file
(docs/specs/2026-12-18-raw-lake.md). DuckLake keeps what a load deleted or
replaced: in old files, and as the smallest and largest value of a column in its
catalog. So this step copies the rows that are still there into a new, empty
lake, compares the two, and puts the new catalog in the old one's place.

A catalog names its own data folder, so the switch is one rename of one file. A
run that dies before it leaves the old lake as it was, and what it had written is
removed by the next run. The old data folder stays until the next copy, for a
reader that has it open.

The old catalog is attached read only from the first row to the rename: DuckDB's
lock on the file then keeps every writer out. The loads hold the same build lock
as this step, so none is waiting.

Only stdlib and duckdb are imported, so nothing the project ships can change
what runs here.

argv: `<folder> <extension dir> <memory> <threads> <floor bytes>`.
"""

import os
import re
import shutil
import stat
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, NoReturn

import duckdb

# The SQL below writes these names as literal text.
ALIAS = "raw_lake"
FRESH = "fresh"
CATALOG = "raw_lake.ducklake"
NEW_CATALOG = f"{CATALOG}.new"
# The data folder is named after the moment it was made.
DATA = re.compile(r"data-[0-9]{8}T[0-9]{12}Z")
COMPRESSION = "zstd"
OPTION_REFUSED = "lake.option_refused"
COPY_DIFFERS = "lake.copy_differs"

# What DuckLake writes about files and versions. A copy has its own.
OWN_TO_EACH = frozenset(
    {
        "column_mapping",
        "data_file",
        "delete_file",
        "file_column_stats",
        "file_partition_value",
        "file_variant_stats",
        "files_scheduled_for_deletion",
        "inlined_data_tables",
        "name_mapping",
        "schema_versions",
        "snapshot",
        "snapshot_changes",
        "table_column_stats",
        "table_stats",
    }
)
# What a table is, by schema, table and column name: the ids differ in a copy.
NAMED = (
    "from {meta}.ducklake_table t join {meta}.ducklake_schema s "
    "on s.schema_id = t.schema_id and s.end_snapshot is null "
)
DESCRIBED = {
    "schema": "select schema_name from {meta}.ducklake_schema "
    "where end_snapshot is null",
    "table": "select s.schema_name, t.table_name " + NAMED + "where "
    "t.end_snapshot is null",
    "column": "select s.schema_name, t.table_name, "
    "row_number() over (partition by c.table_id order by c.column_order, "
    "c.column_id), c.column_name, c.column_type, c.nulls_allowed, "
    "c.initial_default, c.default_value, c.default_value_type, "
    "c.default_value_dialect, p.column_name " + NAMED + "join {meta}.ducklake_column c "
    "on c.table_id = t.table_id and c.end_snapshot is null "
    "left join {meta}.ducklake_column p on p.table_id = c.table_id "
    "and p.column_id = c.parent_column and p.end_snapshot is null "
    "where t.end_snapshot is null",
    "partition_column": "select s.schema_name, t.table_name, k.partition_key_index, "
    "c.column_name, k.transform " + NAMED + "join {meta}.ducklake_partition_info i "
    "on i.table_id = t.table_id and i.end_snapshot is null "
    "join {meta}.ducklake_partition_column k on k.partition_id = i.partition_id "
    "and k.table_id = i.table_id join {meta}.ducklake_column c "
    "on c.table_id = t.table_id and c.column_id = k.column_id "
    "and c.end_snapshot is null where t.end_snapshot is null",
    "metadata": "select key, value, scope from {meta}.ducklake_metadata "
    "where key not in ('data_path', 'created_by', 'version')",
}
COVERED = frozenset({*DESCRIBED, "partition_info"})


def refuse(code: str, message: str) -> NoReturn:
    print(f"{code}: {message}", flush=True)
    sys.exit(1)


def quote(text: str) -> str:
    """A SQL string literal, for a path ATTACH cannot bind."""
    if "\x00" in text:
        refuse("lake.path", "a path holds NUL")
    return "'" + text.replace("'", "''") + "'"


def name(text: str) -> str:
    return '"' + text.replace('"', '""') + '"'


def connect(extension: str, settings: dict[str, Any]) -> Any:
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
    return connection


def attach(connection: Any, catalog: Path, alias: str, *options: str) -> None:
    listed = f" ({', '.join(options)})" if options else ""
    path = quote(f"ducklake:{catalog}")
    connection.execute(f"attach {path} as {name(alias)}{listed}")


def make(connection: Any, catalog: Path, data: Path, alias: str) -> None:
    """An empty lake. JSON documents take about a third of the room under zstd."""
    data.mkdir(mode=0o750)
    attach(connection, catalog, alias, f"data_path {quote(f'{data}/')}")
    connection.execute(
        f"call {name(alias)}.set_option(?, ?)", ["parquet_compression", COMPRESSION]
    )


def new_data(folder: Path) -> Path:
    return folder / f"data-{datetime.now(UTC):%Y%m%dT%H%M%S%f}Z"


def create(folder: Path, extension: str) -> None:
    """The lake of the first load into it. The catalog takes its name last, so a
    load that dies here leaves none."""
    folder.mkdir(mode=0o750, parents=True, exist_ok=True)
    clear(folder, keep=None)
    connection = connect(extension, {})
    try:
        make(connection, folder / NEW_CATALOG, new_data(folder), ALIAS)
    finally:
        connection.close()
    take_the_name(folder)


def data_folder(connection: Any, folder: Path, alias: str = ALIAS) -> Path:
    """The folder the attached catalog writes to, which must be one of its own."""
    row = connection.execute(
        f"select value from __ducklake_metadata_{alias}.ducklake_metadata "
        "where key = 'data_path'"
    ).fetchone()
    for child in folder.iterdir():
        if row == (f"{child}/",) and DATA.fullmatch(child.name):
            return child
    refuse(OPTION_REFUSED, f"the raw lake's data path is {row}, not in {folder}")


def current_data(folder: Path, extension: str) -> Path:
    connection = connect(extension, {})
    try:
        attach(connection, folder / CATALOG, ALIAS, "read_only")
        return data_folder(connection, folder)
    finally:
        connection.close()


def plain_file(path: Path) -> None:
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        refuse("build_file_unsafe", f"{path.name} is not a plain file")


def clear(folder: Path, keep: Path | None) -> None:
    """Removes what a copy that died left, and the data of older lakes."""
    for leftover in (NEW_CATALOG, f"{NEW_CATALOG}.wal"):
        (folder / leftover).unlink(missing_ok=True)
    shutil.rmtree(folder / "spill", ignore_errors=True)
    for child in folder.iterdir():
        if child != keep and DATA.fullmatch(child.name):
            shutil.rmtree(child)


def refuse_what_a_copy_would_lose(catalog: Path) -> None:
    """Stops on anything in the catalog that `described` does not compare, such as a
    comment, a view or what a later DuckLake adds. The catalog is read as the plain
    file it is, because an attached lake does not list its own tables."""
    connection = duckdb.connect(str(catalog), read_only=True)
    try:
        for (table,) in connection.execute(
            "select table_name from duckdb_tables()"
        ).fetchall():
            kind = table.removeprefix("ducklake_")
            # The rows of small writes, which every read of the lake includes.
            if kind in OWN_TO_EACH | COVERED or kind.startswith("inlined_"):
                continue
            ended = connection.execute(
                "select count(*) from duckdb_columns() "
                "where table_name = ? and column_name = 'end_snapshot'",
                [table],
            ).fetchone() == (1,)
            where = " where end_snapshot is null" if ended else ""
            held = f"select exists(from {name(table)}{where})"
            if connection.execute(held).fetchone() != (False,):
                refuse(COPY_DIFFERS, f"a copy would lose the lake's {kind}")
    finally:
        connection.close()


def described(connection: Any, alias: str) -> dict[str, list[tuple[Any, ...]]]:
    """All a catalog says of its tables beside their files."""
    meta = f"__ducklake_metadata_{alias}"
    return {
        kind: sorted(connection.execute(sql.format(meta=meta)).fetchall(), key=repr)
        for kind, sql in DESCRIBED.items()
    }


def tables(connection: Any, alias: str) -> list[str]:
    """The quoted `schema.table` of each table."""
    return [
        f"{name(schema)}.{name(table)}"
        for schema, table in connection.execute(
            "select schema_name, table_name from duckdb_tables() "
            "where database_name = ? order by 1, 2",
            [alias],
        ).fetchall()
    ]


def measured(connection: Any, alias: str, table: str) -> tuple[Any, ...]:
    """A table's rows and a checksum over every column of them, in any order."""
    found: tuple[Any, ...] = connection.execute(
        f"select count(*), sum(hash(t)) from {name(alias)}.{table} as t"
    ).fetchone()
    return found


def live_bytes(connection: Any) -> int:
    row = connection.execute(
        f"select coalesce(sum(file_size_bytes), 0)::bigint "
        f"from __ducklake_metadata_{ALIAS}.ducklake_data_file "
        "where end_snapshot is null"
    ).fetchone()
    return int(row[0])


def refuse_without_room(folder: Path, needed: int, floor: int) -> None:
    """A copy stands beside the lake it was made from."""
    stats = os.statvfs(folder)
    free = stats.f_bavail * stats.f_frsize
    if free < needed + floor:
        refuse(
            "build.disk_floor",
            f"a copy of the raw lake needs {needed} bytes above the floor of "
            f"{floor}; {free} are free. Free disk on the host or give the volume "
            "more.",
        )


def fill(connection: Any, partitions: list[tuple[Any, ...]]) -> None:
    """The tables, and then their rows. A plain copy drops the partitions, so
    those are set while each table is empty."""
    connection.execute(f"copy from database {ALIAS} to {FRESH} (schema)")
    keys: dict[str, list[str]] = {}
    for schema, table, _, column, transform in sorted(partitions, key=lambda p: p[:3]):
        key = name(column)
        if bucket := re.fullmatch(r"bucket\(([0-9]+)\)", transform):
            key = f"bucket({bucket[1]}, {key})"
        elif transform != "identity":
            key = f"{transform}({key})"
        keys.setdefault(f"{name(schema)}.{name(table)}", []).append(key)
    for table, by in keys.items():
        connection.execute(
            f"alter table {FRESH}.{table} set partitioned by ({', '.join(by)})"
        )
    for table in tables(connection, ALIAS):
        connection.execute(f"insert into {FRESH}.{table} select * from {ALIAS}.{table}")


def keep_on_disk(folder: Path, data: Path) -> None:
    """Writes the copy through to the disk: the rename must not be older than
    what it points at when the machine stops."""
    for path in (folder / NEW_CATALOG, *data.rglob("*"), data, folder):
        handle = os.open(path, os.O_RDONLY)
        try:
            os.fsync(handle)
        finally:
            os.close(handle)


def take_the_name(folder: Path) -> None:
    """The new catalog becomes the lake, in one step."""
    for wal in (f"{NEW_CATALOG}.wal", f"{CATALOG}.wal"):
        if (folder / wal).exists():
            refuse(COPY_DIFFERS, f"{wal} is still there")
    os.replace(folder / NEW_CATALOG, folder / CATALOG)


def copy(arguments: list[str]) -> None:
    given, extension, memory, threads, floor = arguments
    folder = Path(given)
    os.umask(0o027)
    for suffix in ("", ".wal"):
        plain_file(folder / f"{CATALOG}{suffix}")
    settings = {
        "memory_limit": memory,
        "threads": int(threads),
        "temp_directory": str(folder / "spill"),
        # A copy keeps no order, and holding one costs the memory of a table.
        "preserve_insertion_order": False,
    }
    started = time.monotonic()
    # Opened for writing once: that takes a write-ahead log a load left into the
    # catalog, and refuses when anyone else has it open.
    connection = connect(extension, settings)
    attach(connection, folder / CATALOG, ALIAS)
    old = data_folder(connection, folder)
    connection.close()
    clear(folder, keep=old)
    refuse_what_a_copy_would_lose(folder / CATALOG)

    connection = connect(extension, settings)
    attach(connection, folder / CATALOG, ALIAS, "read_only")
    before = described(connection, ALIAS)
    needed = live_bytes(connection)
    refuse_without_room(folder, needed, int(floor))
    data = new_data(folder)
    make(connection, folder / NEW_CATALOG, data, FRESH)
    connection.execute(
        f"set allowed_directories = [{quote(f'{folder}/')}, {quote(f'{extension}/')}]"
    )
    connection.execute("set enable_external_access = false")
    connection.execute("set lock_configuration = true")
    fill(connection, before["partition_column"])
    # Closed and opened again, so what is compared is what the file holds.
    connection.execute(f"detach {FRESH}")
    attach(connection, folder / NEW_CATALOG, FRESH, "read_only")
    if data_folder(connection, folder, FRESH) != data:
        refuse(OPTION_REFUSED, "the copy writes to another folder")
    after = described(connection, FRESH)
    for kind, expected in before.items():
        if after[kind] != expected:
            refuse(COPY_DIFFERS, f"the copy's {kind} differs from the raw lake's")
    rows = 0
    for table in tables(connection, ALIAS):
        expected_rows = measured(connection, ALIAS, table)
        if measured(connection, FRESH, table) != expected_rows:
            refuse(COPY_DIFFERS, f"{table} differs from the raw lake's")
        rows += expected_rows[0]
    connection.execute(f"detach {FRESH}")
    os.chmod(folder / NEW_CATALOG, stat.S_IMODE(os.lstat(folder / CATALOG).st_mode))
    keep_on_disk(folder, data)
    take_the_name(folder)
    connection.close()
    shutil.rmtree(folder / "spill", ignore_errors=True)
    print(
        f"raw lake copied: {len(before['table'])} tables, {rows} rows, "
        f"{needed} bytes, {time.monotonic() - started:.0f} seconds",
        flush=True,
    )


def main(arguments: list[str]) -> None:
    if len(arguments) != 5:
        refuse("lake.usage", "a folder, then four arguments")
    copy(arguments)


if __name__ == "__main__":
    main(sys.argv[1:])
