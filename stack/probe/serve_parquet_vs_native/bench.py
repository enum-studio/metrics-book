# ruff: noqa: E501
"""Serve Parquet through views, or native tables, or an in-memory copy?

Measures the DuckDB side of a served page: 13 queries of the shape anfra sends,
against the same marts served five ways. Run it on a test VM, never beside other
work. Every number carries the host load average it was measured under.

    python bench.py all --root DIR --orders 50000000 --rounds 3 --out results.json
    python bench.py clean --root DIR

Steps (each can be run alone):
    gen      write the marts as Parquet (date order, 122,880-row groups)
    layouts  rewrite the big facts in other sort orders and row-group sizes
    serve    write the serving files: views over each layout, native tables
    run      time the page in a fresh process per (option, threads), cold and warm
    report   print the table from the results file

The page: 13 queries, every answer hashed. A hash that differs between two
option is a wrong answer, and the run exits 1.
"""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import os
import random
import shutil
import statistics
import subprocess
import sys
import time
from pathlib import Path

import duckdb

SCHEMA = "marts"
START = "2023-01-01"
DAYS = 1430  # 2023-01-01 .. 2026-11-30

COUNTRIES = [
    "DK",
    "SE",
    "NO",
    "DE",
    "FI",
    "NL",
    "BE",
    "FR",
    "ES",
    "IT",
    "PL",
    "AT",
    "CH",
    "GB",
    "IE",
    "PT",
    "CZ",
    "HU",
    "RO",
    "GR",
    "SK",
    "SI",
    "HR",
    "BG",
    "LT",
    "LV",
    "EE",
    "LU",
    "MT",
    "CY",
]
CHANNELS = ["web", "app", "marketplace", "store", "phone", "partner"]
STATUSES = [
    "paid",
    "shipped",
    "delivered",
    "returned",
    "cancelled",
    "refunded",
    "pending",
    "held",
]
CURRENCIES = ["DKK", "SEK", "NOK", "EUR", "GBP"]


def hashed(expr: str, salt: int) -> str:
    return f"hash(({expr}) * 7919 + {salt})"


def pick(expr: str, values: list[str], salt: int) -> str:
    items = ", ".join(f"'{value}'" for value in values)
    return f"[{items}][1 + ({hashed(expr, salt)} % {len(values)})::INTEGER]"


