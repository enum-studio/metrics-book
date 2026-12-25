"""The lake step writes into SQL text only what DuckDB cannot bind: the catalog
and data paths of ATTACH, and a table's or a column's name in DROP and in a count.
The step runs under `python -I` with stdlib and duckdb alone, so it quotes them
itself: a path as a string literal with its quotes doubled, a name only when it is
plain."""

from pathlib import Path

import duckdb
import pytest

from metrics_book_runner.warehouses import lake_step

HOSTILE_NAMES = (
    "",
    "Fct_orders",
    "1fct",
    "fct orders",
    'fct"; select 1; --',
    "fct'",
    "fct;drop",
    "fct\x00",
    "fct-orders",
    "fct.orders",
    "fċt",
)


def refused(capsys: pytest.CaptureFixture[str], code: str) -> None:
    assert capsys.readouterr().out.startswith(f"{code}: ")


def statements(sql: str) -> int:
    with duckdb.connect() as connection:
        return len(connection.extract_statements(sql))


def test_the_sql_names_the_constants_it_writes_as_text() -> None:
    assert (lake_step.ALIAS, lake_step.SCHEMA) == ("lake", "marts")


def test_a_plain_name_is_quoted() -> None:
    assert lake_step.identifier("fct_orders") == '"fct_orders"'
    assert lake_step.drop_statement("_x9") == 'drop table lake.marts."_x9"'


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_a_name_that_is_not_plain_is_refused(
    name: str, capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(SystemExit) as stopped:
        lake_step.drop_statement(name)
    assert stopped.value.code == 1
    refused(capsys, "lake.identifier")
    for mart, column in ((name, "day"), ("fct_orders", name)):
        with pytest.raises(SystemExit):
            lake_step.count_statement(mart, column, "day")
        refused(capsys, "lake.identifier")
    # The grain is a key of the step's own table, never text.
    with pytest.raises(KeyError):
        lake_step.count_statement("fct_orders", "day", name)


def test_a_path_s_quotes_are_doubled_and_stay_one_statement() -> None:
    folder = Path("/lake/o'x'); select 1; --")
    sql = lake_step.attach_statement(folder)
    assert sql == (
        "attach 'ducklake:/lake/o''x''); select 1; --/lake.ducklake' as lake "
        "(data_path '/lake/o''x''); select 1; --/data/')"
    )
    assert statements(sql) == 1


def test_a_path_with_nul_is_refused(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        lake_step.attach_statement(Path("/lake\x00/x"))
    refused(capsys, "lake.path")
