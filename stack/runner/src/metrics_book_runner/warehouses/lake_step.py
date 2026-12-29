"""The lake's build steps, run as the step identity under `python -I`.

`prepare` starts a build from the served generation's catalog (D3, D15) and
retires the snapshots no kept generation serves (D6). `maintain` compacts the
lake after dbt and refuses any lake option the core did not set (D4, D17).
`count` says how a restored lake holds the marts a cloud build may copy in part,
and changes nothing (D5 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).
docs/specs/2026-12-09-ducklake-marts.md is the design; the supervisor's side of
the channel is warehouses/lake_steps.py.

Only stdlib and duckdb are imported, so nothing the project ships can change
what runs here. The step has the build volume and nothing else: every byte of
the served generation reaches it over one socket the supervisor serves, and it
names a file only by (mart, index), never by a path (D15).

argv: `prepare|restore <folder> <fd> <extension dir> <memory> <threads> <kept JSON>`
or `maintain|count <folder> <fd> <extension dir> <memory> <threads> <floor>`.

Channel, step to supervisor, one JSON line each (at most 1 MiB):
  {"op": "catalog"}
  {"op": "files", "wanted": [[mart, index], ...]}
  {"op": "space", "needed": bytes}
  {"op": "wanted"}
  {"op": "counted", "mart", "columns", "partition", "sort", "rows"}
Supervisor to step: frames, an 8-byte big-endian length and that many bytes. A
length of 2**64-1 is a refusal. `catalog` is answered by one frame, empty when
nothing is served. `files` is answered, for each file asked for, by a frame of
JSON {"mart", "index", "path", "size"} and a frame of the file's bytes.
`space` is answered by one empty frame, or a refusal. `wanted` is answered by a
frame of JSON [[mart, partition column, grain], ...], and `counted` by an empty one.
"""

