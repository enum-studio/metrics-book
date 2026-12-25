"""mb check's query_names check: a capital in a name a query gives a field, which
the api refuses for everyone once the project declares a policy tag."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book.checks import query_names
from metrics_book.output import codes

TAGS = """\
tags:
  pii:
    description: Identifies a person.
    applies_when: Where the value enters the project.
    examples: [email]
    mask: sha256
    aggregates: allowed
"""
BLOCK = """\
const way = "desc";
const row = { hasAccess: true };
const rows = await ask("members", `explore {
  dimensions { member: dim_members.member, hasAccess: dim_members.has_access }
  measures { tenureMonths: max(dim_members.tenure_months), visits }
  filters { ${within({ startDay: day, endDay: day })}, dim_members.plan == 'A: B' }
  sorts { tenureMonths ${way} }
}`);
const label = { totalVisits: rows.length };
"""


@pytest.fixture
def root(tmp_path: Path) -> Path:
    (tmp_path / "stack.yml").write_text("format: 5\n")
    write(tmp_path, "access/policy_tags.yml", TAGS)
    return tmp_path


def write(root: Path, name: str, text: str) -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def found(root: Path) -> list[tuple[object, object]]:
    return [(each["value"], each["line"]) for each in query_names.findings(root)]


def test_a_capital_in_a_given_name_is_refused_with_its_place_and_the_fix(
    root: Path,
) -> None:
    path = write(root, "blocks/people.js", BLOCK)

    ran = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.query_names", path],
        capture_output=True,
        text=True,
        check=False,
    )

    assert ran.returncode == 1, ran.stderr
    first, second = map(json.loads, ran.stdout.splitlines())
    assert (first["file"], first["line"], first["value"]) == (str(path), 4, "hasAccess")
    assert first["code"] == codes.POLICY_TAGS_QUERY_NAME_CAPITAL
    assert first["field"] == "blocks/people.js:hasAccess"
    assert "has_access" in first["suggestion"]
    assert (second["line"], second["value"]) == (5, "tenureMonths")


def test_a_project_without_a_policy_tag_is_not_held_to_it(root: Path) -> None:
    write(root, "blocks/people.js", BLOCK)
    (root / "access/policy_tags.yml").unlink()

    assert found(root) == []


def test_reports_and_pages_are_read_too(root: Path) -> None:
    write(
        root,
        "semantic/apps/sales.html",
        "<script>\napp.createQuery('q', { aql: 'explore { measures { netSales: x } }' "
        "})\n</script>",
    )
    write(root, "pages/sales.yml", "aql: explore { dimensions { Day: dates.day } }\n")

    assert found(root) == [("netSales", 2), ("Day", 1)]


@pytest.mark.parametrize(
    "script",
    [
        pytest.param(
            '"explore { dimensions { day: dates.day } " + more; const x = { aB: 1 };',
            id="the string ends before its braces do",
        ),
        pytest.param(
            '"explore {\\n  dimensions { day: dates.day }\\n}"', id="an escape"
        ),
        pytest.param(
            '"explore { filters { dates.day >= @2026-12-01T10:00:00Z } }"', id="a time"
        ),
        pytest.param(
            '`explore { ${a ? `x { ${b} }` : ""} measures { n } }`; ({ aB: 1 })',
            id="an interpolation holding another string",
        ),
        pytest.param("// We explore { aB: 1 } here", id="not a query"),
    ],
)
def test_what_is_not_a_given_name_passes(root: Path, script: str) -> None:
    write(root, "blocks/people.js", script)

    assert found(root) == []


@pytest.mark.parametrize("piece", ["explore { ", "explore { /* "])
def test_a_file_of_unclosed_queries_is_read_once(root: Path, piece: str) -> None:
    """Read once per query, 100,000 of them would take hours."""
    write(root, "pages/sales.yml", piece * 100_000 + "*/ Day: dates.day")

    assert found(root) == [("Day", 1)]


def test_an_unreadable_tag_file_does_not_switch_it_off(root: Path) -> None:
    write(root, "access/policy_tags.yml", "tags: 1\n")
    write(root, "blocks/people.js", BLOCK)

    assert [name for name, _ in found(root)] == ["hasAccess", "tenureMonths"]


@pytest.mark.parametrize(
    ("name", "lower"),
    [
        ("tenureMonths", "tenure_months"),
        ("ARPUByMonth", "arpu_by_month"),
        ("Phone", "phone"),
    ],
)
def test_the_lower_case_name_is_the_one_the_api_suggests(name: str, lower: str) -> None:
    assert query_names.lower_name(name) == lower


def test_it_runs_when_a_file_it_reads_changes(root: Path) -> None:
    for name in (
        "blocks/people.js",
        "pages/sales.yml",
        "semantic/apps/sales.html",
        "access/policy_tags.yml",
    ):
        assert query_names.project_of(root / name) == root, name
    assert query_names.project_of(root / "blocks/README.md") is None
