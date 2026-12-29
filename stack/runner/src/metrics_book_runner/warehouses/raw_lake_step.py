"""The raw lake's weekly copy, run as the step identity under `python -I`.

A pipeline with `store: lake` loads into a DuckLake beside the build file
(docs/specs/2026-12-18-raw-lake.md). DuckLake keeps what a load deleted or
replaced: in old files, and as the smallest and largest value of a column in its
catalog. So this step copies the rows that are still there into a new, empty
lake, compares the two, and puts the new catalog in the old one's place.

A catalog names its own data folder, so the switch is one rename of one file. A
run that dies before it leaves the old lake as it was. What it had written, and the
data folder of the lake before a copy, go with `settle`, which every load and build
starts with. Until then the old folder is there for a reader that has it open.

The old catalog is attached read only from the first row to the rename: DuckDB's
lock on the file then keeps every writer out. The loads hold the same build lock
as this step, so none is waiting.

Only stdlib and duckdb are imported, so nothing the project ships can change
what runs here.

argv: `<folder> <extension dir> <memory> <threads> <bytes to leave free>`.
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

# How every connection opens (metrics_book/duckdb_open.py, OPTIONS; this file
# imports nothing of the project, and a test holds the two equal).
OPTIONS: dict[str, str | bool] = {
    "disabled_optimizers": "statistics_propagation",
    "allow_extension_repositories": "forbidden",
    "allow_persistent_secrets": False,
}
# The SQL below writes these names as literal text, and quotes every other one.
# raw_lake_step_sql_security_test.py guards both.
ALIAS = "raw_lake"
FRESH = "fresh"
CATALOG = "raw_lake.ducklake"
NEW_CATALOG = f"{CATALOG}.new"
SPILL = "spill"
# The data folder is named after the moment it was made.
DATA = re.compile(r"data-[0-9]{8}T[0-9]{12}Z")
COMPRESSION = "zstd"
# DuckLake's partition transforms that take a column and nothing else.
TRANSFORMS = frozenset({"year", "month", "day", "hour"})
BUCKET = re.compile(r"bucket\(([0-9]+)\)", re.ASCII)
OPTION_REFUSED = "lake.option_refused"
COPY_DIFFERS = "lake.copy_differs"
CATALOG_MISSING = "lake.catalog_missing"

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
# Rows without a version of their own, which hold only while their parent's does:
# a dropped macro or a reset sort order leaves them behind.
LIVE_THROUGH = {
    "macro_impl": ("macro", "macro_id"),
    "macro_parameters": ("macro", "macro_id"),
    "sort_expression": ("sort_info", "sort_id"),
}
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


class Refused(Exception):  # noqa: N818 - a refusal, not a fault
    """What the step stops on. `main` prints it; the runner, which also calls the
    functions here, turns it into a refusal of its own."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code, self.message = code, message


def refuse(code: str, message: str) -> NoReturn:
    raise Refused(code, message)


def quote(text: str) -> str:
    """A SQL string literal, for a path ATTACH cannot bind."""
    if "\x00" in text:
        refuse("lake.path", "a path holds NUL")
    return "'" + text.replace("'", "''") + "'"


def name(text: str) -> str:
    """A quoted SQL name. A source may name a table or a column anything."""
    if "\x00" in text:
        refuse("lake.identifier", "a name holds NUL")
    return '"' + text.replace('"', '""') + '"'


def metadata(alias: str, table: str) -> str:
    """A table of an attached lake's own catalog."""
    return f"{name(f'__ducklake_metadata_{alias}')}.{name(f'ducklake_{table}')}"


# DuckDB binds no name, no path of ATTACH and no setting's list, so each statement
# that holds one is written here, with its names and paths quoted.


def attach_statement(catalog: Path, alias: str, *options: str) -> str:
    listed = f" ({', '.join(options)})" if options else ""
    return f"attach {quote(f'ducklake:{catalog}')} as {name(alias)}{listed}"


def option_statement(alias: str) -> str:
    return f"call {name(alias)}.set_option(?, ?)"


def data_path_statement(alias: str) -> str:
    return f"select value from {metadata(alias, 'metadata')} where key = 'data_path'"


def live_bytes_statement(alias: str) -> str:
    return (
        "select coalesce(sum(file_size_bytes), 0)::bigint "
        f"from {metadata(alias, 'data_file')} where end_snapshot is null"
    )


