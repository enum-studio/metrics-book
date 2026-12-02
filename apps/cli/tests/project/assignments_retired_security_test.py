from pathlib import Path

import pytest
import testkit

from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_database_project, load_project


@pytest.mark.parametrize(
    "content", ["[]", "!!invalid [", "- email: canary@example.com"]
)
def test_database_project_refuses_leftover_without_parsing(
    tmp_path: Path, content: str
) -> None:
    project = load_project(
        testkit.project(tmp_path / "database_project", "database_project")
    )
    path = project.root / "access/assignments.yml"
    path.write_text(content)
    with pytest.raises(RefusalError) as caught:
        load_database_project(project.root)
    refusal = caught.value.refusals[0]
    assert refusal.code == "project.assignments_retired"
    assert refusal.field == "access/assignments.yml"
    assert refusal.value == "present"
    assert (
        refusal.suggestion
        == "Delete access/assignments.yml and use mb access to manage people's access."
    )
    assert "canary" not in str(caught.value)
    path.unlink()
    assert load_database_project(project.root).stack.name == "database_project"


def test_database_project_refuses_a_dangling_link(tmp_path: Path) -> None:
    project = load_project(
        testkit.project(tmp_path / "database_project", "database_project")
    )
    path = project.root / "access/assignments.yml"
    path.unlink(missing_ok=True)
    path.symlink_to(project.root / "missing")
    with pytest.raises(RefusalError) as caught:
        load_database_project(project.root)
    assert caught.value.refusals[0].code == "project.assignments_retired"


def test_check_reports_retired_file_without_loading_it(tmp_path: Path) -> None:
    from metrics_book.checks.access import check_assignments_retired

    root = testkit.project(tmp_path / "database_project", "database_project")
    (root / "access/assignments.yml").write_text("!!invalid [")
    (finding,) = check_assignments_retired(root)
    assert finding["code"] == "project.assignments_retired"
    assert finding["field"] == "access/assignments.yml"
    (root / "access/assignments.yml").unlink()
    assert check_assignments_retired(root) == []


def test_retired_file_check_cannot_hide_behind_an_unrelated_changed_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.checks.registry import checks_for, invocations

    root = testkit.project(tmp_path / "database_project", "database_project")
    monkeypatch.chdir(root)
    checks = {
        check.name: check for check in checks_for([root / "README.md"], all=False)
    }
    assert "assignments_retired" in checks
    check = checks["assignments_retired"]
    assert check.required
    assert invocations(check, [root / "README.md"])
