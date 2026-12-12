"""Why a page's SQL scans whole line facts, run inside the stack's jobs image.

    python explain.py <serve file> <sql.json> <out folder>

For the heaviest page SQL it writes EXPLAIN ANALYZE as the serve file has it,
then the same with the views redefined without the field-id schema map, and
with the map kept but each view told its row count (`explicit_cardinality`).
With the map DuckDB reads no footer when it binds, so it estimates 0 rows and
orders joins blind. It times the line-fact CTE with and without the order date
filter on the lines. Then every page SQL through all three, and at several
thread counts. Answers are hashed per variant.
"""

from __future__ import annotations

import hashlib
import json
import re
import statistics
import sys
import time
from pathlib import Path

import duckdb

LINE_CTE = """
select sum(l.net_sales_excl_vat_eur), sum(l.refunds_excl_vat_eur)
from marts.fct_orders_base__order_lines l
join marts.fct_orders_base__orders o on l.order_id = o.order_id
join marts.dim_ecommerce_high_level__dates d on o.order_created_date = d.calendar_date
where d.calendar_date >= date '2026-01-01' and d.calendar_date <= date '2026-12-12'
  and l.is_sold_item {extra}
"""


def timed(con: duckdb.DuckDBPyConnection, sql: str, reps: int = 5) -> dict:
    runs = []
    rows: list = []
    for _ in range(reps):
        started = time.perf_counter()
        rows = con.execute(sql).fetchall()
        runs.append((time.perf_counter() - started) * 1000)
    digest = hashlib.sha256(repr(sorted(map(repr, rows))).encode()).hexdigest()[:16]
    return {"first": runs[0], "median": statistics.median(runs[1:]), "hash": digest}


def explain(con: duckdb.DuckDBPyConnection, sql: str) -> str:
    return "\n".join(row[1] for row in con.execute("explain analyze " + sql).fetchall())


def plain_views(con: duckdb.DuckDBPyConnection, serve: str) -> None:
    """The serve file's views again in memory, reading the files without the map."""
    con.execute(f"attach '{serve}' as served (read_only)")
    con.execute("create schema if not exists marts")
    for view, sql in con.execute(
        "select view_name, sql from duckdb_views() "
        "where database_name = 'served' and not internal"
    ).fetchall():
        paths = re.findall(r"'(/[^']+\.parquet)'", sql)
        columns = sql.split(" AS SELECT ", 1)[1].split(" FROM ", 1)[0]
        listed = ", ".join(f"'{p}'" for p in paths)
        body = (
            f"select {columns} from read_parquet([{listed}])"
            if paths
            else f"select * from served.marts.{view}"
        )
        con.execute(f"create or replace view marts.{view} as {body}")


def hinted_views(con: duckdb.DuckDBPyConnection, serve: str) -> None:
    """The served views again, the map kept, each told its files' row count."""
    con.execute(f"attach '{serve}' as served (read_only)")
    con.execute("create schema if not exists marts")
    for view, sql in con.execute(
        "select view_name, sql from duckdb_views() "
        "where database_name = 'served' and not internal"
    ).fetchall():
        paths = re.findall(r"'(/[^']+\.parquet)'", sql)
        body = sql.split(" AS ", 1)[1].rstrip(";")
        if paths:
            rows = con.execute(
                "select sum(num_rows) from parquet_file_metadata(?)", [paths]
            ).fetchone()[0]
            hint = f'(explicit_cardinality = {int(rows)}), ("schema" = '
            body = body.replace('("schema" = ', hint, 1)
        con.execute(f"create or replace view marts.{view} as {body}")


def main() -> None:
    serve, sql_file, out_dir = sys.argv[1:4]
    out = Path(out_dir)
    queries = json.loads(Path(sql_file).read_text())
    heaviest = max(
        (q for q in queries if q["dataset"] == "ecommerce_profit"),
        key=lambda q: len(q["sql"]),
    )
    report: dict = {}
    con = duckdb.connect(serve, read_only=True)
    (out / "explain-served.txt").write_text(explain(con, heaviest["sql"]))
    report["line_cte_served"] = timed(con, LINE_CTE.format(extra=""))
    report["line_cte_served_line_date"] = timed(
        con,
        LINE_CTE.format(
            extra="and l.order_created_date between date '2026-01-01' "
            "and date '2026-12-12'"
        ),
    )
    (out / "explain-line-cte.txt").write_text(explain(con, LINE_CTE.format(extra="")))
    con.close()
    memory = duckdb.connect()
    plain_views(memory, serve)
    (out / "explain-plain.txt").write_text(explain(memory, heaviest["sql"]))
    report["line_cte_plain"] = timed(memory, LINE_CTE.format(extra=""))
    hinted = duckdb.connect()
    hinted_views(hinted, serve)
    (out / "explain-hinted.txt").write_text(explain(hinted, heaviest["sql"]))
    report["line_cte_hinted"] = timed(hinted, LINE_CTE.format(extra=""))
    # Every page SQL through views with and without the schema map.
    con = duckdb.connect(serve, read_only=True)
    compare = []
    for query in queries:
        served = timed(con, query["sql"], reps=3)
        plain = timed(memory, query["sql"], reps=3)
        hint = timed(hinted, query["sql"], reps=3)
        entry = {
            "page": query["page"],
            "dataset": query["dataset"],
            "served": served,
            "plain": plain,
            "hinted": hint,
        }
        if not served["hash"] == plain["hash"] == hint["hash"]:
            entry["served_rows"] = repr(con.execute(query["sql"]).fetchall())[:4000]
            entry["plain_rows"] = repr(memory.execute(query["sql"]).fetchall())[:4000]
            entry["hinted_rows"] = repr(hinted.execute(query["sql"]).fetchall())[:4000]
        compare.append(entry)
    con.close()
    memory.close()
    hinted.close()
    report["map_vs_plain"] = {
        "served_ms": sum(e["served"]["median"] for e in compare),
        "plain_ms": sum(e["plain"]["median"] for e in compare),
        "served_first_ms": sum(e["served"]["first"] for e in compare),
        "plain_first_ms": sum(e["plain"]["first"] for e in compare),
        "hinted_ms": sum(e["hinted"]["median"] for e in compare),
        "hinted_first_ms": sum(e["hinted"]["first"] for e in compare),
        "differing": sum(e["served"]["hash"] != e["plain"]["hash"] for e in compare),
        "hinted_differing": sum(
            e["served"]["hash"] != e["hinted"]["hash"] for e in compare
        ),
    }
    (out / "map_vs_plain.json").write_text(json.dumps(compare, indent=1))
    print(json.dumps(report["map_vs_plain"]), flush=True)
    sweep = {}
    for threads in (1, 2, 4, 6):
        con = duckdb.connect(serve, read_only=True, config={"threads": threads})
        per = [timed(con, q["sql"], reps=2) for q in queries]
        sweep[threads] = {
            "sum_median_ms": sum(p["median"] for p in per),
            "sum_first_ms": sum(p["first"] for p in per),
            "hashes": [p["hash"] for p in per],
        }
        con.close()
        total = sweep[threads]["sum_median_ms"]
        print(f"threads {threads}: {total:.0f} ms", flush=True)
    base = sweep[1]["hashes"]
    report["threads"] = {
        k: {
            "sum_median_ms": v["sum_median_ms"],
            "sum_first_ms": v["sum_first_ms"],
            "differing": sum(a != b for a, b in zip(v["hashes"], base, strict=True)),
        }
        for k, v in sweep.items()
    }
    (out / "explain.json").write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1), flush=True)


if __name__ == "__main__":
    main()
