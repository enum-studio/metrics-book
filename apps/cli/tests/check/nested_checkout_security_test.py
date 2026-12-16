"""A submodule a pull request adds must not take a project's files out of its checks."""

from pathlib import Path

import pytest

from metrics_book.checks.syncs import project_of
from metrics_book.dbt_rules.projects import conventions_root, dbt_project_of


@pytest.mark.parametrize("linked", [False, True])
@pytest.mark.parametrize("folder", ["semantic", "transform"])
def test_a_submodule_cannot_hide_the_project_around_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, folder: str, linked: bool
) -> None:
    (tmp_path / ".git").mkdir()
    project = tmp_path / "project"
    for root in (project, tmp_path / "vendor" if linked else project / folder):
        (root / "transform").mkdir(parents=True, exist_ok=True)
        (root / "stack.yml").touch()
        (root / "transform/dbt_project.yml").touch()
    if linked:
        (tmp_path / "vendor/.git").touch()
        if folder == "transform":
            (project / "transform/dbt_project.yml").unlink()
            (project / "transform").rmdir()
        (project / folder).symlink_to(tmp_path / "vendor")
        (tmp_path / "vendor/dbt_project.yml").touch()
    else:
        (project / folder / ".git").touch()
    monkeypatch.chdir(tmp_path)

    changed = Path("project") / folder / "deleted.yml"
    assert project_of(changed) == project
    assert conventions_root(project / folder) == project
    assert dbt_project_of(changed) == (
        project / "transform" if folder == "transform" else None
    )
