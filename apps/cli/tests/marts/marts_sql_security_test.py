"""marts/sql.py writes a mart's column names into DuckDB SQL text, so a name
the project's dbt models wrote must stay one quoted name: it can never end its
identifier and run as SQL, and the comparison still reads that column."""

import csv
from pathlib import Path

import duckdb
import pytest

from metrics_book.marts import compare_marts, sql

# Each would end an identifier it were pasted into unquoted or half-quoted.
HOSTILE_NAMES = [
    'net"sales',
    "x\" from read_parquet('other.parquet') --",
    'a"; create table pwned as select 1; --',
    'a" is null) or true or ("a',
    "o'clock",
    "k0",
    "d0",
    "row_in_key",
]


def write(path: Path, name: str, rows: list[tuple[str, float]]) -> None:
    """A mart with a key column and a double named name, written without SQL."""
    path.parent.mkdir(parents=True, exist_ok=True)
    source = path.with_suffix(".csv")
    with source.open("w", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(["key", name])
        writer.writerows(rows)
    with duckdb.connect() as connection:
        connection.read_csv(
            str(source), header=True, dtype={"key": "VARCHAR", name: "DOUBLE"}
        ).write_parquet(str(path))
    source.unlink()


def created(connection: duckdb.DuckDBPyConnection) -> list[str]:
    rows = connection.execute("select table_name from duckdb_tables()").fetchall()
    return [row[0] for row in rows]


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_quoted_keeps_any_name_one_identifier(name: str) -> None:
    text = sql.quoted(name)
    # Only a lone double quote ends a DuckDB identifier: none is left inside.
    assert text[0] == text[-1] == '"'
    assert '"' not in text[1:-1].replace('""', "")
    assert text[1:-1].replace('""', '"') == name


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_comparing_marts_reads_a_hostile_column_as_its_column(
    name: str, tmp_path: Path
) -> None:
    rows = [("a", 1.0), ("b", 2.0), ("c", 3.0)]
    write(tmp_path / "a" / "fct_orders" / "0.parquet", name, rows)
    write(tmp_path / "same" / "fct_orders" / "0.parquet", name, rows)
    write(
        tmp_path / "moved" / "fct_orders" / "0.parquet", name, [*rows[:2], ("c", 4.0)]
    )

    (same,) = compare_marts(tmp_path / "a", tmp_path / "same")
    assert same.same and same.columns == ()

    (moved,) = compare_marts(tmp_path / "a", tmp_path / "moved")
    assert not moved.same
    assert [each.column for each in moved.columns] == [name]
    (column,) = moved.columns
    assert (column.only_in_a, column.only_in_b) == (1, 1)
    assert column.sum_relative_difference == pytest.approx(1 / 6)
    assert not moved.within_tolerance


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_the_tolerance_query_pairs_rows_by_a_hostile_double(
    name: str, tmp_path: Path
) -> None:
    write(tmp_path / "a.parquet", name, [("a", 0.1 + 0.2), ("b", 1.0)])
    write(tmp_path / "b.parquet", name, [("a", 0.3), ("b", 1.0)])
    files = [str(tmp_path / "a.parquet"), str(tmp_path / "b.parquet")]
    with duckdb.connect() as connection:
        assert sql.pairs_apart(connection, [("key", False)], [name], files) == (2, 0)
        assert sql.rows_missing(connection, [(name, True)], files) == 1
        total_a, total_b = sql.sums(connection, name, files)
        assert total_a == pytest.approx(1.3) and total_b == pytest.approx(1.3)
        assert created(connection) == []