# name -> (select over t(i), rows as a fraction of --orders, column used for sorting variants)
def marts(orders: int) -> dict[str, dict]:
    def date_of(n: int) -> str:
        return f"DATE '{START}' + (i * {DAYS} // {n})::INTEGER"

    n_orders = orders
    n_stock = int(orders * 0.6)
    n_ads = int(orders * 0.3)
    partner = "(1 + floor(3000 * pow((hash(i * 31 + 1) % 1000000) / 1000000.0, 2.5)))::INTEGER"
    return {
        "fct_orders": {
            "rows": n_orders,
            "date": "order_date",
            "sorts": {
                "sort_date_partner": "order_date, partner_id, entity_id",
                "sort_partner_date": "partner_id, order_date, entity_id",
            },
            "select": f"""
                {date_of(n_orders)} AS order_date,
                {partner} AS partner_id,
                (1000000000 + i)::BIGINT AS entity_id,
                (hash(i * 13) % 20000000)::BIGINT AS customer_id,
                (1 + hash(i * 17) % 1500000)::INTEGER AS product_id,
                ((1 + floor(3000 * pow((hash(i * 31 + 1) % 1000000) / 1000000.0, 2.5)))::INTEGER * 10 + hash(i * 3) % 10)::INTEGER AS shop_id,
                {pick("i", COUNTRIES, 19)} AS country,
                {pick("i", CHANNELS, 23)} AS channel,
                {pick("i", STATUSES, 29)} AS status,
                {pick("i", CURRENCIES, 37)} AS currency,
                (1 + hash(i * 41) % 5)::INTEGER AS qty,
                ((hash(i * 43) % 50000) / 100.0)::DECIMAL(18,2) AS net_sales,
                ((hash(i * 43) % 50000) / 100.0 * 1.25)::DECIMAL(18,2) AS gross_sales,
                ((hash(i * 43) % 50000) / 100.0 * 0.25)::DECIMAL(18,2) AS tax,
                ((hash(i * 47) % 5000) / 100.0)::DECIMAL(18,2) AS discount,
                ((hash(i * 43) % 50000) / 100.0 * 0.6)::DECIMAL(18,2) AS cost,
                ((hash(i * 53) % 3000) / 100.0)::DECIMAL(18,2) AS shipping,
                ((hash(i * 59) % 100000) / 100000.0)::DOUBLE AS margin,
                ({date_of(n_orders)})::TIMESTAMP + to_seconds(hash(i * 61) % 86400) AS created_at,
                ('ORD-' || to_hex(hash(i)))::VARCHAR AS order_ref,
                CASE WHEN hash(i * 67) % 10 = 0 THEN 'V' || (hash(i * 71) % 500) ELSE NULL END AS voucher_code,
                ['XS','S','M','L','XL','XXL'][1 + (hash(i * 73) % 6)::INTEGER] AS size_label,
                (hash(i * 79) % 20 = 0) AS return_flag
            """,
        },
        "fct_stock": {
            "rows": n_stock,
            "date": "snapshot_date",
            "sorts": {
                "sort_date_partner": "snapshot_date, partner_id, product_id",
                "sort_partner_date": "partner_id, snapshot_date, product_id",
            },
            "select": f"""
                {date_of(n_stock)} AS snapshot_date,
                {partner} AS partner_id,
                (1 + hash(i * 83) % 1500000)::INTEGER AS product_id,
                (1 + hash(i * 89) % 12)::INTEGER AS size_id,
                (hash(i * 97) % 400)::INTEGER AS qty_on_hand,
                (hash(i * 101) % 40)::INTEGER AS qty_reserved,
                ((hash(i * 103) % 400) * (hash(i * 107) % 30000) / 100.0)::DECIMAL(18,2) AS stock_value,
                ((hash(i * 109) % 30000) / 100.0)::DECIMAL(18,2) AS unit_cost,
                {pick("i", COUNTRIES, 113)} AS warehouse_country
            """,
        },
        "fct_ads": {
            "rows": n_ads,
            "date": "ad_date",
            "sorts": {
                "sort_date_partner": "ad_date, partner_id, campaign_id",
                "sort_partner_date": "partner_id, ad_date, campaign_id",
            },
            "select": f"""
                {date_of(n_ads)} AS ad_date,
                {partner} AS partner_id,
                (1 + hash(i * 127) % 80000)::INTEGER AS campaign_id,
                {pick("i", ["search", "social", "display", "shopping", "video"], 131)} AS ad_channel,
                (hash(i * 137) % 5000)::INTEGER AS impressions,
                (hash(i * 139) % 300)::INTEGER AS clicks,
                ((hash(i * 149) % 100000) / 100.0)::DECIMAL(18,2) AS spend
            """,
        },
        "dim_products": {
            "rows": 1_500_000,
            "date": None,
            "sorts": {},
            "select": f"""
                (i + 1)::INTEGER AS product_id,
                ('P' || (i + 1) || '-' || to_hex(hash(i)))::VARCHAR AS product_name,
                {pick("i", ["Acme", "Borea", "Cirrus", "Delta", "Ember", "Fjord", "Gale", "Halo", "Iris", "Juno"], 151)} AS brand,
                {pick("i", ["shoes", "coats", "dresses", "bags", "jeans", "tops", "knit", "sport"], 157)} AS category,
                ((hash(i * 163) % 90000) / 100.0)::DECIMAL(18,2) AS list_price
            """,
        },
        "dim_partners": {
            "rows": 3000,
            "date": None,
            "sorts": {},
            "select": """
                (i + 1)::INTEGER AS partner_id,
                ('Partner ' || (i + 1))::VARCHAR AS partner_name,
                ['DK','SE','NO','DE','FI'][1 + (hash(i) % 5)::INTEGER] AS home_country
            """,
        },
        "dim_dates": {
            "rows": DAYS,
            "date": None,
            "sorts": {},
            "select": f"""
                DATE '{START}' + i::INTEGER AS date_day,
                strftime(DATE '{START}' + i::INTEGER, '%Y-%m') AS year_month,
                date_trunc('week', DATE '{START}' + i::INTEGER)::DATE AS week_start,
                year(DATE '{START}' + i::INTEGER)::INTEGER AS year
            """,
        },
    }


