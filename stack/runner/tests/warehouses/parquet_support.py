from collections.abc import Mapping
from pathlib import Path

import duckdb


def copy_to_parquet(
    connection: duckdb.DuckDBPyConnection,
    query: str,
    target: Path,
    parameters: Mapping[str, object] | None = None,
) -> None:
    connection.sql(query, params=parameters).write_parquet(str(target))
