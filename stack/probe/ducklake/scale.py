# ruff: noqa: E501  (probe SQL reads better on one line)
"""A larger daily-snapshot fact, Parquet against DuckLake, in DuckDB directly.

The e-commerce sample is small enough that a build is dbt's fixed cost per model.
This makes one fact with the shape of a daily stock snapshot (one row per variant
and warehouse and day) and compares, on this machine:
  parquet     one sorted Parquet file, as the duckdb warehouse writes a mart
  lake        a DuckLake table, written sorted, one catalog in Postgres
  lake_part   as lake, partitioned by month of the date and sorted
Then the daily increment: delete the last 3 days and insert them again, 30
times, which is what an incremental mart does every run; and what small files
cost until ducklake_merge_adjacent_files.

  uv run python stack/probe/ducklake/scale.py --scratch DIR --pg-port PORT --rows-per-day N
"""

import argparse
import json
import os
import shutil
import statistics
import sys
import time
from pathlib import Path

import duckdb

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from lake import connect, conninfo, freeze, reset_catalog  # noqa: E402

DAYS = 730
START = "2024-07-01"
WINDOWS = {
    "19 days": ("2026-06-01", "2026-06-19"),
    "quarter": ("2026-04-01", "2026-06-30"),
    "year": ("2025-07-01", "2026-06-30"),
}


def day_rows(per_day: int, start: str, days: int, seed_shift: int = 0) -> str:
    return f"""
    select
        (date '{start}' + d.d::int) as stock_snapshot_date,
        'v' || ((r.r * 7919 + {seed_shift}) % 250000) as variant_id,
        'wh' || (r.r % 12) as warehouse_id,
        ((r.r * 31 + d.d) % 500)::bigint as units_on_hand,
        (((r.r * 17) % 9000) / 100.0)::decimal(18,4) as unit_cost_excl_vat_eur
    from range({days}) d(d), range({per_day}) r(r)
    order by stock_snapshot_date
    """


def load() -> str:
    return "/".join(f"{x:.1f}" for x in os.getloadavg())


