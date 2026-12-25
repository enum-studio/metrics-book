"""`mb check` says when a change makes a running total start again from nothing."""

import subprocess
from pathlib import Path
from typing import Any

import pytest
from writes_support import declarations, write

from metrics_book.semantic_rules.__main__ import RULE_SETS
from metrics_book.semantic_rules.total_changes import total_change_warnings

ACTION = "actions/refund.yml"
SUM = {"sum": "amount", "per": "person", "within": "1d"}
COUNT = {"count": True, "per": "person", "within": "1d"}


def git(root: Path, *arguments: str) -> None:
    named = ("-c", "user.name=Ida", "-c", "user.email=ida@example.com")
    subprocess.run(["git", "-C", str(root), *named, *arguments], check=True)


def refund(unit: object = "EUR", **totals: object) -> dict[str, Any]:
    amount = {"name": "amount", "type": "number", "min": 0, "required": True}
    return {
        **declarations()["actions/create_task.yml"],
        "fields": [{**amount, "unit": unit}],
        "policy": "refund",
        "decide_on": {"totals": list(totals)},
        "totals": totals,
    }


@pytest.fixture
def merged(tmp_path: Path) -> Path:
    """A project below its repository, whose main has a refund with a total."""
    root = tmp_path / "project"
    write(root, ACTION, refund(refunded=SUM))
    write(root, "actions/create_task.yml", declarations()["actions/create_task.yml"])
    git(tmp_path, "init", "--quiet", "--initial-branch=main")
    git(tmp_path, "add", "--all")
    git(tmp_path, "commit", "--quiet", "--message", "Add a refund")
    git(tmp_path, "switch", "--quiet", "--create", "change")
    return root


def said(root: Path) -> list[tuple[str, str, object]]:
    found = total_change_warnings(root / "semantic", [])
    assert {(each.code, each.severity) for each in found} <= {
        ("actions.total_restarts", "warning")
    }
    return [(each.path.name, each.what, each.value) for each in found]


def test_mb_check_asks_it() -> None:
    assert total_change_warnings in RULE_SETS


@pytest.mark.parametrize(
    ("after", "what"),
    [
        (refund(refunded=COUNT), "refunded counted EUR and now counts how many"),
        (refund("DKK", refunded=SUM), "refunded counted EUR and now counts DKK"),
        (
            refund({"column": "currency"}, refunded=SUM),
            "refunded counted EUR and now counts the unit of the row",
        ),
        (refund(paid_back=SUM), "paid_back is new, and refunded of refund is gone"),
    ],
)
def test_a_total_that_finds_no_earlier_press_is_named(
    merged: Path, after: dict[str, Any], what: str
) -> None:
    write(merged, ACTION, after)
    [(file, sentence, total)] = said(merged)
    assert (file, sentence) == ("refund.yml", what)
    assert total in after["totals"]
    # Committed on the branch it is the same change.
    git(merged, "commit", "--quiet", "--all", "--message", "Change the total")
    assert len(said(merged)) == 1


def test_a_count_that_becomes_a_sum_is_named(merged: Path) -> None:
    write(merged, ACTION, refund(refunded=COUNT))
    git(merged, "commit", "--quiet", "--all", "--message", "Count")
    git(merged, "branch", "--force", "main", "HEAD")
    assert said(merged) == []
    write(merged, ACTION, refund(refunded=SUM))
    [(_, sentence, _)] = said(merged)
    assert sentence == "refunded counted how many and now counts EUR"


@pytest.mark.parametrize("staged", [False, True])
def test_an_action_under_another_name_is_named(merged: Path, staged: bool) -> None:
    (merged / ACTION).rename(merged / "actions/pay_back.yml")
    if staged:
        git(merged, "add", "--all")
    assert said(merged) == [
        ("pay_back.yml", "pay_back is new, and refund with a total is gone", "refunded")
    ]


@pytest.mark.parametrize(
    "after",
    [
        refund(refunded=SUM),
        # A longer reach and another holder still find what was pressed.
        refund(refunded={**SUM, "within": "7d"}),
        # A second total beside it takes nothing from the first.
        refund(refunded=SUM, times=COUNT),
        {**refund(refunded=SUM), "label": "Pay back"},
    ],
)
def test_a_total_that_goes_on_is_not_named(merged: Path, after: dict[str, Any]) -> None:
    write(merged, ACTION, after)
    assert said(merged) == []


def test_a_new_action_with_a_total_is_not_named(merged: Path) -> None:
    write(merged, "actions/pay_back.yml", refund(refunded=SUM))
    assert said(merged) == []


@pytest.mark.parametrize(
    "broken",
    [
        b"name: [",
        b"\xff\xfe",
        b"fields: [{name: [a]}]\ntotals: {refunded: {sum: [b]}}\n",
    ],
)
def test_a_broken_file_at_the_base_does_not_stop_its_repair(
    merged: Path, broken: bytes
) -> None:
    (merged / ACTION).write_bytes(broken)
    git(merged, "commit", "--quiet", "--all", "--message", "Break it")
    git(merged, "branch", "--force", "main", "HEAD")
    write(merged, ACTION, refund(refunded=SUM))
    assert all(sentence for _, sentence, _ in said(merged))


def test_a_project_without_a_branch_to_compare_with_is_told_nothing(
    tmp_path: Path,
) -> None:
    write(tmp_path, ACTION, refund(refunded=SUM))
    assert said(tmp_path) == []
