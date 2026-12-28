"""Warnings for metric texts that pass every rule and still read badly."""

import json
from pathlib import Path

import pytest

from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.semantic_rules.__main__ import RULE_SETS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.text_habits import text_habit_warnings

RETURNS = "[Returns](/catalog/metrics/sales/number_of_returns)"
STOCK = "[Stock](/catalog/metrics/stock/units_in_stock)"
LINES = "[Lines](/catalog/metrics/orders/order_lines)"
GOOD = {
    "Definition": "Orders placed.",
    "Question": "How many orders came in?",
    "Formula": "Count orders.",
}


def metric(name: str, sections: dict[str, str], aql: str = "1") -> str:
    text = "\n".join(f"**{label}:** {body}" for label, body in sections.items())
    return (
        f"metric {name} {{ label: '{name}' type: 'number' "
        f"description: {json.dumps(text)} definition: @aql {aql} ;; }}"
    )


def warnings(
    tmp_path: Path,
    sections: dict[str, str],
    *,
    aql: str = "1",
    conventions: Conventions = DEFAULTS,
) -> list[Problem]:
    """The warnings for sales.number_of_orders, beside sales.number_of_returns,
    stock.units_in_stock and the model metric orders.order_lines."""
    (tmp_path / "all.aml").write_text(
        f"Model orders {{ {metric('order_lines', GOOD)} }}\n"
        "Dataset sales { models: [orders]\n"
        f"{metric('number_of_orders', GOOD | sections, aql)}\n"
        f"{metric('number_of_returns', GOOD)} }}\n"
        f"Dataset stock {{ models: [orders]\n{metric('units_in_stock', GOOD)} }}"
    )
    return list(
        text_habit_warnings(tmp_path, read_repo(tmp_path), conventions=conventions)
    )


@pytest.mark.parametrize(
    "section,text,value",
    [
        ("Question", "Use it to see demand.", "Use it to see demand."),
        ("Question", "\n- use this metric for demand", "- use this metric for demand"),
        (
            "Use instead",
            f"\n- {RETURNS}: what came back\n- {STOCK}: Not for sales: use {STOCK}",
            f"- {STOCK}: Not for sales: use {STOCK}",
        ),
        (
            "Use instead",
            f"{STOCK}: for stock, read {STOCK}",
            f"{STOCK}: for stock, read {STOCK}",
        ),
        ("Watch out", "\n- Late orders.\n- Not for: cash.", "- Not for: cash."),
        ("Watch out", "Not for: cash.", "Not for: cash."),
        ("Watch out", "\n- **Not for:** cash.", "- **Not for:** cash."),
        (
            "Use instead",
            f"{STOCK}: **Not for** sales",
            f"{STOCK}: **Not for** sales",
        ),
    ],
)
def test_a_text_that_repeats_what_its_section_says_is_a_warning(
    tmp_path: Path, section: str, text: str, value: str
) -> None:
    (found,) = warnings(tmp_path, {section: text})

    assert found.code == "semantic.section_wording"
    assert (found.severity, found.field) == ("warning", f"description.{section}")
    assert found.value == value
    assert found.name == "sales.number_of_orders"


@pytest.mark.parametrize(
    "sections",
    [
        {"Question": "Which channels use it to sell more?"},
        {"Question": "Useful orders: how many came in?"},
        {"Use instead": f"{STOCK}: what is left, not for one day only"},
        {"Use instead": f"{STOCK}: for {RETURNS}, what is left"},
        {"Watch out": "\n- Not for cash or VAT returns. They need the day of payment."},
        {"Watch out": "Late orders are not for: this week."},
    ],
)
def test_a_text_that_says_more_is_quiet(
    tmp_path: Path, sections: dict[str, str]
) -> None:
    assert not warnings(tmp_path, sections)


def test_a_formula_that_links_another_datasets_metric_is_a_warning(
    tmp_path: Path,
) -> None:
    text = f"{RETURNS} and {LINES} over {STOCK}."
    (found,) = warnings(tmp_path, {"Formula": text}, aql="number_of_returns")

    assert found.code == "semantic.formula_other_dataset"
    assert (found.severity, found.field) == ("warning", "description.Formula")
    assert found.value == ["units_in_stock"]
    assert found.suggestion == (
        "Write [units in stock](/catalog/metrics/stock/units_in_stock) in plain words"
    )


def test_a_formula_may_link_what_its_aql_names(tmp_path: Path) -> None:
    """Another rule asks for this link, so no text would satisfy both."""
    assert not warnings(
        tmp_path,
        {"Formula": f"{STOCK} times two."},
        aql="units_in_stock * 2",
    )


def test_a_projects_own_section_of_the_same_name_keeps_its_form(
    tmp_path: Path,
) -> None:
    own = Conventions(metric_labels=("Watch out",))
    assert not warnings(tmp_path, {"Watch out": "Not for: cash."}, conventions=own)


def test_mb_check_runs_it() -> None:
    assert text_habit_warnings in RULE_SETS