def query_times(con, table: str) -> dict:
    out = {}
    for label, (a, b) in WINDOWS.items():
        sql = (
            f"select sum(s.units_on_hand), sum(s.unit_cost_excl_vat_excl_vat_eur) from {table} s "
            f"where s.stock_snapshot_date between date '{a}' and date '{b}'"
        ).replace("unit_cost_excl_vat_excl_vat_eur", "unit_cost_excl_vat_eur")
        con.execute(sql).fetchall()
        times = []
        for _ in range(5):
            t = time.perf_counter()
            con.execute(sql).fetchall()
            times.append((time.perf_counter() - t) * 1000)
        out[label] = round(statistics.median(times), 1)
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--pg-port", type=int, required=True)
    parser.add_argument("--rows-per-day", type=int, default=16000)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    s = args.scratch
    shutil.rmtree(s, ignore_errors=True)
    s.mkdir(parents=True)
    results: dict = {"rows_per_day": args.rows_per_day, "days": DAYS}
    src = f"({day_rows(args.rows_per_day, START, DAYS)})"

    def note(key: str, value) -> None:
        results[key] = value
        results.setdefault("load", {})[key] = load()
        args.out.write_text(json.dumps(results, indent=1))
        print(key, json.dumps(value), flush=True)

    # parquet: today.
    con = duckdb.connect()
    con.execute("set threads = 4; set memory_limit = '4GB'")
    t = time.monotonic()
    con.execute(
        f"copy {src} to '{s}/snapshots.parquet' (format parquet, compression zstd)"
    )
    note("parquet_write_s", round(time.monotonic() - t, 1))
    note("parquet_bytes", (s / "snapshots.parquet").stat().st_size)
    con.execute(
        f"create view snapshots as select * from read_parquet('{s}/snapshots.parquet')"
    )
    note("parquet_query_ms", query_times(con, "snapshots"))
    t = time.monotonic()
    con.execute(
        f"copy {src} to '{s}/snapshots2.parquet' (format parquet, compression zstd)"
    )
    note("parquet_full_rewrite_s", round(time.monotonic() - t, 1))

    # lake variants.
    for variant in ("lake", "lake_part"):
        reset_catalog(args.pg_port, "lake3")
        data = s / f"data-{variant}"
        data.mkdir()
        c = connect()
        c.execute("set threads = 4; set memory_limit = '4GB'")
        c.execute(
            f"attach 'ducklake:postgres:{conninfo(args.pg_port, 'lake3')}' as lake (data_path '{data}/')"
        )
        c.execute("call lake.set_option('parquet_compression', 'zstd')")
        c.execute(
            "create table lake.snapshots (stock_snapshot_date date, variant_id varchar, warehouse_id varchar, units_on_hand bigint, unit_cost_excl_vat_eur decimal(18,4))"
        )
        if variant == "lake_part":
            c.execute(
                "alter table lake.snapshots set partitioned by (year(stock_snapshot_date), month(stock_snapshot_date))"
            )
        c.execute("alter table lake.snapshots set sorted by (stock_snapshot_date)")
        t = time.monotonic()
        c.execute(f"insert into lake.snapshots {src}")
        note(f"{variant}_write_s", round(time.monotonic() - t, 1))
        note(f"{variant}_bytes", sum(f.stat().st_size for f in data.rglob("*.parquet")))
        note(f"{variant}_files", sum(1 for _ in data.rglob("*.parquet")))
        snap = c.execute("select max(snapshot_id) from lake.snapshots()").fetchone()[0]
        t = time.monotonic()
        frozen = freeze(args.pg_port, "lake3", snap, s / f"serve-{variant}.ducklake")
        note(f"{variant}_freeze_s", round(time.monotonic() - t, 2))
        r = connect()
        r.execute("set threads = 4; set memory_limit = '4GB'")
        r.execute(f"attach 'ducklake:{frozen}' as f (read_only)")
        r.execute("use f.main")
        note(f"{variant}_query_ms", query_times(r, "snapshots"))
        r.close()

        # The daily increment: the last 3 days again, 30 runs.
        times = []
        for run in range(30):
            t = time.monotonic()
            c.execute("begin")
            c.execute(
                "delete from lake.snapshots where stock_snapshot_date >= date '2026-06-28'"
            )
            c.execute(
                f"insert into lake.snapshots {day_rows(args.rows_per_day, '2026-06-28', 3, seed_shift=run)}"
            )
            c.execute("commit")
            times.append(time.monotonic() - t)
        note(f"{variant}_incremental_3day_s_median", round(statistics.median(times), 2))
        note(
            f"{variant}_files_after_30_increments",
            sum(1 for _ in data.rglob("*.parquet")),
        )
        snap = c.execute("select max(snapshot_id) from lake.snapshots()").fetchone()[0]
        frozen = freeze(args.pg_port, "lake3", snap, s / f"serve-{variant}-30.ducklake")
        r = connect()
        r.execute("set threads = 4; set memory_limit = '4GB'")
        r.execute(f"attach 'ducklake:{frozen}' as f (read_only)")
        r.execute("use f.main")
        note(f"{variant}_query_ms_after_30_increments", query_times(r, "snapshots"))
        r.close()
        t = time.monotonic()
        # Files with delete files are skipped by the merge: rewrite them first.
        c.execute("call ducklake_flush_inlined_data('lake')")
        c.execute("call ducklake_rewrite_data_files('lake')")
        c.execute("call ducklake_merge_adjacent_files('lake')")
        note(f"{variant}_rewrite_and_merge_s", round(time.monotonic() - t, 1))
        live = c.execute(
            "select count(*) from ducklake_list_files('lake', 'snapshots')"
        ).fetchone()[0]
        note(f"{variant}_live_files_after_merge", live)
        snap = c.execute("select max(snapshot_id) from lake.snapshots()").fetchone()[0]
        frozen = freeze(
            args.pg_port, "lake3", snap, s / f"serve-{variant}-merged.ducklake"
        )
        r = connect()
        r.execute("set threads = 4; set memory_limit = '4GB'")
        r.execute(f"attach 'ducklake:{frozen}' as f (read_only)")
        r.execute("use f.main")
        note(f"{variant}_query_ms_after_merge", query_times(r, "snapshots"))
        r.close()
        c.close()


if __name__ == "__main__":
    main()