QUERIES: list[tuple[str, str]] = [
    (
        "kpi_month",
        "select sum(net_sales), sum(gross_sales), sum(qty), count(*), count(distinct customer_id) from marts.fct_orders where order_date between '2026-11-01' and '2026-11-30'",
    ),
    (
        "weeks_via_dim",
        "select d.week_start, sum(o.net_sales), count(*) from marts.fct_orders o join marts.dim_dates d on d.date_day = o.order_date where d.year_month in ('2026-09','2026-10','2026-11') group by 1 order by 1",
    ),
    (
        "country_quarter",
        "select country, sum(net_sales), sum(cost), count(*) from marts.fct_orders where order_date between '2026-09-01' and '2026-11-30' group by 1 order by 2 desc, 1 limit 10",
    ),
    (
        "partners_quarter",
        "select p.partner_name, sum(o.net_sales), count(*) from marts.fct_orders o join marts.dim_partners p on p.partner_id = o.partner_id where o.order_date between '2026-09-01' and '2026-11-30' group by 1 order by 2 desc, 1 limit 20",
    ),
    (
        "products_month",
        "select pr.product_id, pr.brand, sum(o.net_sales), sum(o.qty) from marts.fct_orders o join marts.dim_products pr on pr.product_id = o.product_id where o.order_date between '2026-11-01' and '2026-11-30' group by 1, 2 order by 3 desc, 1 limit 20",
    ),
    (
        "customers_90d",
        "select channel, count(distinct customer_id), count(*) from marts.fct_orders where order_date >= '2026-09-01' group by 1 order by 1",
    ),
    (
        "year_on_year",
        "select sum(case when order_date >= '2026-11-01' then net_sales end), sum(case when order_date < '2026-01-01' then net_sales end) from marts.fct_orders where order_date between '2026-11-01' and '2026-11-30' or order_date between '2025-11-01' and '2025-11-30'",
    ),
    (
        "stock_latest",
        "select partner_id, sum(stock_value), sum(qty_on_hand) from marts.fct_stock where snapshot_date = (select max(snapshot_date) from marts.fct_stock) group by 1 order by 2 desc, 1 limit 50",
    ),
    (
        "stock_trend",
        "select snapshot_date, sum(stock_value), sum(qty_on_hand) from marts.fct_stock where snapshot_date >= '2026-10-01' group by 1 order by 1",
    ),
    (
        "ads_month",
        "select ad_date, sum(spend), sum(clicks), sum(impressions) from marts.fct_ads where ad_date between '2026-11-01' and '2026-11-30' group by 1 order by 1",
    ),
    (
        "partner_week",
        "select status, count(*), sum(net_sales) from marts.fct_orders where partner_id = 17 and order_date between '2026-11-10' and '2026-11-16' group by 1 order by 1",
    ),
    (
        "monthly_all_time",
        "select date_trunc('month', order_date) as m, sum(net_sales), sum(tax), count(*) from marts.fct_orders group by 1 order by 1",
    ),
    (
        "roas_month",
        "with a as (select ad_date as d, partner_id, sum(spend) as sp from marts.fct_ads where ad_date between '2026-11-01' and '2026-11-30' group by 1, 2), r as (select order_date as d, partner_id, sum(net_sales) as ns from marts.fct_orders where order_date between '2026-11-01' and '2026-11-30' group by 1, 2) select sum(r.ns), sum(a.sp), count(*) from r join a using (d, partner_id)",
    ),
]

