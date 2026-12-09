# ruff: noqa: E501  (probe SQL reads better on one line)
"""Helpers for the DuckLake probes: a Postgres catalog, a frozen catalog file.

Probe code, not part of the product. It records how the checks in
docs/decisions/ducklake_checks.md were run.
"""

import os
from pathlib import Path

import duckdb


def connect() -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    con.execute("install ducklake; install postgres")
    return con


def conninfo(port: int, db: str, user: str = "probe", password: str = "probepw") -> str:
    return f"dbname={db} host=127.0.0.1 port={port} user={user} password={password}"


def pg_exec(port: int, db: str, *statements: str) -> None:
    con = connect()
    con.execute(f"attach '{conninfo(port, db)}' as pg (type postgres)")
    for statement in statements:
        con.execute("call postgres_execute('pg', ?)", [statement])


def reset_catalog(port: int, db: str) -> None:
    pg_exec(port, db, "drop schema public cascade", "create schema public")


def freeze(port: int, db: str, snapshot: int, out: Path) -> Path:
    """Writes a DuckLake file catalog holding the Postgres catalog as of snapshot.

    The file is what anfra opens read-only as `ducklake:<out>`: its latest
    snapshot is `snapshot`, however many the Postgres catalog has since.
    """
    for name in (out, Path(f"{out}.wal")):
        if name.exists():
            os.remove(name)
    con = connect()
    con.execute(f"attach '{conninfo(port, db)}' as pgm (type postgres, read_only)")
    data_path = con.execute(
        "select value from pgm.public.ducklake_metadata where key = 'data_path'"
    ).fetchone()[0]
    con.execute(
        f"attach 'ducklake:{out}' as fz (data_path '{data_path}', metadata_catalog 'fzmeta')"
    )

    def columns(table: str) -> list[str]:
        return [
            row[0]
            for row in con.execute(
                "select column_name from pgm.information_schema.columns "
                "where table_schema = 'public' and table_name = ? "
                "order by ordinal_position",
                [table],
            ).fetchall()
        ]

    def select(cols: list[str]) -> str:
        return ", ".join(
            f"case when end_snapshot > {snapshot} then null else end_snapshot end as end_snapshot"
            if col == "end_snapshot"
            else col
            for col in cols
        )

    tables = [
        row[0]
        for row in con.execute(
            "select table_name from duckdb_tables() "
            "where database_name = 'fzmeta' and table_name like 'ducklake_%'"
        ).fetchall()
    ]
    for table in tables:
        cols = columns(table)
        con.execute(f"delete from fzmeta.{table}")
        if table in ("ducklake_snapshot", "ducklake_snapshot_changes"):
            where, sel = f"snapshot_id <= {snapshot}", ", ".join(cols)
        elif "begin_snapshot" in cols and "end_snapshot" in cols:
            where, sel = f"begin_snapshot <= {snapshot}", select(cols)
        else:
            where, sel = "true", ", ".join(cols)
        con.execute(
            f"insert into fzmeta.{table} ({', '.join(cols)}) "
            f"select {sel} from pgm.public.{table} where {where}"
        )
    # Inlined rows live in tables DuckLake makes per table and schema version.
    for (table,) in con.execute(
        "select table_name from pgm.information_schema.tables "
        "where table_schema = 'public' and table_name like 'ducklake_inlined_data_%' "
        "and table_name <> 'ducklake_inlined_data_tables'"
    ).fetchall():
        con.execute(
            f"create table fzmeta.{table} as select {select(columns(table))} "
            f"from pgm.public.{table} where begin_snapshot <= {snapshot}"
        )
    con.execute("detach fz")
    return out
