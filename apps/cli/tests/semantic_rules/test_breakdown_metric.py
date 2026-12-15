"""The warning for a metric that is another metric cut by a field."""

from pathlib import Path

import pytest

from metrics_book.output import codes
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.breakdown_metric import breakdown_metric_warnings
from metrics_book.semantic_rules.rules import Problem

REPOSITORY = Path(__file__).parents[4]
WEEKDAY = "where(days.day_type == 'weekday')"
MODELS = """Model days {
  dimension day_type { type: 'text' }
  dimension visitor_age_band { type: 'text' }
}
Model plans {
  dimension plan { type: 'text' }
}
"""
TOTAL = "days.total_places"
SHARE = "safe_divide(days.total_used, days.total_places)"


def metric(name: str, definition: str, *, hidden: bool = False) -> str:
    flag = "    hidden: true\n" if hidden else ""
    return f"  metric {name} {{\n{flag}    definition: @aql {definition} ;;\n  }}\n"


def warnings(tmp_path: Path, *metrics: str) -> list[Problem]:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "models.aml").write_text(MODELS)
    (root / "usage.dataset.aml").write_text(
        "Dataset usage {\n  models: [days, plans]\n" + "".join(metrics) + "}\n"
    )
    return list(breakdown_metric_warnings(root, read_repo(root)))


@pytest.mark.parametrize(
    ("base", "slice_"),
    [
        (TOTAL, f"{TOTAL} | {WEEKDAY}"),
        (TOTAL, f"number | {WEEKDAY}"),
        (SHARE, f"{SHARE} | {WEEKDAY}"),
        (TOTAL, f"{TOTAL} | where(days.day_type in ['weekday', 'holiday'])"),
        (
            SHARE,
            f"safe_divide(days.total_used | {WEEKDAY}, days.total_places | {WEEKDAY})",
        ),
        (
            f"{TOTAL} | where(days.is_test == false)",
            f"{TOTAL} | where(days.is_test == false) | {WEEKDAY}",
        ),
    ],
)
def test_names_the_metric_and_field_a_filtered_copy_repeats(
    tmp_path: Path, base: str, slice_: str
) -> None:
    [warning] = warnings(
        tmp_path, metric("number", base), metric("number_on_weekdays", slice_)
    )
    assert warning.code == codes.SEMANTIC_BREAKDOWN_METRIC
    assert warning.severity == "warning"
    assert warning.name == "usage.number_on_weekdays"
    assert warning.value == {
        "dataset": "usage",
        "metric": "number",
        "field": "days.day_type",
    }
    assert (
        "explore { dimensions { days.day_type } measures { number } }"
        in warning.suggestion
    )
    assert "{metric: number, where: {<breakdown>: <value>}" in warning.suggestion


@pytest.mark.parametrize(
    "definition",
    [
        # Only the numerator is filtered: a share, not a slice.
        f"safe_divide(days.total_used | {WEEKDAY}, days.total_places)",
        # No single value of a field.
        f"{SHARE} | where(days.day_type is not null)",
        # Another calculation.
        f"sum(days.total_used) | {WEEKDAY}",
    ],
)
def test_another_calculation_passes(tmp_path: Path, definition: str) -> None:
    assert not warnings(
        tmp_path, metric("share", SHARE), metric("other_share", definition)
    )


def test_a_filter_on_one_side_of_a_sum_passes(tmp_path: Path) -> None:
    both = "days.total_used + days.total_places"
    assert not warnings(
        tmp_path, metric("number", both), metric("other", f"{both} | {WEEKDAY}")
    )


def test_a_filtered_metric_without_its_whole_passes(tmp_path: Path) -> None:
    assert not warnings(tmp_path, metric("plan_number", f"{TOTAL} | {WEEKDAY}"))


def test_a_hidden_helper_passes(tmp_path: Path) -> None:
    assert not warnings(
        tmp_path,
        metric("number", TOTAL),
        metric("number_on_weekdays", f"{TOTAL} | {WEEKDAY}", hidden=True),
    )


@pytest.mark.parametrize(
    ("name", "field"),
    [
        ("number_by_plan", "plans.plan"),
        ("number_by_age_band", "days.visitor_age_band"),
    ],
)
def test_a_name_that_ends_in_by_and_a_dimension(
    tmp_path: Path, name: str, field: str
) -> None:
    [warning] = warnings(
        tmp_path, metric("number", TOTAL), metric(name, "plans.total_rows")
    )
    assert warning.value == {"dataset": "usage", "metric": "number", "field": field}


def test_a_name_with_by_and_no_dimension_passes(tmp_path: Path) -> None:
    assert not warnings(tmp_path, metric("number_sent_by_courier", TOTAL))


def test_the_template_holds_no_breakdown_metric() -> None:
    root = REPOSITORY / "templates/ecommerce/semantic"
    assert not list(breakdown_metric_warnings(root, read_repo(root)))
