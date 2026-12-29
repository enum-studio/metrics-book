"""Write a generation's marts as DuckDB tables, as the step identity, and decide
nothing.

The supervisor runs this file by path under `python -I` as uid 1000, so the
Parquet a step wrote is never parsed at uid 1001 (docs/security/threat_model.md,
B5). It takes one JSON request on stdin and answers in JSON lines:
- `build` makes a private folder under the lake's folder, runs the statements the
  supervisor wrote against a new DuckDB file there, a few tables at a time, and
  reports the file's size;
- `list` names everything the sealed copy holds;
- `clean` removes that folder, and any a killed writer or catalog parser left.

The connection reads the sealed Parquet and its own folder and nothing else. The
supervisor copies the file, hashes it and compares the list with the record
(`serve_tables.py`).
"""

import json
import os
import shutil
import sys
import threading
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from contextlib import suppress
from pathlib import Path
from typing import Any

import duckdb

# How every connection opens (metrics_book/duckdb_open.py, OPTIONS; this file
# imports nothing of the project, and a test holds the two equal).
OPTIONS: dict[str, str | bool] = {
    "disabled_optimizers": "statistics_propagation",
    "allow_extension_repositories": "forbidden",
    "allow_persistent_secrets": False,
}
PREFIX = ".serve-"
# A killed catalog parser's folder (lake_step.PARSE_PREFIX; this file imports
# nothing of the project).
LEFTOVERS = (PREFIX, ".parse-")
FILE = "serve.duckdb"
WORK_MODE = 0o750
FILE_MODE = 0o640
BEAT_SECONDS = 1.0
# The most tables written at once. A large table leaves threads idle while it ends.
AT_ONCE = 4
# What a thread holds of one table: a row group of each of its columns. Enough for
# 200 columns of short values; more of long text ends in the supervisor's retry.
WRITER_MIB = 256
# The format of both serving files, tables and views. DuckDB 1.5 reads it too, so an
# older anfra can open them, and an older core after a rollback. 1.5.0 compresses
# strings faster and smaller to scan than the format every DuckDB since 0.10.2 reads.
STORAGE_VERSION = "v1.5.0"
CLOSED = {
    "autoload_known_extensions": False,
    "autoinstall_known_extensions": False,
    "allow_community_extensions": False,
}
# Anything a file of plain tables does not have. Each is a place SQL can hide.
# DuckDB's functions go by their full name: the file may hold one with a built-in's.
OTHERS = {
    "view": "select view_name from system.main.duckdb_views() where not internal",
    "function": "select function_name from system.main.duckdb_functions() "
    "where not internal",
    "sequence": "select sequence_name from system.main.duckdb_sequences()",
    "index": "select index_name from system.main.duckdb_indexes()",
    "type": "select type_name from system.main.duckdb_types() where not internal",
    "trigger": "select trigger_name from system.main.duckdb_triggers()",
    "constraint": "select constraint_type from system.main.duckdb_constraints()",
    "schema": "select schema_name from system.main.duckdb_schemas() where not internal",
    "comment": "select table_name from system.main.duckdb_tables() "
    "where comment is not null or system.main.cardinality(tags) > 0 "
    "union all select table_name || '.' || column_name "
    "from system.main.duckdb_columns() "
    "where not internal and comment is not null "
    "union all select schema_name from system.main.duckdb_schemas() "
    "where not internal "
    "and (comment is not null or system.main.cardinality(tags) > 0)",
}


def emit(message: dict[str, Any]) -> None:
    os.write(1, json.dumps(message, allow_nan=False).encode() + b"\n")


def remove(folder: Path) -> bool:
    """Everything named as these are, and whether it all went: the caller holds the
    build lock, so none is live."""
    for path in (path for prefix in LEFTOVERS for path in folder.glob(f"{prefix}*")):
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)
        else:
            with suppress(OSError):
                path.unlink()
    return not any(name.startswith(LEFTOVERS) for name in os.listdir(folder))


