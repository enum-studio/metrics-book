"""A project fresh from mb init passes mb check --all, with nothing run in the
core's workspace: the tools come from mb's own environment, the scanners from Docker."""

from typing import Any

import pytest
from project_check_support import check_all, choose_review_owner
from typer.testing import CliRunner

from metrics_book.cli import app

# Each is a check that applies to the files mb init writes. A later issue may add
# checks of its own (the dbt rules); they have to pass here too.
APPLIES = {
    "project_files",
    "yamllint",
    "gitleaks_tree",
    "gitleaks_history",
    "trivy_config",
    "semgrep_core_rules",
}
# Each reads a package.json, pyproject.toml or lockfile, which a fresh project
# does not have: nothing for them to read, so they do not run.
NOT_THERE = ("prettier_check", "eslint", "tsc", "vitest", "mypy", "pytest", "osv")


@pytest.fixture(scope="module")
def fresh_checks(
    docker_engine: None,
    tmp_path_factory: pytest.TempPathFactory,
) -> tuple[int, dict[str, dict[str, Any]]]:
    root = tmp_path_factory.mktemp("fresh") / "acme"
    made = CliRunner().invoke(app, ["init", str(root), "--name", "acme", "--json"])
    assert made.exit_code == 0, made.output
    choose_review_owner(root)
    with pytest.MonkeyPatch.context() as patch:
        patch.chdir(root)
        return check_all()


def test_every_check_that_applies_to_a_fresh_project_passes(
    fresh_checks: tuple[int, dict[str, dict[str, Any]]],
) -> None:
    exit_code, checks = fresh_checks

    failed = {
        name: entry["output_tail"]
        for name, entry in checks.items()
        if not entry["passed"]
    }
    assert failed == {}
    assert exit_code == 0
    assert checks.keys() >= APPLIES


def test_the_checks_that_need_a_package_are_not_run_in_a_fresh_project(
    fresh_checks: tuple[int, dict[str, dict[str, Any]]],
) -> None:
    _, checks = fresh_checks

    assert [name for name in checks if name.startswith(NOT_THERE)] == []