# option -> how it is served. kind: views | native | memory. layout: the Parquet folder.
OPTIONS: dict[str, dict] = {
    "views_base": {
        "kind": "views",
        "layout": "base",
        "note": "today: views over date-ordered Parquet, default settings",
    },
    "views_nofilecache": {
        "kind": "views",
        "threads": (4,),
        "layout": "base",
        "settings": {"enable_external_file_cache": "false"},
        "note": "external file cache off",
    },
    "views_metacache": {
        "kind": "views",
        "threads": (4,),
        "layout": "base",
        "settings": {"parquet_metadata_cache": "true"},
        "note": "Parquet metadata cache on (anfra cannot set it today)",
    },
    "views_sort_dp": {
        "kind": "views",
        "layout": "sort_date_partner",
        "note": "sorted by date, partner",
    },
    "views_sort_pd": {
        "kind": "views",
        "threads": (4,),
        "layout": "sort_partner_date",
        "note": "sorted by partner, date",
    },
    "views_rg30k": {
        "kind": "views",
        "threads": (4,),
        "layout": "rg30k",
        "note": "row groups of 30,720 rows",
    },
    "views_rg1m": {
        "kind": "views",
        "threads": (4,),
        "layout": "rg1m",
        "note": "row groups of 1,000,000 rows",
    },
    "views_plain": {
        "kind": "views",
        "threads": (4,),
        "layout": "base",
        "serve": "views_plain",
        "note": "views without the field-id schema map",
    },
    "views_snappy": {
        "kind": "views",
        "threads": (4,),
        "layout": "snappy",
        "note": "Parquet compressed with snappy, not zstd",
    },
    "native_base": {
        "kind": "native",
        "layout": "base",
        "note": "native tables in the serve file, date order",
    },
    "native_sort_dp": {
        "kind": "native",
        "layout": "sort_date_partner",
        "note": "native tables, sorted by date, partner",
    },
    "memory_base": {
        "kind": "memory",
        "layout": "base",
        "note": "views file, tables copied into memory at process start",
    },
}
THREADS = (4, 8)


def peak_rss_mb() -> float:
    """This process's own peak resident set (VmHWM), not its parent's."""
    for line in Path("/proc/self/status").read_text().splitlines():
        if line.startswith("VmHWM:"):
            return int(line.split()[1]) / 1024
    return 0.0


def load() -> float:
    return float(Path("/proc/loadavg").read_text().split()[0])


def field_ids(columns: list[str]) -> str:
    return (
        "{"
        + ", ".join(f"{name}: {index + 1}" for index, name in enumerate(columns))
        + "}"
    )


def parquet_files(folder: Path) -> list[Path]:
    return sorted(
        folder.glob("*.parquet"),
        key=lambda path: (
            int(path.stem.split("_")[-1]) if path.stem.split("_")[-1].isdigit() else 0
        ),
    ) or sorted(folder.rglob("*.parquet"))


def connect(
    memory_limit: str = "20GB",
    threads: int = 8,
    path: str = ":memory:",
    read_only: bool = False,
) -> duckdb.DuckDBPyConnection:
    return duckdb.connect(
        path,
        read_only=read_only,
        config={
            "threads": threads,
            "memory_limit": memory_limit,
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
        },
    )


def copy_to(
    connection,
    select: str,
    target: Path,
    columns: list[str],
    row_group: int = 122880,
    compression: str = "zstd",
) -> None:
    if target.exists():
        shutil.rmtree(target)
    connection.execute(
        f"copy ({select}) to '{target}' (format parquet, compression {compression}, row_group_size {row_group}, "
        f"file_size_bytes '128MB', field_ids {field_ids(columns)})"
    )