import json
import os
import re
import shutil
import socket
import stat
import struct
import sys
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
# The SQL below writes these two names as literal text: a name in SQL text is
# either a literal or quoted by identifier(). lake_step_sql_security_test.py
# keeps the constants equal to that text.
ALIAS = "lake"
SCHEMA = "marts"
CATALOG = "lake.ducklake"
RESTORE = "lake.ducklake.restore"
WAL = "lake.ducklake.wal"
DATA = "data"
CHUNK = 1024 * 1024
REFUSED = 2**64 - 1
BATCH = 1000
FILE_PATH = re.compile(
    r"[a-z0-9_]+(/[a-z0-9_]+(=[^/\x00]+)?)*/ducklake-[0-9a-f-]{36}\.parquet"
)
# What the core sets when it makes the lake (D16), then what the check holds the
# lake to (D17): DuckLake's names, the value `lake.options()` reports.
FIXED = {
    "parquet_compression": "zstd",
    "data_inlining_row_limit": "0",
    "rewrite_delete_threshold": "0.000000",
    "write_deletion_vectors": "false",
    "per_thread_output": "false",
    "hive_file_pattern": "true",
    "auto_compact": "true",
    "parquet_version": "V1",
    "sort_on_insert": "true",
    "encrypted": "false",
    "require_commit_message": "false",
}
SET_AT_CREATION = (
    ("parquet_compression", "zstd"),
    ("data_inlining_row_limit", 0),
    ("rewrite_delete_threshold", 0),
    ("write_deletion_vectors", False),
    ("per_thread_output", False),
)
# Reported by DuckLake and decided elsewhere: publish checks the path and version.
IGNORED = frozenset({"created_by", "data_path", "version"})
# A small file is one a merge may combine; a large one is already sealed.
SMALL_FILE_BYTES = 128 * 1024**2
# A rewrite holds the old and the new file until the next prepare cleans up.
OPTION_REFUSED = "lake.option_refused"
PARSE_PREFIX = ".parse-"
IDENTIFIER = re.compile(r"[a-z_][a-z0-9_]*", re.ASCII)
# BigQuery's id of a partition, by its grain, and more ids than one table can have.
# changed_partitions.py names the same, and a test keeps the two equal.
PARTITION_IDS = {"hour": "%Y%m%d%H", "day": "%Y%m%d", "month": "%Y%m", "year": "%Y"}
DATE_TYPES = ("DATE", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE")
MAX_PARTITIONS = 20_000


def refuse(code: str, message: str) -> NoReturn:
    print(f"{code}: {message}", flush=True)
    sys.exit(1)


class Channel:
    def __init__(self, descriptor: int) -> None:
        self.socket = socket.socket(fileno=descriptor)

    def send(self, request: dict[str, Any]) -> None:
        line = json.dumps(request, allow_nan=False).encode() + b"\n"
        if len(line) > CHUNK:
            refuse("lake.channel", "a request is over 1 MiB")
        self.socket.sendall(line)

    def exactly(self, count: int) -> bytes:
        parts = []
        while count:
            data = self.socket.recv(min(count, CHUNK))
            if not data:
                refuse("lake.channel", "the supervisor closed the channel")
            parts.append(data)
            count -= len(data)
        return b"".join(parts)

    def length(self) -> int:
        (size,) = struct.unpack(">Q", self.exactly(8))
        if size == REFUSED:
            refuse("lake.channel", "the supervisor refused the request")
        return int(size)

    def frame(self, limit: int) -> bytes:
        size = self.length()
        if size > limit:
            refuse("lake.channel", "a frame is over its limit")
        return self.exactly(size)

    def write_frame(self, descriptor: int, size: int) -> None:
        while size:
            data = self.socket.recv(min(size, CHUNK))
            if not data:
                refuse("lake.channel", "the supervisor closed the channel")
            view = memoryview(data)
            while view:
                view = view[os.write(descriptor, view) :]
            size -= len(data)


def quote(text: str) -> str:
    """A SQL string literal, for a path ATTACH cannot bind."""
    if "\x00" in text:
        refuse("lake.path", "a path holds NUL")
    return "'" + text.replace("'", "''") + "'"


def identifier(name: str) -> str:
    """A quoted SQL name, for a table DROP cannot bind. Only a plain lowercase
    name passes; its quotes are doubled all the same."""
    if not IDENTIFIER.fullmatch(name):
        refuse("lake.identifier", f"{name[:80]!r} is not a plain table name")
    return '"' + name.replace('"', '""') + '"'


def attach_statement(folder: Path) -> str:
    """ATTACH binds no parameter, so the catalog and data paths are quoted."""
    catalog = quote("ducklake:" + str(folder / CATALOG))
    data = quote(str(folder / DATA) + "/")
    return f"attach {catalog} as lake (data_path {data})"


def drop_statement(name: str) -> str:
    """DROP binds no parameter, so the table's name is quoted."""
    return f"drop table lake.marts.{identifier(name)}"


def attach(
    folder: Path, extension: str, memory: str, threads: int, *, utc: bool = False
) -> Any:
    config: dict[str, Any] = {
        "memory_limit": memory,
        "threads": threads,
        "autoinstall_known_extensions": False,
        "autoload_known_extensions": False,
        "allow_community_extensions": False,
        "temp_directory": str(folder / "spill"),
        "extension_directory": extension,
    }
    connection = duckdb.connect(config={**config, **OPTIONS})
    connection.load_extension("ducklake")
    if utc:
        connection.execute("set TimeZone = 'UTC'")
    connection.execute(attach_statement(folder))
    # The extension is loaded and the lake attached: nothing this step runs may
    # change a setting, such as the folders DuckDB may read, from here on.
    connection.execute("set lock_configuration = true")
    return connection


def plain_file(path: Path) -> bool:
    """True for a regular file, False for nothing there; anything else is refused."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        refuse("lake.prepare_refused", f"{path.name} is not a plain file")
    return True


def live_files(connection: Any) -> dict[str, list[tuple[str, int]]]:
    """Each mart's live files at the latest snapshot, as the supervisor lists them:
    sorted by the path beneath the data folder, which a file's index counts in."""
    rows = connection.execute(
        "select t.table_name, s.path || t.path || f.path, f.file_size_bytes "
        "from __ducklake_metadata_lake.ducklake_data_file f "
        "join __ducklake_metadata_lake.ducklake_table t using (table_id) "
        "join __ducklake_metadata_lake.ducklake_schema s using (schema_id) "
        "where f.end_snapshot is null and t.end_snapshot is null "
        "and s.end_snapshot is null and s.schema_name = ? "
        "and f.path_is_relative and t.path_is_relative and s.path_is_relative "
        "order by t.table_name, 2",
        [SCHEMA],
    ).fetchall()
    marts: dict[str, list[tuple[str, int]]] = {}
    for name, path, size in rows:
        if not FILE_PATH.fullmatch(path):
            refuse("lake.prepare_refused", f"the catalog names {path[:80]!r}")
        marts.setdefault(name, []).append((path, int(size)))
    return marts


def remove_unserved(connection: Any, channel: Channel) -> None:
    """Removes the lake's tables that the served generation does not serve. A table
    that left the manifest is nothing publish reads, and the restore could not
    fetch its files: they are in no generation. dbt builds it again if it returns."""
    channel.send({"op": "marts"})
    served = set(json.loads(channel.frame(CHUNK)))
    tables = connection.execute(
        "select table_name from information_schema.tables "
        "where table_catalog = 'lake' and table_schema = ?",
        [SCHEMA],
    ).fetchall()
    for (name,) in tables:
        if name not in served:
            if not IDENTIFIER.fullmatch(name):
                refuse("lake.prepare_refused", f"the lake has a table named {name!r}")
            connection.execute(drop_statement(name))


def missing_files(
    folder: Path, marts: dict[str, list[tuple[str, int]]], *, anew: bool
) -> list[list[Any]]:
    """The files to copy back: with anew all of them, else those that are not there
    with the recorded size."""
    wanted: list[list[Any]] = []
    for name, files in marts.items():
        for index, (path, size) in enumerate(files):
            try:
                info = os.lstat(folder / DATA / path)
            except FileNotFoundError:
                wanted.append([name, index])
                continue
            if not stat.S_ISREG(info.st_mode):
                refuse("lake.prepare_refused", f"{path} is not a plain file")
            if anew or info.st_size != size:
                os.unlink(folder / DATA / path)
                wanted.append([name, index])
    return wanted


def restore_file(
    folder: Path,
    channel: Channel,
    marts: dict[str, list[tuple[str, int]]],
    wanted: list[list[Any]],
) -> None:
    """Copies the files the lake lost back from the served generation."""
    for start in range(0, len(wanted), BATCH):
        batch = wanted[start : start + BATCH]
        channel.send({"op": "files", "wanted": batch})
        for name, index in batch:
            meta = json.loads(channel.frame(CHUNK))
            path, size = marts[name][index]
            if meta != {"mart": name, "index": index, "path": path, "size": size}:
                refuse("lake.prepare_refused", f"{name} file {index} does not match")
            target = folder / DATA / path
            os.makedirs(target.parent, mode=0o750, exist_ok=True)
            descriptor = os.open(
                target,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o640,
            )
            try:
                length = channel.length()
                if length != size:
                    refuse(
                        "lake.prepare_refused", f"{name} file {index} is {length} bytes"
                    )
                channel.write_frame(descriptor, length)
                os.fsync(descriptor)
            finally:
                os.close(descriptor)


def prepare(arguments: list[str], *, anew: bool = False) -> None:
    folder, descriptor, extension, memory, threads, kept_text = arguments
    folder_path = Path(folder)
    kept = {int(item) for item in json.loads(kept_text)}
    channel = Channel(int(descriptor))
    os.umask(0o027)
    os.makedirs(folder_path, mode=0o750, exist_ok=True)
    os.makedirs(folder_path / DATA, mode=0o750, exist_ok=True)
    # A planted write-ahead log must not replay onto the restored catalog.
    for name in (WAL, RESTORE):
        if plain_file(folder_path / name):
            os.unlink(folder_path / name)
    # A parser that was killed leaves its working folder, which can hold a whole
    # catalog. The worker's cleaner went first (serve_tables.clear_leftovers), since
    # a disk under its floor stops this step before this line.
    for entry in folder_path.glob(PARSE_PREFIX + "*"):
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry, ignore_errors=True)
        else:
            entry.unlink(missing_ok=True)
    plain_file(folder_path / CATALOG)
    channel.send({"op": "catalog"})
    size = channel.length()
    if size == 0:
        # Nothing is served: start from an empty catalog.
        if os.path.lexists(folder_path / CATALOG):
            os.unlink(folder_path / CATALOG)
    else:
        descriptor_out = os.open(
            folder_path / RESTORE,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o640,
        )
        try:
            channel.write_frame(descriptor_out, size)
            os.fsync(descriptor_out)
        finally:
            os.close(descriptor_out)
        os.replace(folder_path / RESTORE, folder_path / CATALOG)
    connection = attach(folder_path, extension, memory, int(threads))
    try:
        if size == 0:
            for option, value in SET_AT_CREATION:
                connection.execute("call lake.set_option(?, ?)", [option, value])
            connection.execute("create schema if not exists lake.marts")
        if size != 0:
            remove_unserved(connection, channel)
        marts = live_files(connection)
        if wanted := missing_files(folder_path, marts, anew=anew):
            restore_file(folder_path, channel, marts, wanted)
        # Only the snapshots no kept generation serves go (D6); never `older_than`.
        snapshots = {
            row[0]
            for row in connection.execute(
                "select snapshot_id from lake.snapshots()"
            ).fetchall()
        }
        newest = max(snapshots)
        expired = sorted(snapshots - kept - {0, newest})
        if expired:
            connection.execute(
                "call ducklake_expire_snapshots('lake', versions => ?)",
                [expired],
            )
        connection.execute(
            "call ducklake_cleanup_old_files('lake', cleanup_all => true)"
        )
        connection.execute(
            "call ducklake_delete_orphaned_files('lake', cleanup_all => true)"
        )
        # No `checkpoint`: with auto_compact on it runs the full merge, which
        # rewrites every file under the target size each run. Closing the
        # connection checkpoints the catalog file.
    finally:
        connection.close()


