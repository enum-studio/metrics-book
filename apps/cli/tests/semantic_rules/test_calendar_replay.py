"""The warning that names the AML token keeping compiled SQL from being reused."""

from pathlib import Path

import pytest

from metrics_book.output import codes
from metrics_book.semantic_rules.calendar_replay import calendar_replay_warnings
from metrics_book.semantic_source import semantic_source_catalog

FIXED = "@sql coalesce({{ #SOURCE.ends_on }}, {{ #SOURCE.starts_on }});;"


def model(definition: str) -> str:
    return (
        "Model partners {\n"
        "  dimension last_day {\n"
        "    type: 'date'\n"
        f"    definition: {definition}\n"
        "  }\n"
        "}\n"
    )


def root_with(tmp_path: Path, *definitions: str) -> Path:
    root = tmp_path / "semantic"
    (root / "models").mkdir(parents=True)
    for index, definition in enumerate(definitions):
        (root / "models" / f"m{index}.model.aml").write_text(model(definition))
    return root


@pytest.mark.parametrize(
    ("definition", "shown"),
    [
        ("@sql to_date({{ #SOURCE.ends_on }}, 'YYYY-MM-DD');;", "to_date"),
        ("@sql {{ #SOURCE.ends_on }} - current_date;;", "current_date"),
        ("@sql {{ #SOURCE.ends_on }} -- the last day\n;;", "--"),
        ("@sql {{ #SOURCE.ends_on }} >= '_today';;", "today"),
    ],
)
def test_names_the_file_line_and_token_that_turn_reuse_off(
    tmp_path: Path, definition: str, shown: str
) -> None:
    root = root_with(tmp_path, FIXED, definition)
    assert not semantic_source_catalog(root).fixed_calendar_source
    [warning] = calendar_replay_warnings(root, ())
    assert warning.path == root / "models/m1.model.aml"
    assert warning.line == 4
    assert shown in str(warning.value)
    assert warning.code == codes.SEMANTIC_SQL_NOT_KEPT
    assert warning.severity == "warning"
    assert "dbt mart" in warning.suggestion


def test_a_fixed_calendar_gets_no_warning(tmp_path: Path) -> None:
    cast = "@sql cast({{ #SOURCE.ends_on }} - 1 as date);;"
    root = root_with(tmp_path, FIXED, cast)
    assert semantic_source_catalog(root).fixed_calendar_source
    assert list(calendar_replay_warnings(root, ())) == []


def test_the_shipped_example_keeps_its_sql() -> None:
    root = Path(__file__).parents[4] / "examples/ecommerce/semantic"
    assert list(calendar_replay_warnings(root, ())) == []
