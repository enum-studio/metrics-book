"""The raw lake's copy writes into SQL text only what DuckDB cannot bind: names and
paths. The step runs under `python -I` with stdlib and duckdb alone, so it quotes
them itself. A source may name a table anything, and the catalog the step reads is
input too, so a name passes with its quotes doubled and a partition transform only
when it is one of DuckLake's."""

from collections.abc import Callable
from pathlib import Path

import duckdb
import pytest

from metrics_book_runner.warehouses import raw_lake_step as step

HOSTILE = (
    'x"; drop table t; --',
    "x'; drop table t; --",
    "x); drop table t; --",
    "Odd name",
    "nåme",
)


def statements(sql: str) -> int:
    with duckdb.connect() as connection:
        return len(connection.extract_statements(sql))


def test_the_sql_names_the_constants_it_writes_as_text() -> None:
    assert (step.ALIAS, step.FRESH) == ("raw_lake", "fresh")


NAMED: dict[str, Callable[[str], str]] = {
    "attach": lambda text: step.attach_statement(Path("/lake") / text, text),
    "option": step.option_statement,
    "data path": step.data_path_statement,
    "live bytes": step.live_bytes_statement,
    "held": lambda text: step.held_statement(text, ended=True),
    "held through": lambda text: step.held_statement(
        text, ended=False, parent=(text, text)
    ),
    "measure": lambda text: step.measure_statement(text, text, text),
    "insert": lambda text: step.insert_statement(text, text),
    "partition": lambda text: step.partition_statement(
        text, text, [step.partition_key(text, "year")]
    ),
    "folders": step.folders_statement,
    **{
        f"described {kind}": (
            lambda text, kind=kind: step.described_statement(kind, text)
        )
        for kind in step.DESCRIBED
    },
}


@pytest.mark.parametrize("text", HOSTILE)
@pytest.mark.parametrize("statement", NAMED)
def test_a_hostile_name_stays_inside_its_quotes(statement: str, text: str) -> None:
    assert statements(NAMED[statement](text)) == 1


@pytest.mark.parametrize("statement", NAMED)
def test_a_name_with_nul_is_refused(statement: str) -> None:
    with pytest.raises(step.Refused) as stopped:
        NAMED[statement]("x\x00y")
    assert stopped.value.code in ("lake.identifier", "lake.path")


def test_a_hostile_table_is_measured_and_nothing_else_runs() -> None:
    hostile = 'x"; drop table kept; --'
    with duckdb.connect() as connection:
        connection.execute("create table kept (id int)")
        connection.execute('create table "x""; drop table kept; --" as select 1 as id')
        row = connection.execute(
            step.measure_statement("memory", "main", hostile)
        ).fetchone()
        assert row is not None
        assert row[0] == 1
        assert connection.execute("from kept").fetchall() == []


@pytest.mark.parametrize(
    ("transform", "expected"),
    [
        ("identity", '"made"'),
        ("year", 'year("made")'),
        ("month", 'month("made")'),
        ("day", 'day("made")'),
        ("hour", 'hour("made")'),
        ("bucket(4)", 'bucket(4, "made")'),
    ],
)
def test_ducklakes_own_transforms_pass(transform: str, expected: str) -> None:
    assert step.partition_key("made", transform) == expected


@pytest.mark.parametrize(
    "transform",
    [
        "",
        "Year",
        "truncate(4)",
        "year(made); drop table t; --",
        "bucket(4); drop table t; --",
        "bucket(4)\n",
        "bucket(\u0664)",
    ],
)
def test_a_transform_ducklake_does_not_have_is_refused(transform: str) -> None:
    with pytest.raises(step.Refused) as stopped:
        step.partition_key("made", transform)
    assert stopped.value.code == "lake.copy_differs"


def test_the_step_prints_a_refusal_and_exits_1(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(SystemExit) as stopped:
        step.main(["a folder alone"])
    assert stopped.value.code == 1
    assert capsys.readouterr().out.startswith("lake.usage: ")