def restore(arguments: list[str]) -> None:
    """prepare, with every file copied back from the served generation. dbt builds
    nothing in this lake, so nothing would write again a file that a project's code
    changed without changing its size."""
    prepare(arguments, anew=True)


def check_options(connection: Any) -> None:
    rows = connection.execute(
        "select option_name, value, scope, scope_entry "
        "from lake.options() order by 1, 3, 4"
    ).fetchall()
    for name, value, scope, entry in rows:
        if name in IGNORED:
            continue
        core = FIXED.get(name)
        if scope != "GLOBAL" or core is None or value != core:
            where = scope if entry is None else f"{scope} {entry}"
            refuse(
                OPTION_REFUSED,
                f"option {name} at {where} is {value!r}; the core's value is "
                f"{core!r}. Something that ran in this build changed a lake "
                "option the core owns.",
            )


def space_needed(connection: Any) -> int:
    """What a rewrite or a merge holds beside the files it replaces: the live files
    of every mart that has a delete or a small file, counted once."""
    row = connection.execute(
        "select coalesce(sum(f.file_size_bytes), 0) "
        "from __ducklake_metadata_lake.ducklake_data_file f "
        "where f.end_snapshot is null "
        "and (f.file_size_bytes < ? or exists (select 1 "
        "from __ducklake_metadata_lake.ducklake_delete_file d "
        "where d.data_file_id = f.data_file_id and d.end_snapshot is null))",
        [SMALL_FILE_BYTES],
    ).fetchone()
    return int(row[0])


