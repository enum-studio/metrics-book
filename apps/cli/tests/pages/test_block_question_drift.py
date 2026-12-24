"""mb check warns where what a block shows changed under its questions."""

import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.block_question_drift import (
    check_block_question_drift,
)

ASKS = [{"question": "Which partners do we have?"}]
TILES = {"metrics": ["number_of_partners"], "about": ASKS}
TABLE = {"rows": "partners.country", "columns": ["number_of_partners"], "about": ASKS}


def git(root: Path, *arguments: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=T", "-c", "user.email=t@example.com", *arguments],
        cwd=root,
        check=True,
        capture_output=True,
    )


def write(root: Path, *blocks: dict[str, Any], path: str = "partners/overview") -> None:
    target = root / f"pages/{path}.yml"
    target.parent.mkdir(parents=True, exist_ok=True)
    document = {"page": "Overview", "sections": [{"blocks": list(blocks)}]}
    target.write_text(yaml.safe_dump(document, sort_keys=False))


@pytest.fixture
def home(tmp_path: Path) -> Path:
    """A project below a repository's root, its page committed on main."""
    project = tmp_path / "project"
    (project / "semantic").mkdir(parents=True)
    write(project, {"kpi_tiles": TILES}, {"table": TABLE})
    git(tmp_path, "init", "--initial-branch=main")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "Start")
    git(tmp_path, "switch", "-c", "work")
    return project


def warned(home: Path) -> list[tuple[str, str, str]]:
    semantic = home / "semantic"
    return [
        (p.code, p.severity, p.field)
        for p in check_block_question_drift(semantic, read_repo(semantic))
    ]


@pytest.mark.parametrize(
    "change",
    [
        {"columns": ["number_of_stores"]},
        {"rows": "partners.account_manager"},
        {"columns": [{"metric": "number_of_partners", "where": {"country": "DK"}}]},
    ],
    ids=["a metric", "the rows", "a limit"],
)
def test_a_block_that_shows_something_else_warns(
    home: Path, change: dict[str, Any]
) -> None:
    write(home, {"kpi_tiles": TILES}, {"table": TABLE | change})
    [(code, severity, field)] = warned(home)
    assert (code, severity) == ("pages.block_question_stale", "warning")
    assert "blocks" in field


@pytest.mark.parametrize(
    "change",
    [
        {"columns": ["number_of_stores"], "about": [{"question": "Which stores?"}]},
        {"title": "Partners", "width": "half", "draw": "bars", "hint": "Before VAT."},
        {},
    ],
    ids=["its questions changed too", "only how it reads or looks", "nothing"],
)
def test_no_warning_otherwise(home: Path, change: dict[str, Any]) -> None:
    write(home, {"kpi_tiles": TILES}, {"table": TABLE | change})
    assert warned(home) == []


def test_a_moved_block_is_found_by_its_questions(home: Path) -> None:
    write(home, {"kpi_tiles": TILES})
    write(home, {"table": TABLE}, path="partners/stores")
    assert warned(home) == []
    write(
        home,
        {"table": TABLE | {"rows": "partners.account_manager"}},
        path="partners/stores",
    )
    [(code, _, _)] = warned(home)
    assert code == "pages.block_question_stale"


def test_a_folder_without_git_is_not_compared(tmp_path: Path) -> None:
    (tmp_path / "semantic").mkdir()
    write(tmp_path, {"table": TABLE})
    assert warned(tmp_path) == []


def test_a_base_that_cannot_be_named_warns_and_never_refuses(home: Path) -> None:
    git(home, "branch", "-m", "main", "elsewhere")
    [(code, severity, _)] = warned(home)
    assert (code, severity) == ("pages.block_questions_not_compared", "warning")