def du(path: Path) -> int:
    if path.is_file():
        return path.stat().st_size
    return sum(item.stat().st_size for item in path.rglob("*") if item.is_file())


def cmd_gen(options) -> None:
    root = Path(options.root)
    base = root / "parquet" / "base"
    base.mkdir(parents=True, exist_ok=True)
    connection = connect(threads=options.gen_threads)
    connection.execute(f"set temp_directory = '{root / 'tmp'}'")
    for name, spec in marts(options.orders).items():
        started = time.perf_counter()
        select = f"select {spec['select']} from range({spec['rows']}) t(i)"
        columns = [
            row[0] for row in connection.execute(f"describe {select}").fetchall()
        ]
        copy_to(connection, select, base / name, columns)
        print(
            f"gen {name}: {spec['rows']:,} rows, {du(base / name) / 1e6:,.0f} MB, {time.perf_counter() - started:.0f} s, load {load():.1f}",
            flush=True,
        )
    check_order(connection, base)


def check_order(connection, base: Path) -> None:
    """The facts are in date order, file by file: no file's range starts before the last one's ends."""
    for name, spec in marts(1).items():
        column = spec["date"]
        if not column:
            continue
        rows = connection.execute(
            f"select file_name, min(stats_min_value), max(stats_max_value) from parquet_metadata('{base / name}/*.parquet') "
            f"where path_in_schema = '{column}' group by 1 order by 2, 1"
        ).fetchall()
        overlaps = sum(
            1
            for before, after in itertools.pairwise(rows)
            if str(after[1]) < str(before[2])
        )
        print(
            f"order {name}: {len(rows)} files, {overlaps} overlaps in date range",
            flush=True,
        )


def cmd_layouts(options) -> None:
    root = Path(options.root)
    base = root / "parquet" / "base"
    connection = connect(threads=options.gen_threads)
    connection.execute(f"set temp_directory = '{root / 'tmp'}'")
    for layout, order_key, row_group, compression in (
        ("sort_date_partner", "sort_date_partner", 122880, "zstd"),
        ("sort_partner_date", "sort_partner_date", 122880, "zstd"),
        ("rg30k", None, 30720, "zstd"),
        ("rg1m", None, 1_000_000, "zstd"),
        ("snappy", None, 122880, "snappy"),
    ):
        target_root = root / "parquet" / layout
        target_root.mkdir(parents=True, exist_ok=True)
        for name, spec in marts(options.orders).items():
            source = f"read_parquet('{base / name}/*.parquet')"
            if spec["date"] is None:
                continue  # dimensions stay as they are: linked below
            columns = [
                row[0]
                for row in connection.execute(
                    f"describe select * from {source}"
                ).fetchall()
            ]
            started = time.perf_counter()
            order = f" order by {spec['sorts'][order_key]}" if order_key else ""
            copy_to(
                connection,
                f"select * from {source}{order}",
                target_root / name,
                columns,
                row_group,
                compression,
            )
            print(
                f"layout {layout}/{name}: {du(target_root / name) / 1e6:,.0f} MB, {time.perf_counter() - started:.0f} s",
                flush=True,
            )
        for name, spec in marts(options.orders).items():
            if spec["date"] is None and not (target_root / name).exists():
                shutil.copytree(base / name, target_root / name)


def view_body(connection, files: list[Path], mapped: bool = True) -> str:
    """The serving view's body, the way publish writes it: columns mapped by field id."""
    paths = ", ".join("'" + str(path).replace("'", "''") + "'" for path in files)
    columns = connection.execute(
        f"describe select * from read_parquet([{paths}])"
    ).fetchall()
    entries = ", ".join(
        f"{index + 1}: {{name: '{name}', type: '{kind}', default_value: NULL}}"
        for index, (name, kind, *_rest) in enumerate(columns)
    )
    names = ", ".join(f'"{name}"' for name, *_rest in columns)
    if not mapped:
        return f"select {names} from read_parquet([{paths}])"
    return f"select {names} from read_parquet([{paths}], schema = map {{{entries}}})"


