import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.secrets.stored import check_review_owner

PATHS = (
    "access/",
    "transform/**/_groups.yml",
    "secrets.yml",
    "secrets/",
    "stack.yml",
    "alerts/",
    "apps/",
    "handlers/",
    "layouts/",
    "shell/",
    "styles.css",
    "actions/",
    "connections/",
    "conventions.yml",
    "standards/",
    "compose.yml",
    ".metrics_book/",
    ".github/",
    ".claude/",
    ".codex/",
    ".cursor/",
    ".devcontainer/",
    "jobs/",
    "pipelines/",
    "perf/",
)


@pytest.mark.parametrize("owner", [None, "@acme/data", "@A1-user/team_2-x-y", "@a"])
def test_init_names_the_reviewer_of_every_sensitive_path(
    tmp_path: Path, owner: str | None
) -> None:
    target = tmp_path / "acme"
    arguments = [] if owner is None else ["--code-owner", owner]
    result = CliRunner().invoke(app, ["init", str(target), *arguments, "--json"])

    assert result.exit_code == 0, result.output
    lines = (target / ".github/CODEOWNERS").read_text().splitlines()
    assert len(lines) == len(PATHS) + 2
    assert all(line.startswith("#") for line in lines[:2])
    assert "replace" in lines[1].lower()
    assert lines[2:] == [f"/{path} {owner or '@your-github-handle'}" for path in PATHS]
    assert ".github/CODEOWNERS" in json.loads(result.stdout)["changed"]
    if owner is not None:
        check_review_owner(target)


@pytest.mark.parametrize(
    "owner",
    [
        "nope",
        "@",
        "@-acme",
        "@acme/",
        "@acme/a/b",
        "@a\n/x",
        "@a-",
        "@a--b",
        "@a/team.x",
    ],
)
def test_invalid_owner_refuses_before_writing(tmp_path: Path, owner: str) -> None:
    target = tmp_path / "acme"
    result = CliRunner().invoke(
        app, ["init", str(target), "--code-owner", owner, "--json"]
    )

    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.INIT_CODE_OWNER,
        "--code-owner",
        owner,
    )
    assert refusal["rule"]
    assert "<your-github-handle>" in refusal["suggestion"]
    assert not target.exists()


def test_owner_and_lock_appear_in_dry_run_without_writing(tmp_path: Path) -> None:
    target = tmp_path / "acme"
    result = CliRunner().invoke(
        app, ["init", str(target), "--code-owner", "@acme/data", "--dry-run", "--json"]
    )

    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    assert {".github/CODEOWNERS", ".metrics_book/managed.lock.yml"} <= set(
        document["changed"]
    )
    assert "+/access/ @acme/data" in document["diff"]
    assert not target.exists()
