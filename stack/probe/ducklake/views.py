# ruff: noqa: E501, B023  (probe SQL reads better on one line; timed closures run at once)
"""Publish DuckLake marts as today's serving file of views, so anfra needs no extension.

The route: at publish, flush inlined rows to Parquet and rewrite every data file
that has deletes, so each table at the publish snapshot is plain Parquet files.
Then write `serve-<run>.duckdb` with one view per mart over exactly those files,
as the duckdb warehouse writes it today. anfra opens that file with plain DuckDB:
no `ducklake` extension, no catalog, no Postgres.

Columns map by Parquet field id, as DuckLake itself reads them, so a renamed
column and a column added after older files were written read right.

  uv run python stack/probe/ducklake/views.py correctness --scratch DIR --pg-port PORT
  uv run python stack/probe/ducklake/views.py scale --scratch DIR --pg-port PORT --rows-per-day N --out FILE
  uv run python stack/probe/ducklake/views.py files --scratch DIR --pg-port PORT --rows-per-day N --out FILE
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
from lake import connect, conninfo, reset_catalog  # noqa: E402
from scale import DAYS, START, WINDOWS, day_rows, load, query_times  # noqa: E402


def attach(
    con: duckdb.DuckDBPyConnection,
    port: int,
    db: str,
    data: Path,
    alias: str = "lake",
    extra: str = "",
) -> None:
    con.execute(
        f"attach 'ducklake:postgres:{conninfo(port, db)}' as {alias} (data_path '{data}/'{extra})"
    )


def sql_literal(value: str | None, type_: str) -> str:
    if value is None:
        return "NULL"
    return "cast('" + value.replace("'", "''") + f"' as {type_})"


def publish(con: duckdb.DuckDBPyConnection, port: int, db: str, out: Path) -> dict:
    """Makes every table plain Parquet at a new snapshot and writes the views file."""
    started = time.monotonic()
    flushed = con.execute("from ducklake_flush_inlined_data('lake')").fetchall()
    rewritten = con.execute("from ducklake_rewrite_data_files('lake')").fetchall()
    maintained = time.monotonic()
    snapshot = con.execute("select max(snapshot_id) from lake.snapshots()").fetchone()[
        0
    ]
    con.execute(f"attach '{conninfo(port, db)}' as pgm (type postgres, read_only)")
    try:
        tables = con.execute(
            "select s.schema_name, t.table_name, t.table_id from pgm.public.ducklake_table t "
            "join pgm.public.ducklake_schema s using (schema_id) "
            "where t.end_snapshot is null and s.end_snapshot is null order by 1, 2"
        ).fetchall()
        views = []
        files_total = 0
        for schema, table, table_id in tables:
            files = con.execute(
                "select data_file, delete_file from ducklake_list_files('lake', ?, schema => ?)",
                [table, schema],
            ).fetchall()
            with_deletes = [f for f, d in files if d is not None]
            if with_deletes:
                raise SystemExit(
                    f"{schema}.{table} still has delete files: {with_deletes}"
                )
            inlined = con.execute(
                "select count(*) from pgm.public.ducklake_inlined_data_tables where table_id = ?",
                [table_id],
            ).fetchone()[0]
            if inlined:
                rows = con.execute(
                    "select table_name from pgm.public.ducklake_inlined_data_tables where table_id = ?",
                    [table_id],
                ).fetchall()
                for (name,) in rows:
                    live = con.execute(
                        f"select count(*) from pgm.public.{name} where end_snapshot is null"
                    ).fetchone()[0]
                    if live:
                        raise SystemExit(
                            f"{schema}.{table} still has {live} inlined rows"
                        )
            columns = con.execute(
                "select c.column_id, c.column_name, d.data_type, c.initial_default "
                "from pgm.public.ducklake_column c "
                "join duckdb_columns() d on d.database_name = 'lake' and d.schema_name = ? "
                " and d.table_name = ? and d.column_name = c.column_name "
                "where c.table_id = ? and c.end_snapshot is null and c.parent_column is null "
                "order by c.column_order",
                [schema, table, table_id],
            ).fetchall()
            names = ", ".join(f'"{name}"' for _, name, _, _ in columns)
            if files:
                mapping = ", ".join(
                    f"{field_id}: {{name: '{name}', type: '{type_}', default_value: {sql_literal(default, type_)}}}"
                    for field_id, name, type_, default in columns
                )
                paths = ", ".join("'" + f.replace("'", "''") + "'" for f, _ in files)
                body = f"select {names} from read_parquet([{paths}], schema = map {{{mapping}}})"
            else:
                body = (
                    "select "
                    + ", ".join(
                        f'cast(null as {type_}) as "{name}"'
                        for _, name, type_, _ in columns
                    )
                    + " where false"
                )
            views.append((schema, table, body))
            files_total += len(files)
    finally:
        con.execute("detach pgm")
    for name in (out, Path(f"{out}.wal")):
        if name.exists():
            os.remove(name)
    serve = duckdb.connect(str(out))
    for schema in sorted({s for s, _, _ in views}):
        serve.execute(f'create schema "{schema}"')
    for schema, table, body in views:
        serve.execute(f'create view "{schema}"."{table}" as {body}')
    serve.close()
    return {
        "snapshot": snapshot,
        "rows_flushed": sum(r[2] for r in flushed),
        "files_rewritten": sum(r[2] for r in rewritten),
        "files_served": files_total,
        "maintain_s": round(maintained - started, 2),
        "publish_s": round(time.monotonic() - started, 2),
    }


def same(
    con: duckdb.DuckDBPyConnection,
    serve: Path,
    port: int,
    db: str,
    data: Path,
    snapshot: int,
) -> dict:
    """Compares every view of a serving file with the lake read at its snapshot."""
    con.execute(f"attach '{serve}' as sv (read_only)")
    attach(con, port, db, data, "pinned", f", read_only, snapshot_version {snapshot}")
    try:
        result = {}
        for schema, table in con.execute(
            "select schema_name, view_name from duckdb_views() where database_name = 'sv' and not internal order by 1, 2"
        ).fetchall():
            names = ", ".join(
                f'"{n}"'
                for (n,) in con.execute(
                    "select column_name from duckdb_columns() where database_name = 'pinned' "
                    "and schema_name = ? and table_name = ? order by column_index",
                    [schema, table],
                ).fetchall()
            )
            a = f'select {names} from sv."{schema}"."{table}"'
            b = f'select {names} from pinned."{schema}"."{table}"'
            only_view = con.execute(
                f"select count(*) from ({a} except all {b})"
            ).fetchone()[0]
            only_lake = con.execute(
                f"select count(*) from ({b} except all {a})"
            ).fetchone()[0]
            rows = con.execute(f"select count(*) from ({a})").fetchone()[0]
            view_columns = [
                (n, t)
                for n, t in con.execute(
                    "select column_name, data_type from duckdb_columns() where database_name = 'sv' "
                    "and schema_name = ? and table_name = ? order by column_index",
                    [schema, table],
                ).fetchall()
            ]
            lake_columns = [
                (n, t)
                for n, t in con.execute(
                    "select column_name, data_type from duckdb_columns() where database_name = 'pinned' "
                    "and schema_name = ? and table_name = ? order by column_index",
                    [schema, table],
                ).fetchall()
            ]
            result[f"{schema}.{table}"] = {
                "rows": rows,
                "only_in_view": only_view,
                "only_in_lake": only_lake,
                "same_columns": view_columns == lake_columns,
            }
        return result
    finally:
        con.execute("detach sv")
        con.execute("detach pinned")


def correctness(options: argparse.Namespace) -> None:
    data = options.scratch / "data"
    config_dir = options.scratch / "config_dir"
    for d in (data, config_dir):
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True)
        d.chmod(0o755)
    reset_catalog(options.pg_port, options.db)
    con = connect()
    attach(con, options.pg_port, options.db, data, extra=", data_inlining_row_limit 10")
    con.execute("call lake.set_option('parquet_compression', 'zstd')")
    con.execute("call lake.set_option('rewrite_delete_threshold', 0)")
    con.execute("use lake")
    con.execute("create schema marts")
    con.execute(
        """create table marts.fct_orders as select
            'o' || range as order_id,
            'c' || (range % 500) as customer_id,
            date '2026-01-01' + (range % 300)::int as order_placed_date,
            ((range % 997) * 1.25)::decimal(18,2) as net_sales_excl_vat_eur,
            range % 41 = 0 as is_cancelled_order,
            range % 97 = 0 as is_test_order
        from range(20000) order by order_placed_date"""
    )
    con.execute(
        "alter table marts.fct_orders set partitioned by (year(order_placed_date), month(order_placed_date))"
    )
    con.execute(
        "insert into marts.fct_orders select * replace ('o2-' || order_id as order_id) from marts.fct_orders where order_placed_date >= date '2026-10-01'"
    )
    con.execute(
        "create table marts.dim_customers as select 'c' || range as customer_id, "
        "['DK','SE','NO','DE'][(range % 4) + 1] as country_code from range(500)"
    )
    con.execute(
        "create table marts.t_schema_changes as select range::int as id, 'a' || range as old_name from range(1000)"
    )
    con.execute("create table marts.t_emptied as select range as id from range(100)")
    report = {
        "run1": publish(
            con, options.pg_port, options.db, config_dir / "serve-run1.duckdb"
        )
    }

    # Run 2: what an incremental build and later model changes do to the files.
    con.execute(
        "delete from marts.fct_orders where order_placed_date >= date '2026-10-25'"
    )
    con.execute(
        "insert into marts.fct_orders select 'o3-' || range, 'c' || (range % 500), "
        "date '2026-10-25' + (range % 3)::int, ((range % 101) * 2.5)::decimal(18,2), false, false from range(3000)"
    )
    con.execute(
        "update marts.fct_orders set is_cancelled_order = true where order_placed_date = date '2026-02-14'"
    )
    con.execute(
        "insert into marts.fct_orders values ('o-late-1', 'c1', date '2026-03-03', 12.50, false, false), ('o-late-2', 'c2', date '2026-03-04', 7.25, false, false)"
    )
    con.execute(
        "alter table marts.t_schema_changes add column channel varchar default 'web'"
    )
    con.execute(
        "insert into marts.t_schema_changes select range::int, 'b' || range, 'app' from range(1000, 1005)"
    )
    con.execute("alter table marts.t_schema_changes rename column old_name to new_name")
    con.execute("alter table marts.t_schema_changes alter column id type bigint")
    con.execute(
        "insert into marts.t_schema_changes select range, 'c' || range, 'store' from range(2000, 2500)"
    )
    con.execute("delete from marts.t_schema_changes where id % 10 = 0")
    con.execute("delete from marts.t_emptied")
    report["run2"] = publish(
        con, options.pg_port, options.db, config_dir / "serve-run2.duckdb"
    )

    compare = connect()
    for run in ("run1", "run2"):
        report[f"{run}_same"] = same(
            compare,
            config_dir / f"serve-{run}.duckdb",
            options.pg_port,
            options.db,
            data,
            report[run]["snapshot"],
        )

    # Retention: expire every snapshot no serving file uses, then delete unused files.
    kept = [report["run1"]["snapshot"], report["run2"]["snapshot"]]
    expire = [
        s
        for (s,) in con.execute("select snapshot_id from lake.snapshots()").fetchall()
        if s not in kept and s != 0
    ]
    if expire:
        con.execute(f"call ducklake_expire_snapshots('lake', versions => {expire})")
    con.execute("call ducklake_cleanup_old_files('lake', cleanup_all => true)")
    report["after_retention_same"] = {
        run: same(
            compare,
            config_dir / f"serve-{run}.duckdb",
            options.pg_port,
            options.db,
            data,
            report[run]["snapshot"],
        )
        for run in ("run1", "run2")
    }
    # No extension: a fresh DuckDB with ducklake never installed reads the views file.
    plain = duckdb.connect(
        config={
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
        }
    )
    plain.execute(f"attach '{config_dir}/serve-run2.duckdb' as sv (read_only)")
    report["plain_duckdb_run2"] = plain.execute(
        "select count(*), sum(net_sales_excl_vat_eur) filter (where not is_cancelled_order and not is_test_order) from sv.marts.fct_orders"
    ).fetchall()[0]
    report["plain_duckdb_loaded_extensions"] = [
        n
        for (n,) in plain.execute(
            "select extension_name from duckdb_extensions() where loaded"
        ).fetchall()
    ]
    report["lake_run2"] = compare.execute(
        f"attach 'ducklake:postgres:{conninfo(options.pg_port, options.db)}' as l2 (data_path '{data}/', read_only, snapshot_version {report['run2']['snapshot']}); "
        "select count(*), sum(net_sales_excl_vat_eur) filter (where not is_cancelled_order and not is_test_order) from l2.marts.fct_orders"
    ).fetchall()[0]
    print(json.dumps(report, indent=1, default=str))


def scale(options: argparse.Namespace) -> None:
    data = options.scratch / "scale-data"
    config_dir = options.scratch / "scale-config"
    for d in (data, config_dir):
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True)
    reset_catalog(options.pg_port, options.db)
    con = connect()
    con.execute("set threads = 4; set memory_limit = '4GB'")
    attach(con, options.pg_port, options.db, data)
    con.execute("call lake.set_option('parquet_compression', 'zstd')")
    con.execute("call lake.set_option('rewrite_delete_threshold', 0)")
    con.execute("create schema lake.marts")
    con.execute(
        "create table lake.marts.snapshots (stock_snapshot_date date, variant_id varchar, warehouse_id varchar, units_on_hand bigint, unit_cost_excl_vat_eur decimal(18,4))"
    )
    con.execute(
        "alter table lake.marts.snapshots set partitioned by (year(stock_snapshot_date), month(stock_snapshot_date))"
    )
    con.execute("alter table lake.marts.snapshots set sorted by (stock_snapshot_date)")
    con.execute(
        f"insert into lake.marts.snapshots {day_rows(options.rows_per_day, START, DAYS)}"
    )
    report: dict = {"rows": options.rows_per_day * DAYS, "load_start": load()}
    report["first_publish"] = publish(
        con, options.pg_port, options.db, config_dir / "serve-0.duckdb"
    )
    increments, publishes, rewritten = [], [], []
    for run in range(1, options.increments + 1):
        t = time.monotonic()
        con.execute("begin")
        con.execute(
            "delete from lake.marts.snapshots where stock_snapshot_date >= date '2026-06-28'"
        )
        con.execute(
            f"insert into lake.marts.snapshots {day_rows(options.rows_per_day, '2026-06-28', 3, seed_shift=run)}"
        )
        con.execute("commit")
        increments.append(time.monotonic() - t)
        p = publish(
            con, options.pg_port, options.db, config_dir / f"serve-{run}.duckdb"
        )
        publishes.append(p["publish_s"])
        rewritten.append(p["files_rewritten"])
        last = p
    report["increment_s_median"] = round(statistics.median(increments), 2)
    report["publish_s_median"] = round(statistics.median(publishes), 2)
    report["publish_s_max"] = round(max(publishes), 2)
    report["files_rewritten_per_publish"] = sorted(set(rewritten))
    report["files_served"] = last["files_served"]
    serve = duckdb.connect()
    serve.execute(
        f"attach '{config_dir}/serve-{options.increments}.duckdb' as sv (read_only)"
    )
    serve.execute("set threads = 4")
    report["views_query_ms"] = query_times(serve, "sv.marts.snapshots")
    pinned = connect()
    pinned.execute("set threads = 4")
    attach(
        pinned,
        options.pg_port,
        options.db,
        data,
        "pinned",
        f", read_only, snapshot_version {last['snapshot']}",
    )
    report["lake_query_ms"] = query_times(pinned, "pinned.marts.snapshots")
    check = "select count(*), sum(units_on_hand), sum(unit_cost_excl_vat_eur) from {}"
    report["views_equal_lake"] = (
        serve.execute(check.format("sv.marts.snapshots")).fetchall()
        == pinned.execute(check.format("pinned.marts.snapshots")).fetchall()
    )
    report["data_bytes"] = sum(p.stat().st_size for p in data.rglob("*.parquet"))
    report["load_end"] = load()
    options.out.write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1))


def timed(run, repeats: int = 5) -> float:
    run()
    times = []
    for _ in range(repeats):
        started = time.perf_counter()
        run()
        times.append((time.perf_counter() - started) * 1000)
    return round(statistics.median(times), 1)


def files(options: argparse.Namespace) -> None:
    """What the number of files costs a read: views over files against DuckLake's pruning.

    Views skip a file only after reading its footer; DuckLake skips it from the
    min and max values in its catalog. One fact, partitioned by month (24 files)
    and by day (730 files), read warm (one connection) and cold (a new
    connection per query, which is what a reader that does not keep its
    connection pays), with DuckDB's Parquet metadata cache off and on.
    """
    report: dict = {"rows": options.rows_per_day * DAYS, "load_start": load()}
    grains = {
        "month": "year(stock_snapshot_date), month(stock_snapshot_date)",
        "day": "year(stock_snapshot_date), month(stock_snapshot_date), day(stock_snapshot_date)",
    }
    for grain, partition in grains.items():
        data = options.scratch / f"files-{grain}-data"
        config_dir = options.scratch / f"files-{grain}-config"
        for d in (data, config_dir):
            shutil.rmtree(d, ignore_errors=True)
            d.mkdir(parents=True)
        reset_catalog(options.pg_port, options.db)
        con = connect()
        con.execute("set threads = 4; set memory_limit = '4GB'")
        attach(con, options.pg_port, options.db, data)
        con.execute("call lake.set_option('parquet_compression', 'zstd')")
        con.execute("create schema lake.marts")
        con.execute(
            "create table lake.marts.snapshots (stock_snapshot_date date, variant_id varchar, warehouse_id varchar, units_on_hand bigint, unit_cost_excl_vat_eur decimal(18,4))"
        )
        con.execute(
            f"alter table lake.marts.snapshots set partitioned by ({partition})"
        )
        con.execute(
            "alter table lake.marts.snapshots set sorted by (stock_snapshot_date)"
        )
        started = time.monotonic()
        con.execute(
            f"insert into lake.marts.snapshots {day_rows(options.rows_per_day, START, DAYS)}"
        )
        write_s = round(time.monotonic() - started, 1)
        served = publish(con, options.pg_port, options.db, config_dir / "serve.duckdb")
        con.close()
        serve_file = config_dir / "serve.duckdb"
        pinned = f"ducklake:postgres:{conninfo(options.pg_port, options.db)}"
        result: dict = {
            "write_s": write_s,
            "files": served["files_served"],
            "bytes": sum(p.stat().st_size for p in data.rglob("*.parquet")),
        }
        for label, (a, b) in WINDOWS.items():
            sql = (
                "select sum(units_on_hand), sum(unit_cost_excl_vat_eur) from {} "
                f"where stock_snapshot_date between date '{a}' and date '{b}'"
            )
            row: dict = {}
            for cache in (False, True):
                warm = duckdb.connect(config={"parquet_metadata_cache": cache})
                warm.execute(f"attach '{serve_file}' as sv (read_only)")
                row[f"views_warm_cache_{'on' if cache else 'off'}"] = timed(
                    lambda: warm.execute(sql.format("sv.marts.snapshots")).fetchall()
                )
                warm.close()

            def views_cold() -> None:
                cold = duckdb.connect()
                cold.execute(f"attach '{serve_file}' as sv (read_only)")
                cold.execute(sql.format("sv.marts.snapshots")).fetchall()
                cold.close()

            row["views_cold"] = timed(views_cold)
            lake = connect()
            lake.execute(
                f"attach '{pinned}' as pl (data_path '{data}/', read_only, snapshot_version {served['snapshot']})"
            )
            row["lake_warm"] = timed(
                lambda: lake.execute(sql.format("pl.marts.snapshots")).fetchall()
            )
            lake.close()

            def lake_cold() -> None:
                cold = connect()
                cold.execute(
                    f"attach '{pinned}' as pl (data_path '{data}/', read_only, snapshot_version {served['snapshot']})"
                )
                cold.execute(sql.format("pl.marts.snapshots")).fetchall()
                cold.close()

            row["lake_cold"] = timed(lake_cold)
            result[label] = row
        report[grain] = result
    report["load_end"] = load()
    options.out.write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["correctness", "scale", "files"])
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--pg-port", type=int, required=True)
    parser.add_argument("--db", default="lake")
    parser.add_argument("--rows-per-day", type=int, default=100000)
    parser.add_argument("--increments", type=int, default=10)
    parser.add_argument("--out", type=Path)
    options = parser.parse_args()
    {"correctness": correctness, "scale": scale, "files": files}[options.mode](options)


if __name__ == "__main__":
    main()
