"""How this project opens DuckDB: every connection, with the same options.

DuckDB 2.0.0 and 2.0.1 answer wrong when a left or full join's right side is a
table whose statistics rule out every row its filter wants: a condition on a sum
over the join is then decided as if the sum were 0, and a limit without an order is
dropped (duckdb/duckdb#29456). Without the optimizer step that carries those
statistics through a join, the answers are right.

`stack/runner/tests/test_duckdb_openings.py` fails when an opening lacks the options,
and when DuckDB answers right without them: then take RIGHT_ANSWERS out.
"""

from collections.abc import Mapping
from typing import Final

import duckdb

Setting = str | bool | int | float | list[str]
RIGHT_ANSWERS: Final[Mapping[str, str]] = {
    "disabled_optimizers": "statistics_propagation"
}
# anfra gets RIGHT_ANSWERS alone; the rest is for the connections the core opens.
# DuckDB 2 lets SQL add extension repositories by host unless told not to, and reads
# the secrets in the home folder when it first attaches a lake, which a sealed
# connection may not.
OPTIONS: Final[Mapping[str, str | bool]] = {
    **RIGHT_ANSWERS,
    "allow_extension_repositories": "forbidden",
    "allow_persistent_secrets": False,
}


def connect(
    database: str = ":memory:",
    *,
    read_only: bool = False,
    config: Mapping[str, Setting] | None = None,
) -> duckdb.DuckDBPyConnection:
    """`duckdb.connect` with OPTIONS, which no caller's config takes back."""
    return duckdb.connect(
        database, read_only=read_only, config={**(config or {}), **OPTIONS}
    )
