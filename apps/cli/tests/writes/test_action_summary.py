from pathlib import Path

import pytest
from writes_support import declarations, write

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

ACTION = "actions/log_follow_up.yml"


def summarised(root: Path, summary: str, key: str = "summary") -> list[Problem]:
    document = declarations()[ACTION]
    document[key] = summary
    write(root, ACTION, document)
    return check_writes(root / "semantic", read_repo(root / "semantic"))


@pytest.mark.parametrize(
    "summary",
    ["The money goes back to the card. This cannot be undone.", "x" * 200],
)
def test_one_plain_line_passes(declared: Path, summary: str) -> None:
    assert summarised(declared, summary) == []


@pytest.mark.parametrize(
    "summary",
    ["Refunds {amount} to the card.", "A lone { brace", "A lone } brace"],
)
def test_braces_are_refused_with_the_reason(declared: Path, summary: str) -> None:
    said = [problem.what for problem in summarised(declared, summary)]
    assert any("no name is filled in" in message for message in said)


@pytest.mark.parametrize(
    "summary", ["One line.\nAnd another.", "One line.\n", "", "x" * 201]
)
def test_a_second_line_or_a_long_one_is_refused(declared: Path, summary: str) -> None:
    assert summarised(declared, summary) != []


def test_a_done_line_follows_the_same_rules(declared: Path) -> None:
    assert summarised(declared, "Follow up logged", "done") == []
    assert summarised(declared, "x" * 200, "done") == []
    for refused in ("Logged {name}", "One.\nTwo.", "One.\n", "", "x" * 201):
        assert summarised(declared, refused, "done") != []
    said = [each.what for each in summarised(declared, "A { brace", "done")]
    assert any("done is one line" in what for what in said)
