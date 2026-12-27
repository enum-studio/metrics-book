"""mb upgrade from project format 5 to 6: a metric's description has eleven
sections. Every old section goes to its new home, no written word is lost, and
conventions.yml and the template lock follow."""

import json
import re
from pathlib import Path

import pytest
import testkit
from cli_support import read_aml
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.conventions.load import load_conventions
from metrics_book.project import parse_yaml
from metrics_book.semantic_rules.rules import metric_sections
from metrics_book.templates.lock import Installed, file_digest, read_lock, write_lock
from metrics_book.upgrade.format_6 import (
    READ_AGAIN,
    current_conventions,
    describe,
    migrate,
    move_description,
)

SALES = "semantic/datasets/sales.dataset.aml"
OLD = """\
**Definition:** The money customers paid.
**When to use:** To see how much was sold. For the order count, use [[orders]].
- Recent days read low until late orders arrive.
- For money paid back, use [[refunds]].
**Formula:** Item amounts, added up.
**Why it matters:** It pays the bills.
**Caveats:** Gift cards count when spent.
**Not for:** Measuring cash received.
**Not the same as:** [[refunds]]: the money sent back.
**Decisions:** Set the buying budget.
**When it moves:** Check the channel first.
**Moves with:** [[orders]]: same way, more orders bring more sales.
**Also called:** Turnover
**Read it by:** channel
**Accounting treatment:** Booked on dispatch."""
NEW = {
    "Definition": "The money customers paid.",
    "Question": "To see how much was sold.",
    "Formula": "Item amounts, added up.",
    "Decision": "Set the buying budget.\n\nIt pays the bills.",
    "Watch out": "- Recent days read low until late orders arrive.\n"
    "- Gift cards count when spent.\n"
    "- Not for: Measuring cash received.",
    "Use instead": "- [[orders]]: for the order count\n"
    "- [[refunds]]: for money paid back; the money sent back.",
    "When it moves": "Check the channel first.\n"
    "- [[orders]]: same way, more orders bring more sales.",
    "Also called": "Turnover",
    "Read it by": "channel",
    "Accounting treatment": "Booked on dispatch.",
}
CONVENTIONS = """\
format: 1
documentation:
  metric:
    # Finance reads these.
    off:
    - Not for
    - Caveats
    - Moves with
    sections:
    - name: Why it matters
      required: true  # the board asks
    - name: Accounting treatment
      applies_to: unit:money
"""


def dataset(description: str, name: str = "sales") -> str:
    body = "\n".join("      " + line for line in description.split("\n"))
    return (
        f"Dataset {name} {{\n  metric {name}_total {{\n"
        f"    description: '''\n{body}\n    '''\n"
        "    definition: @aql 1 ;;\n  }\n}\n"
    )


def sections(path: Path) -> dict[str, str]:
    [block] = read_aml(path)
    [metric] = block.fields
    return metric_sections(metric.description or "")


def words(text: str) -> set[str]:
    return set(re.findall(r"\w+", re.sub(r"\*\*[^*\n]+:\*\*", "", text).casefold()))


def written(root: Path, file: str, content: str) -> Path:
    path = root / file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode())
    return path


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = testkit.project(tmp_path / "project", "acme")
    monkeypatch.chdir(project)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))
    return project


def test_every_old_section_goes_to_its_new_home(root: Path) -> None:
    path = written(root, SALES, dataset(OLD))

    report = migrate(root)

    assert report == {
        "descriptions_moved": [{"file": SALES, "metrics": ["sales_total"]}],
        "templates_relocked": [],
        "conventions_rewritten": False,
        "notice": READ_AGAIN,
    }
    assert describe(report) == [
        f"rewrote {SALES}: the descriptions of 1 metric",
        f"left for you: {READ_AGAIN}",
    ]
    found = sections(path)
    assert found == NEW
    # The core's order, then the project's own section.
    assert list(found) == list(NEW)
    # "use" is the one word of the old wrapper that a Use instead line drops.
    before = words(dataset(OLD))
    assert before - words(path.read_text()) <= {"use"}


def test_a_second_run_changes_nothing(root: Path) -> None:
    written(root, SALES, dataset(OLD))
    written(root, "conventions.yml", CONVENTIONS)
    assert migrate(root) is not None
    once = snapshot(root)

    assert migrate(root) is None
    assert snapshot(root) == once


def test_conventions_name_the_new_sections_and_keep_their_comments(
    root: Path,
) -> None:
    path = written(root, "conventions.yml", CONVENTIONS)

    report = migrate(root)

    assert report is not None
    assert report["conventions_rewritten"] is True
    text = path.read_text()
    assert "# Finance reads these." in text
    assert "# the board asks" in text
    # Watch out had both of its sources off; When it moves had only one of two.
    assert parse_yaml("conventions.yml", text) == {
        "format": 1,
        "documentation": {
            "metric": {
                "off": ["Watch out"],
                "sections": [
                    {"name": "Decision", "required": True},
                    {"name": "Accounting treatment", "applies_to": "unit:money"},
                ],
            }
        },
    }
    assert load_conventions(root) is not None