def maintain(arguments: list[str]) -> None:
    folder, descriptor, extension, memory, threads, _ = arguments
    folder_path = Path(folder)
    channel = Channel(int(descriptor))
    os.umask(0o027)
    plain_file(folder_path / CATALOG)
    plain_file(folder_path / WAL)
    connection = attach(folder_path, extension, memory, int(threads))
    try:
        check_options(connection)
        needed = space_needed(connection)
        channel.send({"op": "space", "needed": needed})
        channel.frame(0)
        tables = [
            row[0]
            for row in connection.execute(
                "select table_name from duckdb_tables() "
                "where database_name = ? and schema_name = ?",
                [ALIAS, SCHEMA],
            ).fetchall()
        ]
        connection.execute("call ducklake_flush_inlined_data('lake')")
        for table in tables:
            connection.execute(
                "call ducklake_rewrite_data_files('lake', ?, schema => 'marts', "
                "delete_threshold => 0)",
                [table],
            )
            connection.execute(
                "call ducklake_merge_adjacent_files('lake', ?, schema => 'marts', "
                "max_file_size => ?)",
                [table, SMALL_FILE_BYTES],
            )
    finally:
        connection.close()


def count_statement(mart: str, column: str, grain: str) -> str:
    """How many rows the mart has for each partition BigQuery would put them in, in a
    session in UTC."""
    moment = f"cast({identifier(column)} as timestamp)"
    return (
        f"select case when {moment} is null then '__NULL__' "
        f"when {moment} < timestamp '1960-01-01' "
        f"or {moment} >= timestamp '2160-01-01' then '__UNPARTITIONED__' "
        f"else strftime({moment}, '{PARTITION_IDS[grain]}') end, count(*) "
        f"from lake.marts.{identifier(mart)} group by 1 limit {MAX_PARTITIONS + 1}"
    )


