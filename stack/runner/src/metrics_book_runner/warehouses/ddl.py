"""Shared contract type guards and DuckDB SQL for names and paths.

DuckDB binds no parameter in DDL, a COPY target or a setting. A name that
is not a plain identifier is refused, never quoted; a path becomes a literal
with its quotes doubled, so it cannot end the literal. Values are parameters.
semgrep's no-sql-built-by-string-formatting-python excludes this file only.
"""

import json
import re
from collections.abc import Sequence
from pathlib import Path

import duckdb

from metrics_book_runner.warehouses import ServingRefusalError, WarehouseError

IDENTIFIER = re.compile(r"[a-z_][a-z0-9_]*")
# A type as a dbt contract writes it: varchar, double precision, decimal(18, 4),
# or one of those as a list, varchar[]. ASCII only: \d is not every Unicode digit.
COLUMN_TYPE = re.compile(
    r"[a-z][a-z0-9_]*( ?\(\d+( ?, ?\d+)?\))?"
    r"( [a-z][a-z0-9_]*( ?\(\d+( ?, ?\d+)?\))?)*(\[\])?",
    re.ASCII,
)


def identifier(name: str) -> str:
    if not IDENTIFIER.fullmatch(name):
        raise WarehouseError(
            f"{name!r} is not a name DuckDB SQL may use here: a name is "
            "lowercase letters, digits and underscores, not starting with a digit"
        )
    return name


def column_type(text: str) -> str:
    if not COLUMN_TYPE.fullmatch(text):
        raise WarehouseError(
            f"{text!r} is not a column type DuckDB SQL may use here, such as "
            "varchar, bigint, decimal(18, 4) or varchar[]"
        )
    return text


def string_literal(path: Path | str) -> str:
    text = str(path)
    if "\x00" in text:
        raise WarehouseError(f"{text!r} holds a NUL character, which no path may")
    return "'" + text.replace("'", "''") + "'"


def cast_parameter(text: str) -> str:
    """A query that casts its one bound parameter to a checked column type:
    DuckDB binds no type."""
    return f"select cast(? as {column_type(text)})"


def equals_bound(
    connection: duckdb.DuckDBPyConnection, expression: str, value: object
) -> bool:
    """Whether a SQL expression equals a bound value. A view holds no bound
    value, so its caller writes one as SQL text, built from this module's
    quoting, and proves here that the text means the value. The expression is
    SQL from the caller: the Semgrep rule treats it as a query on its way in."""
    row = connection.execute(
        f"select ({expression}) is not distinct from ?", [value]
    ).fetchone()
    return row == (True,)


def create_schema(connection: duckdb.DuckDBPyConnection, schema: str) -> None:
    connection.execute(f"create schema {identifier(schema)}")


def drop_triggers(connection: duckdb.DuckDBPyConnection) -> None:
    """Drops every trigger of the file that is open: SQL in it that would run in
    whichever connection writes to the table next."""
    for schema, table, trigger in connection.execute(
        "select schema_name, table_name, trigger_name from duckdb_triggers() "
        "where database_name = current_database()"
    ).fetchall():
        target = f"{identifier(schema)}.{identifier(table)}"
        connection.execute(f"drop trigger {identifier(trigger)} on {target}")


def create_view_over_parquet(
    connection: duckdb.DuckDBPyConnection, schema: str, view: str, parquet: Path
) -> None:
    connection.execute(
        f"create view {identifier(schema)}.{identifier(view)} "
        f"as from read_parquet({string_literal(parquet)})"
    )


def create_view_as(
    connection: duckdb.DuckDBPyConnection, schema: str, view: str, body: str
) -> None:
    """A view over body, SQL its caller built from this module's quoting: DuckDB
    binds no parameter in a view. The Semgrep rule treats body as a query on its
    way in."""
    connection.execute(f"create view {identifier(schema)}.{identifier(view)} as {body}")


def create_empty_view(
    connection: duckdb.DuckDBPyConnection,
    schema: str,
    view: str,
    columns: Sequence[tuple[str, str]],
) -> None:
    select = ", ".join(
        f"cast(null as {column_type(kind)}) as {identifier(name)}"
        for name, kind in columns
    )
    try:
        connection.execute(
            f"create view {identifier(schema)}.{identifier(view)} "
            f"as select {select} where false"
        )
    except duckdb.CatalogException as error:
        raise ServingRefusalError(
            json.dumps(
                {
                    "code": "serving_contract_type_unknown",
                    "field": f"{schema}.{view}.columns",
                    "value": str(error)[:256],
                    "rule": "Every column must use a type DuckDB provides.",
                    "suggestion": "Correct the contract's data_type and redeploy.",
                }
            )
        ) from error


def create_empty_table(
    connection: duckdb.DuckDBPyConnection,
    schema: str,
    table: str,
    columns: Sequence[tuple[str, str]],
) -> None:
    """A table of these names and types. A type may be in upper case, as DuckDB and
    a run's record write it, and a name may be one of DuckDB's reserved words."""
    select = ", ".join(
        f'cast(null as {column_type(kind.lower())}) as "{identifier(name)}"'
        for name, kind in columns
    )
    connection.execute(
        f'create table "{identifier(schema)}"."{identifier(table)}" as select {select}'
    )


def attach_read_only(
    connection: duckdb.DuckDBPyConnection, database: Path, alias: str
) -> None:
    connection.execute(
        f"attach {string_literal(database)} as {identifier(alias)} (read_only)"
    )


def set_extension_directory(
    connection: duckdb.DuckDBPyConnection, directory: Path | str
) -> None:
    connection.execute(f"set extension_directory = {string_literal(directory)}")


def allow_only_directory(
    connection: duckdb.DuckDBPyConnection, *directories: Path
) -> None:
    """Shuts the connection off from every file outside directories, for good."""
    allowed = ", ".join(string_literal(f"{folder}/") for folder in directories)
    connection.execute(f"set allowed_directories = [{allowed}]")
    connection.execute("set enable_external_access = false")
    connection.execute("set lock_configuration = true")
