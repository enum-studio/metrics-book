import duckdb
import pytest

from metrics_book.project.bigquery_types import ALIASES, LAKE_TYPES, lake_type


@pytest.mark.parametrize(
    ("declared", "expected"),
    [
        ("int64", "BIGINT"),
        ("Integer", "BIGINT"),
        ("timestamp", "TIMESTAMP WITH TIME ZONE"),
        ("datetime", "TIMESTAMP"),
        ("string(40)", "VARCHAR"),
        ("numeric", "DECIMAL(38, 9)"),
        ("numeric(10)", "DECIMAL(10, 0)"),
        ("decimal ( 18,4 )", "DECIMAL(18, 4)"),
        ("numeric(38, 9)", "DECIMAL(38, 9)"),
        ("array<string>", "VARCHAR[]"),
        ("ARRAY< numeric(10, 2) >", "DECIMAL(10, 2)[]"),
    ],
)
def test_a_type_gets_its_lake_type(declared: str, expected: str) -> None:
    assert lake_type(declared) == expected


@pytest.mark.parametrize(
    "declared",
    [
        "",
        "bignumeric",
        "bigdecimal(40, 10)",
        "struct<a int64>",
        "record",
        "range<date>",
        "interval",
        "geography",
        "array<struct<a int64>>",
        "array<array<int64>>",
        "array<bignumeric>",
        # BigQuery refuses these precisions itself.
        "numeric(39, 9)",
        "numeric(30)",
        "numeric(2, 3)",
        "numeric(20, 10)",
        "numeric(0)",
        "int64(3)",
        "json(1)",
        "varchar",
        "int64; drop table x",
        "string) , (x int64",
    ],
)
def test_any_other_type_is_refused(declared: str) -> None:
    assert lake_type(declared) is None


def test_duckdb_takes_every_type_the_table_gives() -> None:
    types = [lake_type(name) for name in (*LAKE_TYPES, *ALIASES)]
    with duckdb.connect() as connection:
        for kind in {*types, *(f"{kind}[]" for kind in types)}:
            connection.execute(f"select null::{kind}")