def test_only_an_unedited_template_copy_is_locked_again(root: Path) -> None:
    kept = "semantic/datasets/templates/shop/kept.dataset.aml"
    edited = "semantic/datasets/templates/shop/edited.dataset.aml"
    shipped = dataset(OLD, "kept")
    written(root, kept, shipped)
    written(root, edited, dataset(OLD, "edited"))
    as_installed = file_digest(edited, b"as the template shipped it")
    write_lock(
        root,
        {
            "shop": Installed(
                1,
                {kept: file_digest(kept, shipped.encode()), edited: as_installed},
            )
        },
    )

    report = migrate(root)

    assert report is not None
    assert report["templates_relocked"] == [kept]
    locked = read_lock(root)["shop"].files
    # Still unedited, so mb does not take the rewrite for the person's change.
    assert locked[kept] == file_digest(kept, (root / kept).read_bytes())
    assert locked[edited] == as_installed
    assert sections(root / edited) == NEW


def test_line_endings_and_escaped_quotes_survive(root: Path) -> None:
    crlf = "semantic/datasets/crlf.dataset.aml"
    escaped = "semantic/datasets/escaped.dataset.aml"
    written(root, crlf, dataset(OLD, "crlf").replace("\n", "\r\n"))
    before = (
        "Dataset escaped {\n  metric escaped_total {\n    description: "
        r"'**Definition:** The shop\'s money.\n**Caveats:** It\'s late.'"
        "\n    definition: @aql 1 ;;\n  }\n}\n"
    )
    written(root, escaped, before)

    assert migrate(root) is not None

    text = (root / crlf).read_bytes().decode()
    assert "**Watch out:**\r\n" in text
    assert "\n" not in text.replace("\r\n", "")
    assert (root / escaped).read_bytes().decode() == before.replace(
        r"**Caveats:** It", r"**Watch out:**\n- It"
    )


def test_mb_upgrade_runs_the_step_from_format_5(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 6", "format: 5"))
    path = written(root, SALES, dataset(OLD))
    written(root, "conventions.yml", CONVENTIONS)
    commit(root)
    before = snapshot(root)

    def invoke(*arguments: str) -> dict[str, object]:
        result = CliRunner().invoke(app, ["upgrade", CORE, "--json", *arguments])
        assert result.exit_code == 0, result.output
        document: dict[str, object] = json.loads(result.output)
        return document

    assert invoke("--dry-run")["migrations"] == [5]
    assert snapshot(root) == before

    migrated = invoke()["migrated"]

    assert isinstance(migrated, list)
    assert [each["from_format"] for each in migrated] == [5]
    assert parse_yaml("stack.yml", stack.read_text())["format"] == 6
    assert sections(path) == NEW


def test_a_carried_on_line_stays_with_the_metric_it_is_about() -> None:
    """What is said of a metric hides with it, so its second line is no item."""
    moved = move_description(
        "**Definition:** A.\n**When to use:** B?\n**Formula:** C.\n"
        "**Moves with:** [[orders]]: same way, more orders\n  bring more sales\n"
        "[[refunds]]: opposite way, they take from it"
    )
    assert moved.endswith(
        "**When it moves:**\n"
        "- [[orders]]: same way, more orders bring more sales\n"
        "- [[refunds]]: opposite way, they take from it"
    )


def test_one_metric_named_twice_gets_one_line_with_both_reasons() -> None:
    moved = move_description(
        "**Definition:** A.\n**When to use:** B?\n**Formula:** C.\n"
        "**When it moves:** Check the season.\n"
        "- [[orders]]: same way, more orders.\n  Every week.\n"
        "- [[refunds]]: opposite way, they take from it\n"
        "**Moves with:**\n- [[orders]]: same way, larger baskets\n"
        "- [[refunds]]: same way, both follow orders"
    )
    assert moved.endswith(
        "**When it moves:** Check the season.\n"
        "- Look at [[refunds]]: same way, both follow orders\n"
        "- [[orders]]: same way, more orders. Every week; larger baskets\n"
        "- [[refunds]]: opposite way, they take from it"
    )


def test_a_merged_section_is_required_of_no_more_metrics_than_before() -> None:
    before = """\
documentation:
  metric:
    sections:
    - name: Decisions
      required: true
      applies_to: importance:critical
    - name: Why it matters
"""
    after = parse_yaml("conventions.yml", current_conventions(before))
    assert after == {
        "documentation": {
            "metric": {
                "sections": [
                    {
                        "name": "Decision",
                        "required": True,
                        "applies_to": ["importance:critical"],
                    }
                ]
            }
        }
    }


def test_conventions_that_cannot_be_rewritten_stay_as_they_are() -> None:
    shared = "x: &m\n  off: [Caveats, Not for]\ndocumentation:\n  metric: *m\n"
    assert current_conventions(shared) == shared