def described_statement(kind: str, alias: str) -> str:
    return DESCRIBED[kind].format(meta=name(f"__ducklake_metadata_{alias}"))


def held_statement(
    table: str, *, ended: bool, parent: tuple[str, str] | None = None
) -> str:
    if parent:
        owner, key = name(parent[0]), name(parent[1])
        return (
            f"select exists(from {name(table)} c where exists(from {owner} p "
            f"where p.{key} = c.{key} and p.end_snapshot is null))"
        )
    where = " where end_snapshot is null" if ended else ""
    return f"select exists(from {name(table)}{where})"


def measure_statement(alias: str, schema: str, table: str) -> str:
    """Rows and a checksum of every column."""
    where = f"{name(alias)}.{name(schema)}.{name(table)}"
    return f"select count(*), sum(hash(*COLUMNS(*))) from {where}"


def insert_statement(schema: str, table: str) -> str:
    where = f"{name(schema)}.{name(table)}"
    return f"insert into {FRESH}.{where} select * from {ALIAS}.{where}"


def partition_key(column: str, transform: str) -> str:
    """The transform is text from the catalog, so only DuckLake's own pass."""
    if transform == "identity":
        return name(column)
    if transform in TRANSFORMS:
        return f"{transform}({name(column)})"
    if bucket := BUCKET.fullmatch(transform):
        return f"bucket({int(bucket[1])}, {name(column)})"
    refuse(COPY_DIFFERS, f"{transform[:80]!r} is not a partition transform")


def partition_statement(schema: str, table: str, keys: list[str]) -> str:
    """keys come from `partition_key`."""
    where = f"{name(schema)}.{name(table)}"
    return f"alter table {FRESH}.{where} set partitioned by ({', '.join(keys)})"


def folders_statement(*folders: Path | str) -> str:
    listed = ", ".join(quote(f"{folder}/") for folder in folders)
    return f"set allowed_directories = [{listed}]"


def connect(extension: str, settings: dict[str, Any]) -> Any:
    connection = duckdb.connect(
        config={
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            "extension_directory": extension,
            **settings,
            **OPTIONS,
        }
    )
    connection.load_extension("ducklake")
    return connection


def read(folder: Path, extension: str) -> Any:
    """The lake, read only, for a process that may hold a credential. It opens no
    file outside the folder, and that comes before the attach: DuckLake reads the
    catalog's tables as it attaches, and a step wrote them."""
    connection = connect(extension, {})
    try:
        connection.execute(folders_statement(folder))
        connection.execute("set enable_external_access = false")
        attach(connection, folder / CATALOG, ALIAS, "read_only")
    except BaseException:
        connection.close()
        raise
    return connection


def attach(connection: Any, catalog: Path, alias: str, *options: str) -> None:
    connection.execute(attach_statement(catalog, alias, *options))


def make(connection: Any, catalog: Path, data: Path, alias: str) -> None:
    """An empty lake. JSON documents take about a third of the room under zstd."""
    data.mkdir(mode=0o750)
    attach(connection, catalog, alias, f"data_path {quote(f'{data}/')}")
    connection.execute(option_statement(alias), ["parquet_compression", COMPRESSION])


def new_data(folder: Path) -> Path:
    return folder / f"data-{datetime.now(UTC):%Y%m%dT%H%M%S%f}Z"


def holds_data(folder: Path) -> bool:
    """Whether a data folder holds a file. One that cannot be listed is an error,
    never an empty one."""

    def unlistable(error: OSError) -> None:
        raise error

    try:
        children = list(folder.iterdir())
    except (FileNotFoundError, NotADirectoryError):
        return False
    return any(
        files
        for child in children
        if DATA.fullmatch(child.name)
        for _, _, files in os.walk(child, onerror=unlistable)
    )


def create(folder: Path, extension: str) -> None:
    """The lake of the first load into it. The catalog takes its name last, so a
    load that dies here leaves none, and no row: rows come after the catalog. So
    data without a catalog is a lake that lost it, and is never cleared away."""
    folder.mkdir(mode=0o750, parents=True, exist_ok=True)
    if holds_data(folder):
        refuse(CATALOG_MISSING, f"{folder} holds data files and no {CATALOG}")
    clear(folder, keep=None)
    connection = connect(extension, {})
    try:
        make(connection, folder / NEW_CATALOG, new_data(folder), ALIAS)
    finally:
        connection.close()
    # The load's umask lets its group write, and the worker is in that group.
    os.chmod(folder / NEW_CATALOG, 0o640)
    take_the_name(folder)


