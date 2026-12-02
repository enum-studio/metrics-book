"""The project .gitignore ignores dbt's own output folders and no model folder.

mb check selects files through Git, so a model folder that Git ignores is never
checked: the rules of docs/standards/sql.md reach only the files it selects.
"""

import subprocess
from pathlib import Path

import pytest

from metrics_book.checks.changes import changed_files
from metrics_book.checks.dbt import is_dbt_input
from metrics_book.init import init_project

FOLDERS = ("target", "logs", "dbt_packages")
MODEL = "select 1 as event_id\n"


def run(root: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(root), *arguments],
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture
def acme(tmp_path: Path) -> Path:
    init_project(tmp_path / "acme", "acme")
    root = tmp_path / "acme"
    run(root, "branch", "--force", "main", "HEAD")
    return root


@pytest.mark.parametrize("folder", FOLDERS)
def test_a_model_folder_named_like_a_dbt_output_is_selected(
    acme: Path, folder: str
) -> None:
    relative = Path(f"transform/models/{folder}/BadName.sql")
    (acme / relative).parent.mkdir(parents=True)
    (acme / relative).write_text(MODEL)

    selected = [path for path in changed_files(acme) if is_dbt_input(acme / path)]
    assert relative in selected


def test_the_shipped_file_has_only_anchored_dbt_lines(acme: Path) -> None:
    """The agent eval seed is made by make_project, and the grader restores the
    seed's ignore file, so the grader carries these lines too."""
    lines = (acme / ".gitignore").read_text().splitlines()
    assert {f"/transform/{name}/" for name in FOLDERS} <= set(lines)
    assert not {f"{name}/" for name in FOLDERS} & set(lines)


@pytest.mark.parametrize("folder", FOLDERS)
def test_dbts_own_output_folders_stay_ignored(acme: Path, folder: str) -> None:
    (acme / "transform" / folder).mkdir(exist_ok=True)
    (acme / "transform" / folder / "run.log").write_text("output\n")

    ignored = run(acme, "check-ignore", "--quiet", f"transform/{folder}/run.log")
    assert ignored.returncode == 0
    assert Path(f"transform/{folder}/run.log") not in changed_files(acme)