def build_views(path: Path, folder: Path, mapped: bool = True) -> float:
    if path.exists():
        path.unlink()
    started = time.perf_counter()
    connection = connect(path=str(path))
    connection.execute(f"create schema {SCHEMA}")
    for table in sorted(folder.iterdir()):
        files = parquet_files(table)
        connection.execute(
            f"create view {SCHEMA}.{table.name} as {view_body(connection, files, mapped)}"
        )
    connection.close()
    return time.perf_counter() - started


def build_native(path: Path, folder: Path, threads: int) -> float:
    if path.exists():
        path.unlink()
    started = time.perf_counter()
    connection = connect(path=str(path), threads=threads)
    connection.execute(f"create schema {SCHEMA}")
    for table in sorted(folder.iterdir()):
        files = parquet_files(table)
        paths = ", ".join(f"'{file}'" for file in files)
        connection.execute(
            f"create table {SCHEMA}.{table.name} as select * from read_parquet([{paths}])"
        )
    connection.execute("checkpoint")
    connection.close()
    return time.perf_counter() - started


def cmd_serve(options) -> None:
    root = Path(options.root)
    serve = root / "serve"
    serve.mkdir(parents=True, exist_ok=True)
    sizes: dict[str, dict] = {}
    build_views(serve / "views_plain.duckdb", root / "parquet" / "base", False)
    for layout in (
        "base",
        "sort_date_partner",
        "sort_partner_date",
        "rg30k",
        "rg1m",
        "snappy",
    ):
        seconds = build_views(
            serve / f"views_{layout}.duckdb", root / "parquet" / layout
        )
        sizes[f"views_{layout}"] = {
            "build_s": round(seconds, 3),
            "file_mb": round(du(serve / f"views_{layout}.duckdb") / 1e6, 2),
            "parquet_mb": round(du(root / "parquet" / layout) / 1e6, 1),
        }
        print(
            f"serve views_{layout}: {seconds:.2f} s, file {sizes[f'views_{layout}']['file_mb']} MB over {sizes[f'views_{layout}']['parquet_mb']} MB of Parquet",
            flush=True,
        )
    for layout in ("base", "sort_date_partner"):
        for threads in (4, 8):
            seconds = build_native(
                serve / f"native_{layout}.duckdb", root / "parquet" / layout, threads
            )
            key = f"native_{layout}_t{threads}"
            sizes[key] = {
                "build_s": round(seconds, 2),
                "file_mb": round(du(serve / f"native_{layout}.duckdb") / 1e6, 1),
                "parquet_mb": round(du(root / "parquet" / layout) / 1e6, 1),
                "load": load(),
            }
            print(
                f"serve native_{layout} at {threads} threads: {seconds:.1f} s, file {sizes[key]['file_mb']} MB, load {load():.1f}",
                flush=True,
            )
    (root / "serve_sizes.json").write_text(json.dumps(sizes, indent=1))


def serve_name(spec: dict) -> str:
    return spec.get("serve") or f"views_{spec['layout']}"


def option_paths(root: Path, name: str) -> list[Path]:
    spec = OPTIONS[name]
    if spec["kind"] == "native":
        return [root / "serve" / f"native_{spec['layout']}.duckdb"]
    folder = root / "parquet" / spec["layout"]
    return [
        root / "serve" / f"{serve_name(spec)}.duckdb",
        *sorted(folder.rglob("*.parquet")),
    ]


def evict(paths: list[Path]) -> None:
    os.sync()
    for path in paths:
        descriptor = os.open(path, os.O_RDONLY)
        try:
            os.posix_fadvise(descriptor, 0, 0, os.POSIX_FADV_DONTNEED)
        finally:
            os.close(descriptor)


