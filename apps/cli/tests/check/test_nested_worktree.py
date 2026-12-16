"""mb check in a worktree that sits inside another checkout of its project, where
coding agents work by default."""

import json
import subprocess
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.cli import app

MODEL = "transform/models/acme/staging/stg_acme__orders.sql"


def git(root: Path, *arguments: str) -> None:
    subprocess.run(
        ["git", "-C", str(root), *arguments], check=True, capture_output=True
    )


def test_a_nested_worktree_plans_the_same_checks_as_a_separate_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    outer = tmp_path / "outer"
    testkit.project(outer, "acme")
    plans = []
    for worktree in (outer / ".claude/worktrees/inner", tmp_path / "apart"):
        git(outer, "worktree", "add", "--detach", str(worktree))
        model = worktree / MODEL
        model.parent.mkdir(parents=True, exist_ok=True)
        model.write_text("select 1 as order_id\n")
        monkeypatch.chdir(worktree)
        result = CliRunner().invoke(app, ["check", "--dry-run", "--json"])
        assert result.exit_code == 0, result.output
        plans.append(json.loads(result.stdout)["planned"])

    inner, apart = plans
    assert inner == apart
    assert {"dbt_rules", "staging_contracts", "sqlfluff_lint"} <= {
        each["name"] for each in inner
    }


def test_a_nested_worktree_leaves_the_outer_anonymous_access_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    outer = tmp_path / "outer"
    testkit.project(outer, "acme")
    worktree = outer / ".claude/worktrees/inner"
    git(outer, "worktree", "add", "--detach", str(worktree))
    (outer / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    monkeypatch.chdir(worktree)

    result = CliRunner().invoke(app, ["check", "--dry-run", "--json"])

    assert result.exit_code == 0, result.output
    assert "access/anonymous.yml" not in result.stdout
