"""Write a generation's marts as DuckDB tables, as the step identity, and decide
nothing.

The supervisor runs this file by path under `python -I` as uid 1000, so the
Parquet a step wrote is never parsed at uid 1001 (docs/security/threat_model.md,
B5). It takes one JSON request on stdin and answers in JSON lines:
- `build` makes a private folder under the lake's folder, runs the statements the
  supervisor wrote against a new DuckDB file there, and reports the file's size;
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
from contextlib import suppress
from pathlib import Path
from typing import Any

import duckdb

PREFIX = ".serve-"
# A killed catalog parser's folder (lake_step.PARSE_PREFIX; this file imports
# nothing of the project).
LEFTOVERS = (PREFIX, ".parse-")
FILE = "serve.duckdb"
WORK_MODE = 0o750
FILE_MODE = 0o640
BEAT_SECONDS = 1.0
CLOSED = {
    "autoload_known_extensions": False,
    "autoinstall_known_extensions": False,
    "allow_community_extensions": False,
}
# Anything a file of plain tables does not have. Each is a place SQL can hide.
OTHERS = {
    "view": "select view_name from duckdb_views() where not internal",
    "function": "select function_name from duckdb_functions() where not internal",
    "sequence": "select sequence_name from duckdb_sequences()",
    "index": "select index_name from duckdb_indexes()",
    "type": "select type_name from duckdb_types() where not internal",
    "constraint": "select constraint_type from duckdb_constraints()",
    "schema": "select schema_name from duckdb_schemas() where not internal",
    "comment": "select table_name from duckdb_tables() "
    "where comment is not null or cardinality(tags) > 0 "
    "union all select table_name || '.' || column_name from duckdb_columns() "
    "where not internal and comment is not null "
    "union all select schema_name from duckdb_schemas() "
    "where not internal and (comment is not null or cardinality(tags) > 0)",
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
            size = sum(item.stat().st_size for item in work.iterdir() if item.is_file())
            if size != before:
                before = size
                emit({"bytes": size})

    with duckdb.connect(
        str(path),
        config={
            **CLOSED,
            "memory_limit": request["memory_limit"],
            "threads": request["threads"],
            "temp_directory": str(work / "spill"),
        },
    ) as connection:
        # Shuts the connection off from every other file, before any Parquet opens.
        for statement in request["setup"]:
            connection.execute(statement)
        threading.Thread(target=beat, daemon=True).start()
        try:
            for statement in request["statements"]:
                connection.execute(statement)
            connection.execute("checkpoint")
        finally:
            stop.set()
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
            "threads": request["threads"],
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
                "select schema_name || '.' || table_name, sql from duckdb_tables()"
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