def digest(rows: list) -> str:
    return hashlib.md5(repr(rows).encode()).hexdigest()


def cmd_child(options) -> None:
    root = Path(options.root)
    spec = OPTIONS[options.option]
    load_before = load()
    started = time.perf_counter()
    if spec["kind"] == "memory":
        connection = connect(threads=options.threads)
        serve = root / "serve" / f"{serve_name(spec)}.duckdb"
        connection.execute(f"attach '{serve}' as v (read_only)")
        connection.execute(f"create schema {SCHEMA}")
        for (table,) in connection.execute(
            "select view_name from duckdb_views() where schema_name = 'marts' and database_name = 'v' order by 1"
        ).fetchall():
            connection.execute(
                f"create table {SCHEMA}.{table} as select * from v.{SCHEMA}.{table}"
            )
        connection.execute("detach v")
    else:
        file = (
            root
            / "serve"
            / (
                f"native_{spec['layout']}.duckdb"
                if spec["kind"] == "native"
                else f"{serve_name(spec)}.duckdb"
            )
        )
        connection = connect(threads=options.threads, path=str(file), read_only=True)
    for key, value in spec.get("settings", {}).items():
        connection.execute(f"set {key} = {value}")
    start_s = time.perf_counter() - started
    passes = []
    cpu_passes = []
    digests = {}
    for _pass in range(options.passes):
        times = {}
        cpus = {}
        for name, sql in QUERIES:
            began = time.perf_counter()
            cpu_began = time.process_time()
            rows = connection.execute(sql).fetchall()
            times[name] = (time.perf_counter() - began) * 1000
            cpus[name] = (time.process_time() - cpu_began) * 1000
            digests[name] = digest(rows)
        passes.append(times)
        cpu_passes.append(cpus)
    memory = connection.execute(
        "select coalesce(sum(memory_usage_bytes), 0) from duckdb_memory()"
    ).fetchone()[0]
    print(
        json.dumps(
            {
                "option": options.option,
                "threads": options.threads,
                "start_s": start_s,
                "passes": passes,
                "cpu_passes": cpu_passes,
                "start_cpu_s": time.process_time(),
                "digests": digests,
                "rss_mb": peak_rss_mb(),
                "duckdb_memory_mb": memory / 1e6,
                "load_before": load_before,
                "load_after": load(),
            }
        )
    )


