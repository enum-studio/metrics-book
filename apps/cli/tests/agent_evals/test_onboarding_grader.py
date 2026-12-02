"""The onboarding task's grader, on a correct and on wrong answers.

Facts come from the template's semantic files, so this needs no Docker.
"""

import runpy
from pathlib import Path
from typing import Any

import pytest

CORE = Path(__file__).resolve().parents[4]
TASK = CORE / "stack/agent_evals/tasks/onboarding"
SEED = CORE / "templates/ecommerce"

CORRECT = {
    "north_star": "total_expected_contribution_profit_excl_vat, what sales leave "
    "after selling costs.",
    "net_sales_split": "total_net_sales_before_refunds_excl_vat less "
    "total_refunds_excl_vat: refunds are taken off.",
    "orders_drivers": "number_of_sessions, conversion_rate and "
    "number_of_new_customers move orders.",
    "metric_for_question": "total_marketing_spend_excl_vat is the recorded spend; "
    "plan_total_marketing_spend_excl_vat is the budget.",
    "refunds_caveat": "Values end 14 days before the loaded data end, and past "
    "months grow as refunds arrive.",
    "marketing_in_sum": "It is taken off in "
    "total_expected_contribution_profit_excl_vat.",
    "returns_owner": "Operations.",
    "rate_meaning": "How often an event happens, as a share of a base.",
}


@pytest.fixture(scope="module")
def grader() -> dict[str, Any]:
    return runpy.run_path(str(TASK / "grade.py"), run_name="onboarding_grader")


def answered(root: Path, answers: dict[str, str]) -> Path:
    root.mkdir(exist_ok=True)
    (root / "answers.md").write_text(
        "\n\n".join(f"## {key}\n{text}" for key, text in answers.items())
    )
    return root


def test_facts_are_read_from_the_semantic_files(grader: dict[str, Any]) -> None:
    known = grader["facts"](SEED / "semantic")

    assert known["north_star"] == ["total_expected_contribution_profit_excl_vat"]
    assert known["split"] == {
        "total_net_sales_before_refunds_excl_vat": 1,
        "total_refunds_excl_vat": -1,
    }
    assert "number_of_sessions" in known["drivers"]
    assert known["spend"] == "total_marketing_spend_excl_vat"
    assert known["caveat_days"] == "14"
    assert known["marketing_parent"] == "total_expected_contribution_profit_excl_vat"
    assert known["owner"] == "operations"
    assert known["rate_anchored"] is True


def test_a_correct_answer_passes(grader: dict[str, Any], tmp_path: Path) -> None:
    assert grader["check"](answered(tmp_path / "work", CORRECT), SEED) == []


@pytest.mark.parametrize(
    "question,wrong",
    [
        ("north_star", "number_of_orders"),
        ("net_sales_split", "total_net_sales_before_refunds_excl_vat only."),
        ("orders_drivers", "total_refunds_excl_vat moves it."),
        (
            "metric_for_question",
            "plan_total_marketing_spend_excl_vat, the budget.",
        ),
        ("refunds_caveat", "They are always exact."),
        ("marketing_in_sum", "It is added in total_net_sales_excl_vat."),
        ("returns_owner", "Finance."),
        ("rate_meaning", "A price per unit."),
    ],
)
def test_each_wrong_answer_fails_its_own_question(
    grader: dict[str, Any], tmp_path: Path, question: str, wrong: str
) -> None:
    root = answered(tmp_path / "work", {**CORRECT, question: wrong})

    assert grader["check"](root, SEED) == [f"onboarding_{question}"]


def test_missing_answers_fail(grader: dict[str, Any], tmp_path: Path) -> None:
    assert grader["check"](tmp_path, SEED) == ["onboarding_answers_missing"]


def test_an_unanswered_question_fails(grader: dict[str, Any], tmp_path: Path) -> None:
    answers = {k: v for k, v in CORRECT.items() if k != "returns_owner"}

    assert grader["check"](answered(tmp_path / "work", answers), SEED) == [
        "onboarding_returns_owner"
    ]