def data_folder(connection: Any, folder: Path, alias: str = ALIAS) -> Path:
    """The folder the attached catalog writes to, which must be one of its own."""
    row = connection.execute(data_path_statement(alias)).fetchone()
    for child in folder.iterdir():
        if row == (f"{child}/",) and DATA.fullmatch(child.name):
            return child
    # The value is left out: another pipeline's load could have written it.
    refuse(OPTION_REFUSED, f"the raw lake's catalog writes its data outside {folder}")


def current_data(folder: Path, extension: str) -> Path:
    connection = read(folder, extension)
    try:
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
    shutil.rmtree(folder / SPILL, ignore_errors=True)
    for child in folder.iterdir():
        if child != keep and DATA.fullmatch(child.name):
            shutil.rmtree(child)


def settle(folder: Path, extension: str, settings: dict[str, Any]) -> None:
    """Leaves the lake and nothing beside it: no part of a copy that was stopped, and
    not the lake before the last copy. The caller holds the build lock, and a reader
    that started before a copy ended has long met its deadline.

    The room comes back before anything is written, for the disk may be full. The
    catalog is then opened for writing, which takes a write-ahead log a load left into
    it, and refuses when anyone else has it open."""
    clear(folder, keep=current_data(folder, extension))
    connection = connect(extension, settings)
    try:
        attach(connection, folder / CATALOG, ALIAS)
    finally:
        connection.close()


def refuse_what_a_copy_would_lose(catalog: Path, extension: str) -> None:
    """Stops on anything in the catalog that `described` does not compare, such as a
    comment, a view or what a later DuckLake adds. The catalog is read as the plain
    file it is, because an attached lake does not list its own tables. A step wrote
    it, so it loads no extension that is not pinned."""
    connection = duckdb.connect(
        str(catalog),
        read_only=True,
        config={
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            "enable_external_access": False,
            "extension_directory": extension,
            **OPTIONS,
        },
    )
    try:
        for (table,) in connection.execute(
            "select table_name from system.main.duckdb_tables()"
        ).fetchall():
            kind = table.removeprefix("ducklake_")
            # The rows of small writes, which every read of the lake includes.
            if kind in OWN_TO_EACH | COVERED or kind.startswith("inlined_"):
                continue
            ended = connection.execute(
                "select system.main.count_star() from system.main.duckdb_columns() "
                "where table_name = ? and column_name = 'end_snapshot'",
                [table],
            ).fetchone() == (1,)
            parent = LIVE_THROUGH.get(kind)
            held = connection.execute(
                held_statement(
                    table,
                    ended=ended,
                    parent=(f"ducklake_{parent[0]}", parent[1]) if parent else None,
                )
            ).fetchone()
            if held != (False,):
                refuse(COPY_DIFFERS, f"a copy would lose the lake's {kind}")
    finally:
        connection.close()


def described(connection: Any, alias: str) -> dict[str, list[tuple[Any, ...]]]:
    """All a catalog says of its tables beside their files."""
    return {
        kind: sorted(
            connection.execute(described_statement(kind, alias)).fetchall(), key=repr
        )
        for kind in DESCRIBED
    }


def tables(connection: Any, alias: str) -> list[tuple[str, str]]:
    """The schema and name of each table."""
    found: list[tuple[str, str]] = connection.execute(
        "select schema_name, table_name from system.main.duckdb_tables() "
        "where database_name = ? order by 1, 2",
        [alias],
    ).fetchall()
    return found


def measured(connection: Any, alias: str, schema: str, table: str) -> tuple[Any, ...]:
    """A table's rows and a checksum over every column of them, in any order."""
    found: tuple[Any, ...] = connection.execute(
        measure_statement(alias, schema, table)
    ).fetchone()
    return found


def live_bytes(connection: Any) -> int:
    return int(connection.execute(live_bytes_statement(ALIAS)).fetchone()[0])


