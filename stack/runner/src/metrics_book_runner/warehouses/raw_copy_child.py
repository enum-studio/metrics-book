"""The step that copies raw tables and dbt snapshots from BigQuery into the build file.

It is marts_copy_child with another place to write (D16 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md): the same identity, the same
pipes and credential, the same reader, and the same silence. The supervisor's side is
warehouses/raw_copy.py.

The plan names one dataset's tables. Each is made anew, filled, counted and recorded
in one transaction, so a table is either whole and on record or as it was before.
"""

import json
import sys
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import duckdb

from metrics_book import duckdb_open
from metrics_book_runner.warehouses import lake_step, marts_copy_child, raw_copies
from metrics_book_runner.warehouses.marts_copy_child import (
    LAKE_UNOPENED,
    PLAN_REFUSED,
    WRITE_FAILED,
    Clients,
    CopyError,
    Mart,
    RowsDiffer,
    Source,
    column_type,
    insert,
    quoted,
)

BUILD_UNOPENED = "build_unopened"
CODES = (marts_copy_child.CODES - {LAKE_UNOPENED}) | {BUILD_UNOPENED}


@dataclass(frozen=True)
class Table(Mart):
    schema: str = ""
    # When BigQuery last changed the table, which says later whether to read it again.
    modified: str = ""
    # Columns dlt makes that BigQuery's table does not have.
    added: list[list[str]] = field(default_factory=list)
    required: list[str] = field(default_factory=list)
    # Columns asked for as text, since DuckDB cannot read their type.
    texts: list[str] = field(default_factory=list)
    # The type each of these arrives as. Its column in the build file may not hold
    # every value of that type, so each value is compared with what was written.
    compared: dict[str, str] = field(default_factory=dict)

    @property
    def target(self) -> str:
        return f"{quoted(self.schema)}.{quoted(self.name)}"

    def selected(self, column: str) -> str:
        name = super().selected(column)
        return f"cast({name} as string) as {name}" if column in self.texts else name

    def written(self, column: str, kind: str) -> str:
        value = super().written(column, kind)
        if (arrives := self.compared.get(column)) is None:
            return value
        name = quoted(column)
        return (
            f"case when {name} is null "
            f"or cast({value} as {column_type(arrives)}) = {name} then {value} "
            "else system.main.error('changed') end"
        )


def create_statement(table: Table) -> str:
    columns = ", ".join(
        f"{quoted(name)} {column_type(kind)}"
        + (" not null" if name in table.required else "")
        for name, kind in (*table.columns, *table.added)
    )
    return f"create or replace table {table.target} ({columns})"


def drop_statement(table: Table) -> str:
    return f"drop schema if exists {quoted(table.schema)} cascade"


def schema_statement(table: Table) -> str:
    return f"create schema if not exists {quoted(table.schema)}"


def count_statement(table: Table) -> str:
    return f"select system.main.count(*) from {table.target}"


def open_build(path: Path, memory: str, threads: int) -> Any:
    """The build file as dlt and dbt leave it, or a new one, with the session in UTC."""
    for suffix in ("", ".wal"):
        lake_step.plain_file(Path(f"{path}{suffix}"))
    connection = duckdb_open.connect(
        str(path),
        config={
            "memory_limit": memory,
            "threads": threads,
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            # The rows come through the client. No SQL here reads a file or a host.
            "enable_external_access": False,
        },
    )
    # BigQuery's times are UTC, and a column without a zone takes the session's.
    connection.execute("set TimeZone = 'UTC'")
    connection.execute("set lock_configuration = true")
    return connection


def fill(
    connection: Any, table: Table, batches: Iterator[Any], *, start_over: bool
) -> bool:
    """One table and its record in one transaction. Returns whether the build file
    holds as many rows as BigQuery counted; if not, nothing changed. start_over drops
    the whole schema first, in the same transaction."""
    connection.execute("begin transaction")
    try:
        connection.execute(raw_copies.MAKE_RECORD_SCHEMA)
        connection.execute(raw_copies.MAKE_RECORDS)
        if start_over:
            connection.execute(drop_statement(table))
            connection.execute(raw_copies.FORGET_SCHEMA, [table.schema])
        connection.execute(schema_statement(table))
        connection.execute(create_statement(table))
        insert(connection, table, batches)
        counted = connection.execute(count_statement(table)).fetchone()
        if counted != (table.rows,):
            connection.execute("rollback")
            return False
        connection.execute(raw_copies.FORGET, [table.schema, table.name])
        connection.execute(
            raw_copies.RECORD, [table.schema, table.name, table.modified, table.rows]
        )
        connection.execute("commit")
    except duckdb.Error:
        # Closing the connection drops the transaction.
        raise CopyError(WRITE_FAILED, table.name) from None
    return True


def run(plan: Mapping[str, Any], clients: Clients) -> None:
    tables = [Table(**table) for table in plan["marts"]]
    if any(table.changed is not None for table in tables):
        raise CopyError(PLAN_REFUSED)
    try:
        connection = open_build(Path(plan["file"]), plan["memory"], plan["threads"])
    except (duckdb.Error, OSError, SystemExit):
        # lake_step refuses by leaving.
        raise CopyError(BUILD_UNOPENED) from None
    with connection:
        source = Source(
            plan["source"], json.loads(plan["credential"]), plan["threads"], clients
        )
        for position, (table, job) in enumerate(source.jobs(tables)):
            if not fill(
                connection,
                table,
                source.batches(job),
                start_over=plan["start_over"] and position == 0,
            ):
                raise RowsDiffer([position])


if __name__ == "__main__":
    marts_copy_child.main(sys.argv[1:], work=run)
