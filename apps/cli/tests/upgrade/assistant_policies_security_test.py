"""mb upgrade gives a project from before the ceiling on assistants the shipped one,
which takes nothing away, and never replaces or adds to a project's own
(docs/specs/2026-12-23-what-an-assistant-may-do.md)."""

import json
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner
from upgrade_support import CORE, commit

from metrics_book.checks.assistants import assistant_findings
from metrics_book.cli import app
from metrics_book.commands.upgrade import run_upgrade
from metrics_book.init import access_files
from metrics_book.upgrade import ASSISTANT_POLICIES

RULES, SUITE = ASSISTANT_POLICIES


@pytest.fixture
def root(tmp_path: Path) -> Path:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    for relative in ASSISTANT_POLICIES:
        (root / relative).unlink()
    return root


def access(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in (root / "access").rglob("*")
        if path.is_file()
    }


def upgraded(root: Path) -> list[object]:
    done = run_upgrade(root, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert done.ok
    added = done.details["policies_added"]
    assert isinstance(added, list)
    return added


def test_a_project_without_it_gets_the_shipped_one_and_is_told(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    commit(root)
    before = access(root)
    assert assistant_findings(root) != []
    monkeypatch.chdir(root)
    shown = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run", "--json"])
    assert json.loads(shown.stdout)["policies_added"] == list(ASSISTANT_POLICIES)
    text = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run"]).output
    assert f"Added {RULES}, {SUITE}: what a person's assistant may do" in text
    assert "Secrets section" not in text
    assert access(root) == before
    assert upgraded(root) == list(ASSISTANT_POLICIES)
    shipped = access_files()
    assert access(root) == {
        **before,
        **{name: shipped[name].encode() for name in ASSISTANT_POLICIES},
    }
    assert assistant_findings(root) == []


@pytest.mark.parametrize("name", ["assistant.yaml", "people/agents.yml"])
def test_a_project_with_its_own_keeps_exactly_that(root: Path, name: str) -> None:
    path = root / "access/policies" / name
    path.parent.mkdir(exist_ok=True)
    path.write_text(access_files()[RULES].replace("EFFECT_ALLOW", "EFFECT_DENY"))
    commit(root)
    before = access(root)
    assert upgraded(root) == []
    assert access(root) == before


@pytest.mark.parametrize("own", ASSISTANT_POLICIES)
def test_a_file_of_that_name_is_not_replaced(root: Path, own: str) -> None:
    (root / own).write_text("# This project's own.\n")
    commit(root)
    before = access(root)
    assert upgraded(root) == [each for each in ASSISTANT_POLICIES if each != own]
    assert {name: access(root)[name] for name in before} == before


def test_nothing_is_written_beside_a_policy_that_does_not_read(root: Path) -> None:
    (root / "access/policies/broken.yaml").write_text("resourcePolicy: [")
    commit(root)
    assert upgraded(root) == []


def test_a_project_that_deleted_it_gets_it_back(root: Path) -> None:
    # Without it every assistant is refused and mb check too, so it is no way to close.
    (root / RULES).write_text(access_files()[RULES])
    commit(root)
    (root / RULES).unlink()
    commit(root)
    assert upgraded(root) == list(ASSISTANT_POLICIES)