def catalog_bytes(folder: Path) -> int:
    """What the catalog takes. The copy writes a new one beside it, and DuckLake keeps
    a table's few rows there, not in a data file."""
    return sum(
        path.stat().st_size
        for path in (folder / CATALOG, folder / f"{CATALOG}.wal")
        if path.exists()
    )


def refuse_without_room(folder: Path, needed: int, kept: int) -> None:
    """A copy stands beside the lake it was made from, and leaves `kept` free: the
    floor, and what the build after it may write."""
    stats = os.statvfs(folder)
    free = stats.f_bavail * stats.f_frsize
    if free < needed + kept:
        refuse(
            "build.disk_floor",
            f"a copy of the raw lake needs {needed} more bytes and must leave "
            f"{kept} for the floor and the build after it; {free} are free. Free "
            "disk on the host or give the volume more.",
        )


def fill(connection: Any, partitions: list[tuple[Any, ...]]) -> None:
    """The tables, and then their rows. A plain copy drops the partitions, so
    those are set while each table is empty."""
    connection.execute("copy from database raw_lake to fresh (schema)")
    keys: dict[tuple[str, str], list[str]] = {}
    for schema, table, _, column, transform in sorted(partitions, key=lambda p: p[:3]):
        keys.setdefault((schema, table), []).append(partition_key(column, transform))
    for (schema, table), by in keys.items():
        connection.execute(partition_statement(schema, table, by))
    for schema, table in tables(connection, ALIAS):
        connection.execute(insert_statement(schema, table))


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
    # And the rename itself, or a stop can bring the old catalog back.
    handle = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def copy(arguments: list[str]) -> None:
    given, extension, memory, threads, left_free = arguments
    kept = int(left_free)
    folder = Path(given)
    os.umask(0o027)
    for suffix in ("", ".wal"):
        plain_file(folder / f"{CATALOG}{suffix}")
    settings = {
        "memory_limit": memory,
        "threads": int(threads),
        "temp_directory": str(folder / SPILL),
        # A copy keeps no order, and holding one costs the memory of a table.
        "preserve_insertion_order": False,
    }
    started = time.monotonic()
    settle(folder, extension, settings)
    refuse_what_a_copy_would_lose(folder / CATALOG, extension)

    connection = connect(extension, settings)
    attach(connection, folder / CATALOG, ALIAS, "read_only")
    before = described(connection, ALIAS)
    needed = live_bytes(connection) + catalog_bytes(folder)
    refuse_without_room(folder, needed, kept)
    data = new_data(folder)
    make(connection, folder / NEW_CATALOG, data, FRESH)
    connection.execute(folders_statement(folder, extension))
    connection.execute("set enable_external_access = false")
    connection.execute("set lock_configuration = true")
    fill(connection, before["partition_column"])
    # Closed and opened again, so what is compared is what the file holds.
    connection.execute("detach fresh")
    attach(connection, folder / NEW_CATALOG, FRESH, "read_only")
    if data_folder(connection, folder, FRESH) != data:
        refuse(OPTION_REFUSED, "the copy writes to another folder")
    after = described(connection, FRESH)
    for kind, expected in before.items():
        if after[kind] != expected:
            refuse(COPY_DIFFERS, f"the copy's {kind} differs from the raw lake's")
    rows = 0
    for schema, table in tables(connection, ALIAS):
        expected_rows = measured(connection, ALIAS, schema, table)
        if measured(connection, FRESH, schema, table) != expected_rows:
            shown = f"{name(schema)}.{name(table)}"
            refuse(COPY_DIFFERS, f"{shown} differs from the raw lake's")
        rows += expected_rows[0]
    connection.execute("detach fresh")
    os.chmod(folder / NEW_CATALOG, stat.S_IMODE(os.lstat(folder / CATALOG).st_mode))
    keep_on_disk(folder, data)
    shutil.rmtree(folder / SPILL, ignore_errors=True)
    # A copy may take more than the lake it was made from. Both stand here now.
    refuse_without_room(folder, 0, kept)
    take_the_name(folder)
    connection.close()
    print(
        f"raw lake copied: {len(before['table'])} tables, {rows} rows, "
        f"{needed} bytes, {time.monotonic() - started:.0f} seconds",
        flush=True,
    )


def main(arguments: list[str]) -> None:
    try:
        if len(arguments) != 5:
            refuse("lake.usage", "a folder, then four arguments")
        copy(arguments)
    except Refused as refused:
        print(refused, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
