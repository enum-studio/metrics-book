"""mb upgrade gives a project from before the Secrets section its policies, says so,
and never replaces or adds to a project's own (S11 of
docs/specs/2026-12-15-secrets-screen.md)."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner
from upgrade_support import CORE, commit

from metrics_book import upgrade
from metrics_book.cli import app
from metrics_book.commands.upgrade import run_upgrade
from metrics_book.dbt_packages import package_git_environment
from metrics_book.init import access_files
from metrics_book.upgrade import SECRET_POLICIES, apply_upgrade, plan_upgrade

CHANGELOG = f"## {CORE} (2026-12-15)\nInitial release\n"
RULES, READERS, _ = SECRET_POLICIES


def git(root: Path, *arguments: str) -> None:
    subprocess.run(
        ["git", *arguments],
        cwd=root,
        env=package_git_environment(),
        check=True,
        capture_output=True,
    )


@pytest.fixture
def root(tmp_path: Path) -> Path:
    """A project as a core before the Secrets section left it, with a history
    that never held its policies."""
    root = testkit.project(tmp_path / "project", "upgrade_test")
    for relative in SECRET_POLICIES:
        (root / relative).unlink()
    shutil.rmtree(root / ".git")
    git(root, "init", "-q", "-b", "main")
    return root


def tree(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in (root / "access").rglob("*")
        if path.is_file()
    }


def test_a_project_without_them_gets_the_shipped_ones_and_is_told(root: Path) -> None:
    commit(root)
    before = tree(root)
    planned = run_upgrade(root, CORE, dry_run=True, check_runner=lambda _: (0, "{}"))
    assert planned.details["policies_added"] == list(SECRET_POLICIES)
    assert set(SECRET_POLICIES) <= set(planned.changed)
    assert tree(root) == before
    done = run_upgrade(root, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert done.ok
    assert done.details["policies_added"] == list(SECRET_POLICIES)
    assert done.details["policies_missing"] == []
    shipped = access_files()
    added = {name: shipped[name].encode() for name in SECRET_POLICIES}
    assert tree(root) == {**before, **added}


@pytest.mark.parametrize(
    "own",
    [
        *SECRET_POLICIES,
        "access/policies/secret.yml",
        "access/policies/people/secret_readers.yaml",
    ],
)
def test_a_project_with_any_of_them_keeps_exactly_its_own(root: Path, own: str) -> None:
    path = root / own
    path.parent.mkdir(exist_ok=True)
    path.write_text("# This project's own.\n")
    commit(root)
    before = tree(root)
    plan = plan_upgrade(root, CORE, changelog_text=CHANGELOG)
    assert apply_upgrade(root, plan).policies == ()
    assert tree(root) == before


def test_a_project_without_policies_gets_none(root: Path) -> None:
    shutil.rmtree(root / "access/policies")
    commit(root)
    plan = plan_upgrade(root, CORE, changelog_text=CHANGELOG)
    assert apply_upgrade(root, plan).policies == ()
    assert not (root / "access/policies").exists()


@pytest.mark.parametrize("merged", [False, True])
@pytest.mark.parametrize("had", [RULES, READERS])
def test_a_project_that_deleted_one_stays_closed_and_is_told(
    root: Path, monkeypatch: pytest.MonkeyPatch, had: str, merged: bool
) -> None:
    commit(root)
    git(root, "branch", "older")
    (root / had).write_text(access_files()[had])
    commit(root)
    (root / had).unlink()
    commit(root)
    if merged:
        # Both parents of the merge lack the file, so plain git log misses it.
        git(root, "switch", "-q", "older")
        git(root, "commit", "-q", "--allow-empty", "-m", "Work on the side")
        git(root, "merge", "-q", "--no-edit", "main")
    before = tree(root)
    monkeypatch.chdir(root)
    shown = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run", "--json"])
    assert shown.exit_code == 0, shown.output
    document = json.loads(shown.stdout)
    assert document["policies_added"] == []
    assert document["policies_missing"] == [RULES, READERS]
    text = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run"]).output
    assert "mb access policies sync" in text
    run_upgrade(root, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert tree(root) == before


@pytest.mark.parametrize("policy", [RULES, READERS])
@pytest.mark.parametrize("name", ["keys.yaml", "team/keys.yml", "keys.json"])
def test_a_project_with_one_under_another_name_gets_no_second(
    root: Path, policy: str, name: str
) -> None:
    path = root / "access/policies" / name
    path.parent.mkdir(exist_ok=True)
    text = access_files()[policy]
    if path.suffix == ".json":
        text = json.dumps(yaml.safe_load(text), indent=2)
    path.write_text(text)
    commit(root)
    before = tree(root)
    done = run_upgrade(root, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert done.details["policies_added"] == []
    assert done.details["policies_missing"] == []
    assert tree(root) == before


def test_a_shallow_clone_adds_nothing_and_is_told(root: Path, tmp_path: Path) -> None:
    # Its history cannot show whether the project closed the section.
    (root / RULES).write_text(access_files()[RULES])
    commit(root)
    (root / RULES).unlink()
    commit(root)
    clone = tmp_path / "clone"
    git(tmp_path, "clone", "-q", "--depth=1", root.as_uri(), str(clone))
    before = tree(clone)
    done = run_upgrade(clone, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert done.details["policies_added"] == []
    assert done.details["policies_missing"] == [RULES, READERS]
    assert tree(clone) == before


def test_a_git_that_cannot_say_whether_it_is_shallow_adds_nothing(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A git older than 2.15 prints the flag it does not know back.
    commit(root)
    asked = upgrade._git

    def old_git(where: Path, *arguments: str, accepted: tuple[int, ...] = (0,)) -> str:
        if "--is-shallow-repository" in arguments:
            return "--is-shallow-repository\n"
        return asked(where, *arguments, accepted=accepted)

    monkeypatch.setattr(upgrade, "_git", old_git)
    done = run_upgrade(root, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert done.details["policies_added"] == []
    assert done.details["policies_missing"] == [RULES, READERS]


def test_a_policy_linked_from_outside_the_project_gets_no_second(
    root: Path, tmp_path: Path
) -> None:
    shared = tmp_path / "shared/keys.yaml"
    shared.parent.mkdir()
    shared.write_text(access_files()[RULES])
    (root / "access/policies/keys.yaml").symlink_to("../../../shared/keys.yaml")
    commit(root)
    done = run_upgrade(root, CORE, dry_run=False, check_runner=lambda _: (0, "{}"))
    assert done.details["policies_added"] == []
    assert not (root / RULES).exists()
