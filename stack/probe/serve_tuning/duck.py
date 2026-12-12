"""DuckDB-side helpers for the serve probe, run inside the stack's jobs image.

    python duck.py evict <serve file>     drop the served files from the page cache
    python duck.py layout <serve file>    each mart's files, row groups, bytes, codec
    python duck.py profile <serve file> <sql.json> <out.json> [--settings k=v,...]

The serve file is anfra's serve-<run>.duckdb: one view per mart over
read_parquet([files], schema = ...). Nothing here writes to it.
"""

from __future__ import annotations

import json
import os
import re
import statistics
import sys
import time
from pathlib import Path

import duckdb

FILES = re.compile(r"read_parquet\(\[(.*?)\],", re.S)


def served_files(serve: str) -> dict[str, list[str]]:
    con = duckdb.connect(serve, read_only=True)
    try:
        rows = con.execute(
            "select schema_name, view_name, sql from duckdb_views() where not internal"
        ).fetchall()
    finally:
        con.close()
    out = {}
    for schema, view, sql in rows:
        match = FILES.search(sql)
        paths = re.findall(r"'((?:[^']|'')*)'", match.group(1)) if match else []
        out[f"{schema}.{view}"] = paths
    return out


def evict(serve: str) -> dict:
    count = size = 0
    targets = [serve]
    for paths in served_files(serve).values():
        targets.extend(paths)
    for path in targets:
        try:
            fd = os.open(path, os.O_RDONLY)
        except OSError:
            continue
        try:
            os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
            size += os.fstat(fd).st_size
            count += 1
        finally:
            os.close(fd)
    return {"evicted_files": count, "evicted_bytes": size}


def layout(serve: str) -> dict:
    con = duckdb.connect()
    marts = {}
    for view, paths in sorted(served_files(serve).items()):
        if not paths:
            marts[view] = {"files": 0}
            continue
        listed = "[" + ", ".join("'" + p.replace("'", "''") + "'" for p in paths) + "]"
        meta = con.execute(
            f"""
            select count(distinct file_name), count(distinct (file_name, row_group_id)),
                   max(row_group_num_rows), min(row_group_num_rows),
                   sum(total_compressed_size), sum(total_uncompressed_size),
                   string_agg(distinct compression, ','), count(distinct path_in_schema)
            from parquet_metadata({listed})
            """
        ).fetchone()
        rows = con.execute(
            f"select sum(num_rows) from parquet_file_metadata({listed})"
        ).fetchone()
        footer = (
            con.execute(
                f"select sum(footer_size) from parquet_file_metadata({listed})"
            ).fetchone()
            if has_footer(con)
            else (None,)
        )
        marts[view] = {
            "files": meta[0],
            "row_groups": meta[1],
            "max_rg_rows": meta[2],
            "min_rg_rows": meta[3],
            "compressed_bytes": meta[4],
            "uncompressed_bytes": meta[5],
            "codecs": meta[6],
            "columns": meta[7],
            "rows": rows[0],
            "bytes_on_disk": sum(os.path.getsize(p) for p in paths),
            "footer_bytes": footer[0],
        }
    return marts


def has_footer(con) -> bool:
    try:
        names = [
            r[0]
            for r in con.execute(
                "describe select * from parquet_file_metadata([])"
            ).fetchall()
        ]
    except duckdb.Error:
        return False
    return "footer_size" in names


def profile(
    serve: str, sql_file: str, out: str, settings: dict[str, str], reps: int
) -> None:
    queries = json.loads(Path(sql_file).read_text())
    started = time.perf_counter()
    con = duckdb.connect(
        serve,
        read_only=True,
        config={k: v for k, v in settings.items() if k in ("threads", "memory_limit")},
    )
    opened = time.perf_counter() - started
    for key, value in settings.items():
        if key not in ("threads", "memory_limit"):
            con.execute(f"set {key} = {value}")
    results = []
    for item in queries:
        sql = item["sql"]
        runs = []
        for _ in range(1 + reps):
            t0 = time.perf_counter()
            rows = con.execute(sql).fetchall()
            runs.append((time.perf_counter() - t0) * 1000)
        # One profiled run, for where the time goes.
        con.execute("pragma enable_profiling = 'json'")
        con.execute("pragma profiling_output = '/tmp/profile.json'")
        con.execute("set profiling_mode = 'detailed'")
        con.execute(sql).fetchall()
        con.execute("pragma disable_profiling")
        tree = json.loads(Path("/tmp/profile.json").read_text())
        results.append(
            {
                "page": item.get("page"),
                "dataset": item.get("dataset"),
                "first_ms": runs[0],
                "warm_ms": statistics.median(runs[1:]) if reps else None,
                "rows": len(rows),
                "profile": summarize_profile(tree),
            }
        )
    Path(out).write_text(
        json.dumps({"open_s": opened, "settings": settings, "queries": results})
    )


def summarize_profile(tree: dict) -> dict:
    out = {"latency": tree.get("latency"), "rows_returned": tree.get("rows_returned")}
    phases = {}
    for key, value in tree.items():
        if key in ("planner", "planner_binding", "physical_planner", "all_optimizers"):
            phases[key] = value
    out["phases"] = phases
    scans = []

    def walk(node):
        name = node.get("operator_name") or node.get("operator_type") or ""
        if "SCAN" in name.upper() or "READ_PARQUET" in name.upper():
            info = node.get("extra_info") or {}
            scans.append(
                {
                    "op": name,
                    "timing": node.get("operator_timing"),
                    "rows_scanned": node.get("operator_rows_scanned"),
                    "cardinality": node.get("operator_cardinality"),
                    "function": info.get("Function")
                    if isinstance(info, dict)
                    else None,
                    "filters": (
                        info.get("Filters") if isinstance(info, dict) else None
                    ),
                    "files": (
                        info.get("Total Files Read") if isinstance(info, dict) else None
                    ),
                }
            )
        for child in node.get("children", []):
            walk(child)

    for child in tree.get("children", []):
        walk(child)
    out["scans"] = scans
    out["operator_ms"] = sum((s["timing"] or 0) for s in scans) * 1000
    return out


def main() -> None:
    command, serve, *rest = sys.argv[1:]
    if command == "evict":
        print(json.dumps(evict(serve)))
    elif command == "layout":
        print(json.dumps(layout(serve)))
    elif command == "profile":
        sql_file, out, *flags = rest
        settings: dict[str, str] = {}
        reps = 3
        for at, flag in enumerate(flags):
            if flag == "--settings" and flags[at + 1]:
                settings = dict(pair.split("=", 1) for pair in flags[at + 1].split(","))
            if flag == "--reps":
                reps = int(flags[at + 1])
        profile(serve, sql_file, out, settings, reps)
    else:
        sys.exit(f"unknown command {command}")


if __name__ == "__main__":
    main()
