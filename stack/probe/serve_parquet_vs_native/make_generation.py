"""A synthetic published generation, the template's marts scaled up.

Reads every mart through a published views file, writes each one `factor`
times into a fresh DuckLake file catalog, and writes a views file over the new
Parquet with the runner's own `lake.view_sql`, as publish writes it. A table
with id columns is copied with each id offset per copy, so joins between
scaled tables keep their fan-out; a table without one (dates, countries, rates)
is copied once. Facts are written in date order, as the lake writes them.

  uv run python make_generation.py --views <serve-run.duckdb> --out <dir> --factor 90
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import time
from pathlib import Path

import duckdb

from metrics_book_runner.warehouses import lake
from metrics_book_runner.warehouses.lake_step import SET_AT_CREATION

ID_SUFFIX = "_id"


def is_id(name: str) -> bool:
    return name == "id" or name.endswith(ID_SUFFIX)


def copy_expression(name: str, kind: str) -> str:
    """The column of copy `k`: an id offset per copy, anything else as it is."""
    quoted = f'"{name}"'
    if not is_id(name):
        return quoted
    if kind == "VARCHAR":
        return (
            f"case when k = 0 then {quoted} else {quoted} || '~' || k end as {quoted}"
        )
    if kind in ("BIGINT", "HUGEINT"):
        return f"cast({quoted} + k * 1000000000000 as {kind}) as {quoted}"
    if kind == "INTEGER":
        return f"cast({quoted} + k * 1000000 as INTEGER) as {quoted}"
    raise SystemExit(f"{name}: an id of type {kind} has no offset rule")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--views", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--factor", type=int, required=True)
    # DuckDB sizes itself from the host, not the container's cap; keep it to
    # this, and sort the large copies through files on disk past it.
    parser.add_argument("--memory-limit", default="6GB")
    options = parser.parse_args()
    out = options.out.resolve()
    (out / "data").mkdir(parents=True, exist_ok=False)
    # The extension folder the runner uses, where the build has set one.
    extensions = os.environ.get(lake.EXTENSION_DIRECTORY)
    spill = out / "spill"
    con = duckdb.connect(
        config={
            "memory_limit": options.memory_limit,
            "temp_directory": str(spill),
            "threads": min(4, os.cpu_count() or 1),
            **({"extension_directory": extensions} if extensions else {}),
        }
    )
    con.execute("load ducklake")
    con.execute(f"attach '{options.views.resolve()}' as source (read_only)")
    con.execute(
        f"attach 'ducklake:{out / 'lake.ducklake'}' as lk (data_path '{out / 'data'}/')"
    )
    # The lake options the build sets when it makes a lake: zstd, no inlining.
    for option, value in SET_AT_CREATION:
        con.execute("call lk.set_option(?, ?)", [option, value])
    con.execute("create schema lk.marts")
    con.execute(
        f"create table copies as select range as k from range({options.factor})"
    )
    names = [
        row[0]
        for row in con.execute(
            "select view_name from duckdb_views() where database_name = 'source' "
            "and schema_name = 'marts' and not internal order by 1"
        ).fetchall()
    ]
    report: dict = {"factor": options.factor, "marts": {}}
    started = time.perf_counter()
    for name in names:
        columns = con.execute(f'describe source.marts."{name}"').fetchall()
        ids = [column for column, kind, *_ in columns if is_id(column)]
        for column, kind, *_ in columns:
            if is_id(column) and kind == "INTEGER":
                (top,) = con.execute(
                    f'select coalesce(max(abs("{column}")), 0) '
                    f'from source.marts."{name}"'
                ).fetchone()
                if top >= 1000000:
                    raise SystemExit(f"{name}.{column}: INTEGER ids reach {top}")
        dates = [
            column
            for column, kind, *_ in columns
            if kind in ("DATE", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE")
        ]
        select = ", ".join(
            copy_expression(column, kind) for column, kind, *_ in columns
        )
        copies = "copies" if ids else "(select 0 as k)"
        order = f' order by "{dates[0]}"' if dates else ""
        con.execute(
            f'create table lk.marts."{name}" as select {select} '
            f'from source.marts."{name}", {copies}{order}'
        )
        (rows,) = con.execute(f'select count(*) from lk.marts."{name}"').fetchone()
        report["marts"][name] = {"rows": rows, "scaled": bool(ids)}
    report["write_s"] = time.perf_counter() - started
    # The views file, as publish writes it: one view per mart over its files.
    meta = "__ducklake_metadata_lk"
    views_path = out / "serve-synthetic.duckdb"
    serve = duckdb.connect(
        str(views_path),
        config={
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
        },
    )
    serve.execute("create schema marts")
    parquet = 0
    for name in names:
        (table_id,) = con.execute(
            f"select table_id from {meta}.ducklake_table t "
            f"join {meta}.ducklake_schema s using (schema_id) "
            "where s.schema_name = 'marts' and t.table_name = ? "
            "and t.end_snapshot is null",
            [name],
        ).fetchone()
        kinds = dict(
            (column, kind)
            for column, kind, *_ in con.execute(
                f'describe lk.marts."{name}"'
            ).fetchall()
        )
        lake_columns = tuple(
            lake.LakeColumn(field_id, column, kinds[column], None)
            for field_id, column in con.execute(
                f"select column_id, column_name from {meta}.ducklake_column "
                "where table_id = ? and end_snapshot is null and parent_column is null "
                "order by column_order",
                [table_id],
            ).fetchall()
        )
        # Sorted by path, as publish orders a mart's lake files.
        files = con.execute(
            "select data_file, data_file_size_bytes "
            "from ducklake_list_files('lk', ?, schema => 'marts') order by data_file",
            [name],
        ).fetchall()
        mart = lake.LakeMart(
            name, lake_columns, tuple(lake.LakeFile(path, size) for path, size in files)
        )
        parquet += sum(size for _, size in files)
        absolute = [Path(path) for path, _ in files]
        body = lake.view_sql(serve, mart, absolute)
        serve.execute(f'create view marts."{name}" as {body}')
        report["marts"][name]["files"] = len(files)
    serve.close()
    con.close()
    shutil.rmtree(spill, ignore_errors=True)
    report["parquet_bytes"] = parquet
    report["catalog"] = str(out / "lake.ducklake")
    report["views"] = str(views_path)
    (out / "generation.json").write_text(json.dumps(report, indent=1))
    print(
        json.dumps({key: report[key] for key in ("factor", "write_s", "parquet_bytes")})
    )


if __name__ == "__main__":
    main()
