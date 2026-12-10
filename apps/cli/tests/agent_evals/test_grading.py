import os
import subprocess
import time
from pathlib import Path
from typing import Any

import pytest
import testkit

from metrics_book.agent_evals import grading
from metrics_book.agent_evals.docker import EvalInfrastructureError
from metrics_book.agent_evals.harness import verdict_reasons
from metrics_book.agent_evals.offline_packages import verify_mirrors
from metrics_book.dbt_packages import (
    _git_repository_environment,
    package_git_environment,
)
from metrics_book.dbt_rules.harness import _packages_lock
from metrics_book.dbt_rules.lint import main as lint
from metrics_book.output import codes
from metrics_book.output.refusal import refuse


@pytest.mark.parametrize("phase", ["capture", "mirrors"])
def test_missing_git_is_grader_infrastructure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    root = tmp_path / "project"
    testkit.project(root, "missing_git")

    def local_mirrors(transform: Path, mirrors: Path, **kwargs: Any) -> None:
        verify_mirrors(transform, root / "transform", **kwargs)

    monkeypatch.setattr(grading, "verify_mirrors", local_mirrors)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    _git_repository_environment.cache_clear()
    try:
        with pytest.raises(EvalInfrastructureError, match=r"project\.unusable"):
            if phase == "capture":
                grading.captured_sql(root, root)
            else:
                grading.checked(root)
        assert grading.REFUSALS == []
    finally:
        _git_repository_environment.cache_clear()


@pytest.mark.parametrize(
    ("field", "value"), [("project", "unavailable"), ("git", "invalid")]
)
def test_other_project_refusal_is_a_failed_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str, value: str
) -> None:
    def unusable_lint(*args: object, **kwargs: object) -> int:
        raise refuse(
            codes.PROJECT_UNUSABLE,
            "Project cannot be used",
            field=field,
            value=value,
            suggestion="Correct the project.",
        )

    root = tmp_path / "project"
    testkit.project(root, "other_refusal")
    monkeypatch.setattr(grading, "lint", unusable_lint)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.captured_sql(root, root) is False
    assert grading.REFUSALS == ["captured SQL lint failed: Project cannot be used"]


def test_capture_package_lock_timeout_is_infrastructure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    testkit.project(tmp_path / "project", "capture_lock")

    def locked_lint(argv: list[str], **kwargs: Any) -> int:
        project = next(a for a in argv if a.endswith("transform/dbt_project.yml"))
        with _packages_lock(Path(project).parent, None):
            return lint(argv, **kwargs)

    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "0.01")
    monkeypatch.setattr(grading, "lint", locked_lint)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    with pytest.raises(EvalInfrastructureError, match="dbt_packages_locked"):
        grading.captured_sql(tmp_path / "project", tmp_path / "project")
    assert grading.REFUSALS == []
    with pytest.raises(EvalInfrastructureError):
        verdict_reasons(
            grading.verdict_document(False, ["infrastructure_unavailable"], [])
        )


def test_checked_configures_mirrors_for_in_process_capture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".mb-eval-checks").write_text('"changed"')
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    assert grading.checked(tmp_path) is False
    assert (
        package_git_environment()["GIT_CONFIG_GLOBAL"] == "/opt/eval-cache/git/config"
    )


def test_capture_grades_package_refusal_as_failed_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "project"
    testkit.project(root, "capture_refusal")
    (root / "transform/package-lock.yml").unlink()
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.captured_sql(root, root) is False
    assert grading.REFUSALS == [
        "captured SQL lint failed: Missing or invalid package lock YAML"
    ]


@pytest.mark.parametrize("write", [None, "same_bytes", "swap_back", "new_file"])
def test_file_phase_refuses_a_tree_changed_while_it_ran(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, write: str | None
) -> None:
    # A misclassified file check that writes the tree, as agent dbt Jinja can
    # through DuckDB, fails the phase on its own, however it writes: restoring
    # the bytes or the write bits does not hide it. .git and transform/ stay
    # read-only, so git and the dbt harness write nothing. The agent phase may.
    root = tmp_path / "project"
    (root / ".git").mkdir(parents=True)
    (root / ".git/HEAD").write_text("ref: refs/heads/main\n")
    (root / "transform").mkdir()
    (root / "bad.yml").write_text("---\na: 1\na: 2\n")
    git_writable: dict[bool, bool] = {}

    def phase(argv: list[str], cwd: Path, environment: dict[str, str]) -> Any:
        agent_code = argv[-1].endswith("check_phase(True)")
        git_writable[agent_code] = any(
            path.stat().st_mode & 0o222
            for path in [cwd / "transform", cwd / ".git", *(cwd / ".git").rglob("*")]
        )
        bad = cwd / "bad.yml"
        time.sleep(0.02)  # a check writes ticks after the snapshot, never within it
        if agent_code:
            (cwd / "transform/target.txt").write_text("built\n")
        elif write == "same_bytes":
            bad.write_text(bad.read_text())
        elif write == "swap_back":
            original = bad.read_text()
            bad.write_text("---\na: 1\n")
            bad.chmod(0o444)
            bad.chmod(0o644)
            bad.write_text(original)
        elif write == "new_file":
            (cwd / ".sqlfluff").write_text("[sqlfluff]\n")
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(grading, "run_command", phase)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.check_phases(root) is (write is None)
    refused = {
        None: [],
        "same_bytes": ["a file check changed the graded project: bad.yml"],
        "swap_back": ["a file check changed the graded project: bad.yml"],
        "new_file": ["a file check changed the graded project: ., .sqlfluff"],
    }[write]
    assert refused == grading.REFUSALS
    assert git_writable == {False: False, True: True}
    assert (root / "bad.yml").read_text() == "---\na: 1\na: 2\n"