def shares(memory_mib: int, cpus: int) -> tuple[int, int]:
    """The threads to use and the tables to write at once, so that a container with
    little memory writes one table at a time and a large one uses all it has."""
    writers = max(1, memory_mib // WRITER_MIB)
    threads = min(cpus, writers)
    return threads, min(AT_ONCE, writers // threads)


def build(request: dict[str, Any]) -> None:
    folder = Path(request["folder"])
    remove(folder)
    work = folder / request["work"]
    work.mkdir(mode=0o700)
    path = work / FILE
    stop = threading.Event()

    def beat() -> None:
        # DuckDB writes row groups as it goes, so a growing file is progress and a
        # blocked read is silence, which the supervisor's deadline ends.
        before = -1
        while not stop.wait(BEAT_SECONDS):
            size = 0
            for item in work.iterdir():
                # DuckDB removes its log as it goes.
                with suppress(FileNotFoundError):
                    size += item.stat().st_size if item.is_file() else 0
            if size != before:
                before = size
                emit({"bytes": size})

    with duckdb.connect(
        str(path),
        config={
            **CLOSED,
            "memory_limit": request["memory_limit"],
            "storage_compatibility_version": STORAGE_VERSION,
            "temp_directory": str(work / "spill"),
            **OPTIONS,
        },
    ) as connection:
        cpus = connection.execute("select current_setting('threads')").fetchall()
        memory = int(request["memory_limit"].removesuffix("MiB"))
        threads, at_once = (1, 1) if request["alone"] else shares(memory, cpus[0][0])
        connection.execute("set threads = ?", [threads])
        # Shuts the connection off from every other file, before any Parquet opens.
        for statement in request["setup"]:
            connection.execute(statement)
        beats = threading.Thread(target=beat, daemon=True)
        beats.start()
        try:
            connection.execute(request["schema"])

            def write(statement: str) -> None:
                with connection.cursor() as cursor:
                    cursor.execute(statement)

            with ThreadPoolExecutor(at_once) as writers:
                tables = [writers.submit(write, item) for item in request["tables"]]
                for table in wait(tables, return_when=FIRST_EXCEPTION).done:
                    if (error := table.exception()) is not None:
                        # Ends the other tables too. The supervisor removes the folder.
                        # The error is the last line it reads.
                        stop.set()
                        beats.join()
                        emit({"error": type(error).__name__})
                        os._exit(1)
            connection.execute("checkpoint")
        finally:
            stop.set()
            beats.join()
    path.chmod(FILE_MODE)
    work.chmod(WORK_MODE)
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    emit({"built": path.stat().st_size})


def contents(request: dict[str, Any]) -> None:
    with duckdb.connect(
        request["file"],
        read_only=True,
        config={
            **CLOSED,
            "enable_external_access": False,
            "memory_limit": request["memory_limit"],
            **OPTIONS,
        },
    ) as connection:
        others = [
            [kind, str(name)]
            for kind, query in OTHERS.items()
            for (name,) in connection.execute(query).fetchall()
        ]
        # The whole statement of each table: its columns, types, collations,
        # defaults, generated columns and constraints, whatever DuckDB adds next.
        tables = dict(
            connection.execute(
                "select schema_name || '.' || table_name, sql "
                "from system.main.duckdb_tables()"
            ).fetchall()
        )
        rows = {
            name: connection.execute(query).fetchall()[0][0]
            for name, query in request["counts"].items()
            if name in tables
        }
    emit({"others": others, "tables": tables, "rows": rows})


def main() -> None:
    request = json.loads(sys.stdin.read())
    operation = request["operation"]
    try:
        if operation == "build":
            build(request)
            return
        if operation == "list":
            contents(request)
            return
        emit({"cleaned": remove(Path(request["folder"]))})
    except (duckdb.Error, OSError) as error:
        # A name only: a message can quote a path or a value.
        emit({"error": type(error).__name__})
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
