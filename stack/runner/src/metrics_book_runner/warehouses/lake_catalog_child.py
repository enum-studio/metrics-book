"""Read a DuckLake catalog's raw rows, as the step identity.

The supervisor pipes the catalog's bytes to this process, which runs as uid 1000
under `python -I`. It writes them to a private file in a folder it makes under
the lake's folder, never the /tmp tmpfs, opens the file with plain DuckDB (the
ducklake extension is not loaded and external access is off), and answers with
the rows of the latest snapshot as JSON lines. It refuses a file that holds more
than plain tables. The supervisor validates every field (warehouses/lake.py); a
catalog that is not DuckDB's format, or one that takes this process down, costs
the attacker nothing beyond uid 1000 and the build volume, which a step already
has.

stdin: the catalog's bytes. argv: the folder for the private file and the byte cap.
stdout: one JSON object a line, {"key": name, "rows": [...]} pages and a last
{"done": snapshot} or {"error": code}.
"""

import json
import os
import re
import shutil
import sys
import tempfile
from collections.abc import Iterator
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
CHUNK_BYTES = 1024 * 1024
PAGE_ROWS = 2000
# One line stays well under the supervisor's reply cap.
PAGE_BYTES = 1024 * 1024
INLINED_DATA = re.compile(r"ducklake_inlined_data_([0-9]+)_[0-9]+")
INLINED_DELETE = re.compile(r"ducklake_inlined_delete_([0-9]+)")
QUERIES = {
    "metadata": "select key, value, scope, scope_id from ducklake_metadata",
    "schemas": "select schema_id, schema_name, path, path_is_relative "
    "from ducklake_schema where begin_snapshot <= $s "
    "and (end_snapshot is null or end_snapshot > $s)",
    "tables": "select table_id, schema_id, table_name, path, path_is_relative "
    "from ducklake_table where begin_snapshot <= $s "
    "and (end_snapshot is null or end_snapshot > $s)",
    "views": "select view_id, schema_id, view_name from ducklake_view "
    "where begin_snapshot <= $s and (end_snapshot is null or end_snapshot > $s)",
    "columns": "select table_id, column_id, column_order, column_name, "
    "column_type, initial_default, parent_column from ducklake_column "
    "where begin_snapshot <= $s and (end_snapshot is null or end_snapshot > $s)",
    "files": "select table_id, data_file_id, path, path_is_relative, "
    "file_size_bytes, mapping_id, encryption_key, file_format, record_count "
    "from ducklake_data_file where begin_snapshot <= $s "
    "and (end_snapshot is null or end_snapshot > $s)",
    "delete_files": "select table_id, delete_file_id, data_file_id, format, path "
    "from ducklake_delete_file where begin_snapshot <= $s "
    "and (end_snapshot is null or end_snapshot > $s)",
}
KEYS = (*QUERIES, "inlined", "inlined_deletes")
# DuckLake keeps its catalog in plain tables: no view, macro, trigger or computed
# column. DuckDB's functions go by their full name here.
NOT_PLAIN_TABLES = (
    "select exists(select 1 from system.main.duckdb_views() where not internal) "
    "or exists(select 1 from system.main.duckdb_functions() where not internal) "
    "or exists(select 1 from system.main.duckdb_triggers()) "
    "or exists(select 1 from system.main.duckdb_tables() "
    "where system.main.contains(sql, 'GENERATED ALWAYS AS('))"
)
# In any case, as DuckDB reads a column's name.
INLINED_COLUMNS = (
    "select system.main.lower(column_name) from system.main.duckdb_columns() "
    "where schema_name = 'main' and table_name = $name and "
    "system.main.lower(column_name) in ('begin_snapshot', '_ducklake_begin_snapshot')"
)
# By the name of the snapshot column: DuckLake 1.1 put its own prefix before it.
INLINED_DATA_COUNT = {
    f"{prefix}begin_snapshot": "select system.main.count_star() "
    "from system.main.query_table($name) "
    f"where {prefix}begin_snapshot <= $s "
    f"and ({prefix}end_snapshot is null or {prefix}end_snapshot > $s)"
    for prefix in ("", "_ducklake_")
}
# A delete is live when it applies to a data file that is live at the snapshot.
# Rows left for a file an earlier rewrite ended are stale and count for nothing.
INLINED_DELETE_COUNT = (
    "select system.main.count_star() from system.main.query_table($name) as d "
    "where d.begin_snapshot <= $s "
    "and d.file_id in (select data_file_id from ducklake_data_file "
    "where table_id = $table and begin_snapshot <= $s "
    "and (end_snapshot is null or end_snapshot > $s))"
)


