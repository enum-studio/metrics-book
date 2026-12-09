# ruff: noqa: E501  (probe SQL reads better on one line)
"""Interleaved build and query benchmark: today's Parquet marts against DuckLake.

Variants, all on the e-commerce example at its sample scale:
  external   dbt-duckdb `external` marts, as the duckdb warehouse builds today
  lake_full  every mart a DuckLake table (Postgres catalog, data on local disk)
  lake_incr  as lake_full, but the daily stock snapshot mart is incremental
             (delete+insert on its key, look-back of 3 days); a second run
             measures the incremental refresh

Run from the repository root with the checkout's environment:
  uv run python stack/probe/ducklake/bench.py --scratch DIR --pg-port PORT --repeats 5
The Postgres catalog server is started by the caller (see probe.md).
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
REPO = HERE.parents[2]
sys.path.insert(0, str(HERE))

from lake import connect, conninfo, freeze, reset_catalog  # noqa: E402

from metrics_book.dbt_profile import DUCKDB_MEMORY_LIMIT, THREADS  # noqa: E402
from metrics_book.dbt_rules.harness import dev_harness  # noqa: E402

MATERIALIZED = (
    "materialized: \"{{ 'external' if target.type == 'duckdb' else 'table' }}\""
)
SNAPSHOTS_SQL = "transform/models/templates/ecommerce/base_packages/inventory_base/marts/fct_inventory_base__stock_snapshots.sql"
BIG = ("fct_inventory_base__stock_snapshots", "fct_ecommerce_high_level__variant_days")
WINDOWS = {
    "19 days": ("2026-06-01", "2026-06-19"),
    "quarter": ("2026-04-01", "2026-06-30"),
    "year": ("2025-07-01", "2026-06-30"),
}


def project_copy(scratch: Path, name: str, lake: bool, incremental: bool) -> Path:
    target = scratch / name
    if target.exists():
        return target
    shutil.copytree(
        REPO / "examples/ecommerce",
        target,
        ignore=shutil.ignore_patterns(".git", "dbt_packages", ".venv", "node_modules"),
    )
    if lake:
        for yml in (target / "transform/models").rglob("marts/marts.yml"):
            text = yml.read_text()
            text = text.replace(MATERIALIZED, "materialized: table\n    database: lake")
            yml.write_text(text)
    if incremental:
        sql = target / SNAPSHOTS_SQL.removeprefix("")
        text = sql.read_text()
        text = (
            "{{ config(materialized='incremental', incremental_strategy='delete+insert', "
            "unique_key='stock_snapshot_sk', on_schema_change='fail') }}\n" + text
        )
        text = text.replace(
            'select * from {{ ref("stg_inventory_base__inventory_snapshots") }}',
            'select * from {{ ref("stg_inventory_base__inventory_snapshots") }}\n'
            "        {% if is_incremental() %}\n"
            "        where stock_snapshot_date >= (\n"
            "            select max(stock_snapshot_date) - interval 3 day from {{ this }}\n"
            "        )\n"
            "        {% endif %}",
        )
        sql.write_text(text)
        # A unit test of an incremental model names the flag (dbt refuses otherwise).
        yml = sql.parent / "marts.yml"
        yml.write_text(
            yml.read_text().replace(
                "    model: fct_inventory_base__stock_snapshots\n",
                "    model: fct_inventory_base__stock_snapshots\n"
                "    overrides: { macros: { is_incremental: false } }\n",
            )
        )
    return target


def lake_target(db: Path, port: int, data_path: Path) -> dict:
    return {
        "type": "duckdb",
        "path": str(db),
        "threads": THREADS,
        "extensions": ["ducklake", "postgres"],
        "settings": {"memory_limit": DUCKDB_MEMORY_LIMIT},
        "attach": [
            {
                "path": f"ducklake:postgres:{conninfo(port, 'lake')}",
                "alias": "lake",
                "options": {"data_path": str(data_path) + "/"},
            }
        ],
    }


def load_average() -> str:
    return "/".join(f"{x:.1f}" for x in os.getloadavg())


def marts_seconds(target: Path) -> float:
    """Seconds dbt spent running the models in a marts/ folder."""
    nodes = json.loads((target / "manifest.json").read_text())["nodes"]
    results = json.loads((target / "run_results.json").read_text())["results"]
    return sum(
        r["execution_time"]
        for r in results
        if "/marts/" in nodes.get(r["unique_id"], {}).get("original_file_path", "")
    )


def build_loaded_catalog(scratch: Path, project: Path) -> Path:
    loaded = scratch / "loaded.duckdb"
    if loaded.exists():
        return loaded
    with dev_harness(project / "transform", state=scratch / "state-loaded") as harness:
        harness.load_sample_rows()
        harness.dbt("parse")
        manifest = json.loads((harness.target / "manifest.json").read_text())
        harness.create_empty_sources(manifest)
        harness.dbt("seed", "--exclude", "package:dbt_project_evaluator")
        shutil.copyfile(harness.database, loaded)
    return loaded


def dbt_run(harness) -> tuple[float, float]:
    started = time.monotonic()
    harness.dbt("run", "--exclude", "package:dbt_project_evaluator")
    total = time.monotonic() - started
    return total, marts_seconds(harness.target)


def du(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def pg_size(port: int) -> int:
    con = connect()
    con.execute(f"attach '{conninfo(port, 'lake')}' as pg (type postgres, read_only)")
    return con.execute(
        "select * from postgres_query('pg', 'select pg_total_relation_size(''public.ducklake_data_file'') "
        "+ pg_total_relation_size(''public.ducklake_file_column_stats'') "
        "+ pg_total_relation_size(''public.ducklake_snapshot'')')"
    ).fetchone()[0]


def queries() -> dict[str, str]:
    out = {}
    for label, (a, b) in WINDOWS.items():
        out[f"snapshots {label}"] = (
            "select sum(s.units_on_hand), sum(s.stock_value_at_cost_excl_vat_eur) "
            "from {m}.fct_inventory_base__stock_snapshots s "
            "join {m}.dim_ecommerce_high_level__dates d on s.stock_snapshot_date = d.calendar_date "
            f"where d.calendar_date between date '{a}' and date '{b}'"
        )
        out[f"variant_days {label}"] = (
            "select sum(f.units_on_hand), sum(f.units_sold) "
            "from {m}.fct_ecommerce_high_level__variant_days f "
            "join {m}.dim_ecommerce_high_level__dates d on f.calendar_date = d.calendar_date "
            f"where d.calendar_date between date '{a}' and date '{b}'"
        )
    return out


def time_queries(con: duckdb.DuckDBPyConnection, schema: str) -> dict[str, float]:
    result = {}
    for name, template in queries().items():
        sql = template.replace("{m}.", schema)
        con.execute(sql).fetchall()  # warm up
        times = []
        for _ in range(3):
            t = time.perf_counter()
            con.execute(sql).fetchall()
            times.append((time.perf_counter() - t) * 1000)
        result[name] = statistics.median(times)
    return result


def external_publish_and_queries(marts: Path, serve: Path) -> tuple[float, dict]:
    started = time.monotonic()
    if serve.exists():
        serve.unlink()
    con = duckdb.connect(str(serve))
    con.execute("create schema marts")
    for parquet in sorted(marts.glob("*.parquet")):
        con.execute(
            f"create view marts.{parquet.stem} as select * from read_parquet('{parquet}')"
        )
    con.close()
    publish = time.monotonic() - started
    con = duckdb.connect(str(serve), read_only=True)
    return publish, time_queries(con, "marts.")


def lake_publish_and_queries(
    port: int, out: Path, data_path: Path
) -> tuple[float, dict, int]:
    con = connect()
    con.execute(
        f"attach 'ducklake:postgres:{conninfo(port, 'lake')}' as lake (data_path '{data_path}/', read_only)"
    )
    snapshot = con.execute("select max(snapshot_id) from lake.snapshots()").fetchone()[
        0
    ]
    con.close()
    started = time.monotonic()
    freeze(port, "lake", snapshot, out)
    publish = time.monotonic() - started
    con = connect()
    con.execute(f"attach 'ducklake:{out}' as marts_lake (read_only)")
    con.execute("use marts_lake.marts")
    return publish, time_queries(con, ""), snapshot


def export_marts(port: int, data_path: Path, folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    con = connect()
    con.execute(
        f"attach 'ducklake:postgres:{conninfo(port, 'lake')}' as lake (data_path '{data_path}/', read_only)"
    )
    for (name,) in con.execute(
        "select table_name from duckdb_tables() where database_name = 'lake' and schema_name = 'marts'"
    ).fetchall():
        con.execute(
            f"copy (select * from lake.marts.{name}) to '{folder / (name + '.parquet')}' (format parquet)"
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--pg-port", type=int, required=True)
    parser.add_argument("--repeats", type=int, default=5)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    scratch: Path = args.scratch
    scratch.mkdir(parents=True, exist_ok=True)

    ext = project_copy(scratch, "ecom_ext", lake=False, incremental=False)
    full = project_copy(scratch, "ecom_lake_full", lake=True, incremental=False)
    incr = project_copy(scratch, "ecom_lake_incr", lake=True, incremental=True)
    loaded = build_loaded_catalog(scratch, ext)
    rows: list[dict] = []

    def record(**fields) -> None:
        fields["load_avg_1_5_15"] = load_average()
        rows.append(fields)
        args.out.write_text(json.dumps(rows, indent=1))
        print(json.dumps(fields), flush=True)

    for repeat in range(args.repeats):
        # external: today's path.
        state = scratch / f"state-ext-{repeat}"
        shutil.rmtree(state, ignore_errors=True)
        load = load_average()
        with dev_harness(ext / "transform", state=state, catalog=loaded) as harness:
            total, marts = dbt_run(harness)
            folder = Path(harness.env["MB_RUN_MARTS_DIR"])
            publish, q = external_publish_and_queries(
                folder, scratch / f"serve-ext-{repeat}.duckdb"
            )
            if repeat == 0:
                keep = scratch / "marts-external"
                shutil.rmtree(keep, ignore_errors=True)
                shutil.copytree(folder, keep)
            record(
                variant="external",
                repeat=repeat,
                run=1,
                build_s=round(total, 1),
                marts_s=round(marts, 1),
                publish_s=round(publish, 2),
                size_bytes=du(folder),
                queries_ms=q,
                load_before=load,
            )
        shutil.rmtree(state, ignore_errors=True)
        if (scratch / f"serve-ext-{repeat}.duckdb").exists():
            (scratch / f"serve-ext-{repeat}.duckdb").unlink()

        for name, project in (("lake_full", full), ("lake_incr", incr)):
            reset_catalog(args.pg_port, "lake")
            data = scratch / f"data-{name}-{repeat}"
            shutil.rmtree(data, ignore_errors=True)
            data.mkdir(parents=True)
            setup = connect()
            setup.execute(
                f"attach 'ducklake:postgres:{conninfo(args.pg_port, 'lake')}' as lake (data_path '{data}/')"
            )
            # DuckLake writes snappy unless told; the marts are zstd today.
            setup.execute("call lake.set_option('parquet_compression', 'zstd')")
            setup.close()
            state = scratch / f"state-{name}-{repeat}"
            shutil.rmtree(state, ignore_errors=True)
            target = lake_target(state / "build.duckdb", args.pg_port, data)
            load = load_average()
            with dev_harness(
                project / "transform", target, state=state, catalog=loaded
            ) as harness:
                total, marts = dbt_run(harness)
                run1 = dict(build_s=round(total, 1), marts_s=round(marts, 1))
                publish, q, snapshot = lake_publish_and_queries(
                    args.pg_port, scratch / f"serve-{name}-{repeat}.ducklake", data
                )
                size = du(data)
                record(
                    variant=name,
                    repeat=repeat,
                    run=1,
                    **run1,
                    publish_s=round(publish, 2),
                    size_bytes=size,
                    catalog_pg_bytes=pg_size(args.pg_port),
                    queries_ms=q,
                    snapshot=snapshot,
                    load_before=load,
                )
                if repeat == 0:
                    folder = scratch / f"marts-{name}"
                    shutil.rmtree(folder, ignore_errors=True)
                    export_marts(args.pg_port, data, folder)
                load = load_average()
                total, marts = dbt_run(harness)
                publish, q, snapshot = lake_publish_and_queries(
                    args.pg_port, scratch / f"serve-{name}-{repeat}-2.ducklake", data
                )
                record(
                    variant=name,
                    repeat=repeat,
                    run=2,
                    build_s=round(total, 1),
                    marts_s=round(marts, 1),
                    publish_s=round(publish, 2),
                    size_bytes=du(data),
                    catalog_pg_bytes=pg_size(args.pg_port),
                    queries_ms=q,
                    snapshot=snapshot,
                    load_before=load,
                )
                if repeat == 0:
                    folder = scratch / f"marts-{name}-run2"
                    shutil.rmtree(folder, ignore_errors=True)
                    export_marts(args.pg_port, data, folder)
            shutil.rmtree(state, ignore_errors=True)
            shutil.rmtree(data, ignore_errors=True)
            for f in scratch.glob(f"serve-{name}-{repeat}*"):
                f.unlink()


if __name__ == "__main__":
    main()