def layout(connection: Any, mart: str) -> dict[str, list[list[str]]]:
    """The mart's columns, the parts of them that split its files, and its sort keys."""

    def rows(sql: str) -> list[list[str]]:
        found = connection.execute(sql, {"mart": mart, "schema": SCHEMA}).fetchall()
        return [list(row) for row in found]

    # One live table of a schema has the name.
    table = (
        "(select t.table_id from __ducklake_metadata_lake.ducklake_table t "
        "join __ducklake_metadata_lake.ducklake_schema s using (schema_id) "
        "where t.end_snapshot is null and s.end_snapshot is null "
        "and s.schema_name = $schema and t.table_name = $mart)"
    )
    return {
        "columns": rows(
            "select column_name, data_type from duckdb_columns() "
            "where database_name = 'lake' and schema_name = $schema "
            "and table_name = $mart order by column_index"
        ),
        "partition": rows(
            "select c.column_name, k.transform "
            "from __ducklake_metadata_lake.ducklake_partition_column k "
            "join __ducklake_metadata_lake.ducklake_partition_info i "
            "on i.partition_id = k.partition_id and i.table_id = k.table_id "
            "join __ducklake_metadata_lake.ducklake_column c "
            "on c.column_id = k.column_id and c.table_id = k.table_id "
            "where i.end_snapshot is null and c.end_snapshot is null "
            f"and k.table_id = {table} order by k.partition_key_index"
        ),
        "sort": rows(
            "select e.expression, e.sort_direction, e.null_order "
            "from __ducklake_metadata_lake.ducklake_sort_expression e "
            "join __ducklake_metadata_lake.ducklake_sort_info i "
            "on i.sort_id = e.sort_id and i.table_id = e.table_id "
            "where i.end_snapshot is null "
            f"and e.table_id = {table} order by e.sort_key_index"
        ),
    }


def count(arguments: list[str]) -> None:
    folder, descriptor, extension, memory, threads, _ = arguments
    folder_path = Path(folder)
    channel = Channel(int(descriptor))
    os.umask(0o027)
    if not plain_file(folder_path / CATALOG):
        refuse("lake.count_refused", "the lake was not restored")
    plain_file(folder_path / WAL)
    connection = attach(folder_path, extension, memory, int(threads), utc=True)
    try:
        channel.send({"op": "wanted"})
        for mart, column, grain in json.loads(channel.frame(CHUNK)):
            found = layout(connection, mart)
            rows: list[Any] | None = None
            # Another layout than the warehouse's is read whole, whatever it holds.
            if any([column, kind] in found["columns"] for kind in DATE_TYPES):
                counted = connection.execute(count_statement(mart, column, grain))
                rows = [list(row) for row in counted.fetchall()]
            if rows is not None and len(rows) > MAX_PARTITIONS:
                rows = None
            channel.send({"op": "counted", "mart": mart, **found, "rows": rows})
            channel.frame(0)
    finally:
        connection.close()


OPERATIONS = {
    "prepare": prepare,
    "restore": restore,
    "maintain": maintain,
    "count": count,
}


def main(arguments: list[str]) -> None:
    if len(arguments) != 7 or arguments[0] not in OPERATIONS:
        refuse("lake.usage", "an operation, then six arguments")
    OPERATIONS[arguments[0]](arguments[1:])


if __name__ == "__main__":
    main(sys.argv[1:])