def emit(key: str, rows: list[list[Any]]) -> None:
    line = json.dumps({"key": key, "rows": rows}, allow_nan=False)
    os.write(1, line.encode() + b"\n")


def refuse(code: str) -> NoReturn:
    os.write(1, json.dumps({"error": code}).encode() + b"\n")
    raise SystemExit(1)


def pages(rows: list[tuple[Any, ...]]) -> Iterator[list[list[Any]]]:
    page: list[list[Any]] = []
    size = 0
    for row in rows:
        encoded = [
            value if value is None or type(value) in (int, str, bool) else str(value)
            for value in row
        ]
        size += len(json.dumps(encoded))
        page.append(encoded)
        if len(page) >= PAGE_ROWS or size >= PAGE_BYTES:
            yield page
            page, size = [], 0
    if page or not rows:
        yield page


def write_catalog(path: Path, limit: int) -> None:
    received = 0
    with path.open("wb") as output:
        while chunk := sys.stdin.buffer.read(CHUNK_BYTES):
            received += len(chunk)
            if received > limit:
                refuse("too_large")
            output.write(chunk)
        output.flush()
        os.fsync(output.fileno())


def inlined(connection: duckdb.DuckDBPyConnection, snapshot: int) -> None:
    names = [
        name
        for (name,) in connection.execute(
            "select table_name from system.main.duckdb_tables() "
            "where schema_name = 'main'"
        ).fetchall()
    ]
    data_rows: list[list[Any]] = []
    registered = connection.execute(
        "select table_id, table_name from ducklake_inlined_data_tables"
    ).fetchall()
    for table_id, name in registered:
        found = INLINED_DATA.fullmatch(name)
        if found is None or int(found[1]) != table_id or name not in names:
            refuse("inlined_table")
        columns = connection.execute(INLINED_COLUMNS, {"name": name}).fetchall()
        if len(columns) != 1:
            refuse("inlined_table")
        count = connection.execute(
            INLINED_DATA_COUNT[columns[0][0]], {"name": f"main.{name}", "s": snapshot}
        ).fetchone()
        assert count is not None
        data_rows.append([table_id, name, count[0]])
    emit("inlined", data_rows)
    delete_rows: list[list[Any]] = []
    for name in names:
        found = INLINED_DELETE.fullmatch(name)
        if found is None:
            continue
        count = connection.execute(
            INLINED_DELETE_COUNT,
            {"name": f"main.{name}", "s": snapshot, "table": int(found[1])},
        ).fetchone()
        assert count is not None
        delete_rows.append([int(found[1]), count[0]])
    emit("inlined_deletes", delete_rows)


def main(argv: list[str]) -> None:
    folder, limit = Path(argv[0]), int(argv[1])
    work = Path(tempfile.mkdtemp(prefix=".parse-", dir=folder))
    try:
        work.chmod(0o700)
        path = work / "catalog.ducklake"
        write_catalog(path, limit)
        try:
            connection = duckdb.connect(
                str(path),
                read_only=True,
                config={
                    "enable_external_access": False,
                    "autoload_known_extensions": False,
                    "autoinstall_known_extensions": False,
                    "allow_community_extensions": False,
                    **OPTIONS,
                },
            )
        except duckdb.Error:
            refuse("not_a_catalog")
        with connection:
            if connection.execute(NOT_PLAIN_TABLES).fetchone() != (False,):
                refuse("not_plain_tables")
            try:
                latest = connection.execute(
                    "select system.main.max(snapshot_id) from ducklake_snapshot"
                ).fetchone()
            except duckdb.Error:
                refuse("not_a_ducklake")
            if latest is None or latest[0] is None:
                refuse("no_snapshot")
            snapshot = int(latest[0])
            for key, query in QUERIES.items():
                try:
                    found = connection.execute(
                        query, {"s": snapshot} if "$s" in query else None
                    ).fetchall()
                except duckdb.Error:
                    refuse("not_a_ducklake")
                for page in pages(found):
                    emit(key, page)
            inlined(connection, snapshot)
        os.write(1, json.dumps({"done": snapshot}).encode() + b"\n")
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main(sys.argv[1:])
