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


def create_schema(connection: duckdb.DuckDBPyConnection, schema: str) -> None:
    connection.execute(f"create schema {identifier(schema)}")


def create_view_over_parquet(
    connection: duckdb.DuckDBPyConnection, schema: str, view: str, parquet: Path
) -> None:
    connection.execute(
        f"create view {identifier(schema)}.{identifier(view)} "
        f"as from read_parquet({string_literal(parquet)})"
    )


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


def attach_read_only(
    connection: duckdb.DuckDBPyConnection, database: Path, alias: str
) -> None:
    connection.execute(
        f"attach {string_literal(database)} as {identifier(alias)} (read_only)"
    )


def allow_only_directory(
    connection: duckdb.DuckDBPyConnection, directory: Path
) -> None:
    """Shuts the connection off from every file outside directory, for good."""
    allowed = string_literal(f"{directory}/")
    connection.execute(f"set allowed_directories = [{allowed}]")
    connection.execute("set enable_external_access = false")
    connection.execute("set lock_configuration = true")
