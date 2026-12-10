"""DuckDB SQL that names a mart's columns, for comparing two local builds.

DuckDB binds no identifier, and a mart's column names are whatever the
project's dbt models wrote, so this one module writes them into SQL text.
Each goes through quoted(), which doubles every double quote inside the name,
so no name can end its identifier. The rest of the text is fixed or numbered
aliases; files are parameters, each one file or a list of a mart's files.
Nothing here takes SQL from a caller. semgrep's
no-sql-built-by-string-formatting-python excludes this file only, and
apps/cli/tests/marts/marts_sql_security_test.py proves hostile names stay names.
"""

from collections.abc import Sequence

import duckdb

# Two doubles closer than this, relative to the larger, are the same number summed
# in another order: DuckDB's parallel sums move a double's last digits.
TOLERANCE = 1e-12
# One side's files: a path, or every file of one mart.
type Files = str | list[str]


def quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _expression(column: str, as_text: bool) -> str:
    return f"{quoted(column)}::varchar" if as_text else quoted(column)


def rows_missing(
    connection: duckdb.DuckDBPyConnection,
    columns: Sequence[tuple[str, bool]],
    files: Sequence[Files],
) -> int:
    """Rows of the first side, over these columns, missing from the second's.
    Each column is (name, as_text): a column whose type changed is compared as
    text, never cast to the other type."""
    listed = ", ".join(_expression(column, as_text) for column, as_text in columns)
    (value,) = connection.execute(
        f"select count(*) from (select {listed} from read_parquet(?) "
        f"except all select {listed} from read_parquet(?))",
        list(files),
    ).fetchone() or (0,)
    return int(value)


def pairs_apart(
    connection: duckdb.DuckDBPyConnection,
    keys: Sequence[tuple[str, bool]],
    doubles: Sequence[str],
    files: Sequence[Files],
) -> tuple[int, int]:
    """Rows paired by the keys and their order in the doubles, and how many of
    those pairs have a double further apart than TOLERANCE."""
    key_list = [
        _expression(column, as_text) + f" as k{i}"
        for i, (column, as_text) in enumerate(keys)
    ]
    double_list = [quoted(column) + f" as d{i}" for i, column in enumerate(doubles)]
    partition = (
        "partition by " + ", ".join(f"k{i}" for i in range(len(keys))) if keys else ""
    )
    order = ", ".join(f"d{i}" for i in range(len(doubles)))
    numbered = (
        f"select {', '.join(key_list + double_list)}, "
        f"row_number() over ({partition} order by {order}) as row_in_key "
        "from read_parquet(?)"
    )
    joined = " and ".join(
        [f"a.k{i} is not distinct from b.k{i}" for i in range(len(keys))]
        + ["a.row_in_key = b.row_in_key"]
    )
    # Close only when both are NULL, both are equal, or both are numbers,
    # neither NaN, within TOLERANCE. A NULL or NaN on one side makes the
    # comparison NULL or (in DuckDB, where NaN equals NaN) true, so each
    # branch is coalesced and NaN is kept out of the tolerance.
    close = " and ".join(
        f"((a.d{i} is null and b.d{i} is null)"
        f" or coalesce(a.d{i} = b.d{i}, false)"
        f" or coalesce(not isnan(a.d{i}) and not isnan(b.d{i})"
        f" and abs(a.d{i} - b.d{i}) <= "
        f"{TOLERANCE} * greatest(abs(a.d{i}), abs(b.d{i})), false))"
        for i in range(len(doubles))
    )
    paired, apart = connection.execute(
        f"with a as ({numbered}), b as ({numbered}) "
        f"select count(*), count(*) filter (where ({close}) is not true) "
        f"from a inner join b on {joined}",
        list(files),
    ).fetchone() or (0, 1)
    return int(paired), int(apart)


def sums(
    connection: duckdb.DuckDBPyConnection, column: str, files: Sequence[Files]
) -> tuple[float | None, float | None]:
    """The column's sum on each side, as a double."""
    name = quoted(column)
    total_a, total_b = connection.execute(
        f"select (select sum({name})::double from read_parquet(?)), "
        f"(select sum({name})::double from read_parquet(?))",
        list(files),
    ).fetchone() or (None, None)
    return total_a, total_b