def run_child(root: Path, option: str, threads: int, passes: int, cold: bool) -> dict:
    if cold:
        evict(option_paths(root, option))
    process = subprocess.run(
        [
            sys.executable,
            __file__,
            "child",
            "--root",
            str(root),
            "--option",
            option,
            "--threads",
            str(threads),
            "--passes",
            str(passes),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if process.returncode:
        raise RuntimeError(f"{option} t{threads}: {process.stderr[-1500:]}")
    return json.loads(process.stdout.strip().splitlines()[-1])


def cmd_run(options) -> None:
    root = Path(options.root)
    named = options.options.split(",") if options.options else list(OPTIONS)
    plan = [
        (option, threads)
        for option in named
        for threads in OPTIONS[option].get("threads", THREADS)
    ]
    results = []
    random.seed(options.seed)
    for round_index in range(options.rounds):
        random.shuffle(plan)
        for option, threads in plan:
            result = run_child(root, option, threads, options.passes, cold=True)
            result["round"] = round_index
            results.append(result)
            first = sum(result["passes"][0].values())
            warm = sum(
                statistics.median(p[name] for p in result["passes"][1:])
                for name, _ in QUERIES
            )
            print(
                f"round {round_index} {option} t{threads}: first {first:7.0f} ms, warm {warm:6.0f} ms, start {result['start_s']:.1f} s, rss {result['rss_mb']:.0f} MB, load {result['load_before']:.1f}->{result['load_after']:.1f}",
                flush=True,
            )
            Path(options.out).write_text(json.dumps(results))
    report(results)


def report(results: list[dict]) -> int:
    reference: dict[str, str] = {}
    wrong = 0
    for result in results:
        for name, value in result["digests"].items():
            if reference.setdefault(name, value) != value:
                wrong += 1
                print(
                    f"ANSWER DIFFERS: {name} in {result['option']} t{result['threads']}"
                )
    print(
        f"answers: {len(reference)} queries, {wrong} differing results over {len(results)} runs"
    )
    print(
        f"{'option':20} {'thr':>3} {'cold ms':>8} {'warm ms':>8} {'cpu warm':>8} {'start s':>8} {'rss MB':>7} {'duckdb MB':>9} {'load':>9} {'n':>3}"
    )
    keys = sorted(
        {(r["option"], r["threads"]) for r in results},
        key=lambda key: (list(OPTIONS).index(key[0]), key[1]),
    )
    for option, threads in keys:
        group = [
            r for r in results if r["option"] == option and r["threads"] == threads
        ]
        cold = statistics.median(sum(r["passes"][0].values()) for r in group)
        warm = statistics.median(
            sum(
                statistics.median(p[name] for p in r["passes"][1:])
                for name, _ in QUERIES
            )
            for r in group
        )
        cpu = (
            statistics.median(
                sum(
                    statistics.median(p[name] for p in r["cpu_passes"][1:])
                    for name, _ in QUERIES
                )
                for r in group
                if "cpu_passes" in r
            )
            if any("cpu_passes" in r for r in group)
            else 0
        )
        start = statistics.median(r["start_s"] for r in group)
        rss = statistics.median(r["rss_mb"] for r in group)
        mem = statistics.median(r["duckdb_memory_mb"] for r in group)
        low = min(r["load_before"] for r in group)
        high = max(r["load_after"] for r in group)
        print(
            f"{option:20} {threads:>3} {cold:>8.0f} {warm:>8.0f} {cpu:>8.0f} {start:>8.1f} {rss:>7.0f} {mem:>9.0f} {low:>4.1f}-{high:<4.1f} {len(group):>3}"
        )
    return 1 if wrong else 0


def cmd_report(options) -> None:
    sys.exit(report(json.loads(Path(options.out).read_text())))


def cmd_knobs(options) -> None:
    connection = connect()
    for setting in (
        "enable_object_cache",
        "enable_external_file_cache",
        "parquet_metadata_cache",
        "prefetch_all_parquet_files",
    ):
        try:
            value = connection.execute(
                f"select value, description from duckdb_settings() where name = '{setting}'"
            ).fetchone()
            print(f"{setting}: {value}")
        except Exception as error:
            print(f"{setting}: {error}")
    print("duckdb", duckdb.__version__)


def cmd_clean(options) -> None:
    shutil.rmtree(options.root, ignore_errors=True)


def cmd_all(options) -> None:
    cmd_knobs(options)
    cmd_gen(options)
    cmd_layouts(options)
    cmd_serve(options)
    cmd_run(options)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "step",
        choices=[
            "all",
            "gen",
            "layouts",
            "serve",
            "run",
            "report",
            "child",
            "clean",
            "knobs",
        ],
    )
    parser.add_argument("--root", required=True)
    parser.add_argument("--orders", type=int, default=50_000_000)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--passes", type=int, default=6)
    parser.add_argument("--gen-threads", type=int, default=6)
    parser.add_argument("--options", default="")
    parser.add_argument("--option", default="views_base")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--out", default="results.json")
    options = parser.parse_args()
    {
        "all": cmd_all,
        "gen": cmd_gen,
        "layouts": cmd_layouts,
        "serve": cmd_serve,
        "run": cmd_run,
        "report": cmd_report,
        "child": cmd_child,
        "clean": cmd_clean,
        "knobs": cmd_knobs,
    }[options.step](options)


if __name__ == "__main__":
    main()
