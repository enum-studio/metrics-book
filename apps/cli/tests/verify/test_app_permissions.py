"""`mb verify` lists which roles gain or lose a permission of an app, from apps/
at the baseline's commit and at --sha."""

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner
from verify_support import ORIGIN, SHA, Api

from metrics_book.cli import app
from metrics_book.verify.app_permissions import permission_changes, permission_lines

APP = """label: Purchasing
owner: owner@example.com
origin: https://purchasing.example.com
contract: trial-1
permissions:
{permissions}
screens:
  orders: {{label: Orders, path: /orders, icon: factory, permission: see_orders}}
"""
SEE = "  see_orders: {label: See purchase orders, roles: [viewer]}\n"
EDIT = (
    "  edit_orders: {label: Create and change purchase orders, writes: true, "
    "roles: [finance_lead]}\n"
)
EDIT_BY_BUYER = EDIT.replace("[finance_lead]", "[buyer, finance_lead]")
APPROVE = (
    "  approve: {label: Approve orders, sensitive: true, roles: [buyer], "
    "policy: own_desk}\n"
)


class Project:
    """A project in a folder of a git repository, one commit for each state."""

    def __init__(self, repository: Path) -> None:
        self.repository = repository
        self.root = repository / "project"
        (self.root / "apps").mkdir(parents=True)
        (self.root / "stack.yml").write_text("name: permissions_test\n")
        self.git("init", "-q")

    def git(self, *arguments: str) -> str:
        options = (
            "user.name=Test",
            "user.email=test@example.com",
            "commit.gpgsign=false",
            "core.hooksPath=/dev/null",
        )
        flags = [part for option in options for part in ("-c", option)]
        return subprocess.run(
            ["git", "-C", str(self.repository), *flags, *arguments],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def write(self, relative: str, text: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def app(self, *permissions: str, name: str = "purchasing") -> None:
        self.write(f"apps/{name}.yml", APP.format(permissions="".join(permissions)))

    def commit(self) -> str:
        self.git("add", "--all")
        self.git("commit", "-q", "--allow-empty", "-m", "state")
        return self.git("rev-parse", "HEAD")


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Project:
    made = Project(tmp_path / "repository")
    monkeypatch.chdir(made.root)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    return made


def _rows(report: dict[str, Any], key: str) -> list[tuple[str, str]]:
    return [(row["role"], row["permission"]) for row in report[key]]


def test_roles_gain_and_lose_what_the_app_files_give(project: Project) -> None:
    project.app(SEE, EDIT)
    before = project.commit()
    project.app(EDIT_BY_BUYER, APPROVE, SEE.replace("[viewer]", "[]"))
    project.write("access/policies/actions/own_desk.yaml", "apiVersion: v1\n")
    after = project.commit()
    # What is not committed is not what was deployed.
    project.app(SEE)

    report: dict[str, Any] = permission_changes(before, after)

    # Sensitive first, as the access preview orders them.
    assert _rows(report, "gains") == [("buyer", "approve"), ("buyer", "edit_orders")]
    assert _rows(report, "losses") == [("viewer", "see_orders")]
    assert report["policy_files_changed"] == ["access/policies/actions/own_desk.yaml"]
    lines = permission_lines(report)
    assert (
        "  buyer gains: Approve orders (Purchasing, sensitive), "
        "as the policy own_desk narrows it" in lines
    )
    assert (
        "  buyer gains: Create and change purchase orders "
        "(Purchasing, changes something)" in lines
    )
    assert "  viewer loses: See purchase orders (Purchasing)" in lines


def test_a_new_and_a_removed_app_are_listed_whole(project: Project) -> None:
    project.app(SEE, name="suppliers")
    before = project.commit()
    (project.root / "apps/suppliers.yml").unlink()
    project.app(SEE, EDIT)
    report: dict[str, Any] = permission_changes(before, project.commit())

    assert [(row["app"], row["role"]) for row in report["gains"]] == [
        ("purchasing", "finance_lead"),
        ("purchasing", "viewer"),
    ]
    assert [(row["app"], row["role"]) for row in report["losses"]] == [
        ("suppliers", "viewer")
    ]


def test_a_changed_policy_is_listed_where_no_role_changes(project: Project) -> None:
    project.app(SEE, APPROVE)
    before = project.commit()
    project.app(SEE, APPROVE.replace(", policy: own_desk", ""))
    report: dict[str, Any] = permission_changes(before, project.commit())

    assert (report["gains"], report["losses"]) == ([], [])
    assert (
        "  Approve orders (Purchasing, sensitive): policy changed from own_desk "
        "to none" in permission_lines(report)
    )


def test_a_file_that_does_not_read_claims_no_gain(project: Project) -> None:
    project.write("apps/purchasing.yml", "label: [\n")
    before = project.commit()
    project.app(SEE, EDIT)
    after = project.commit()

    report: dict[str, Any] = permission_changes(before, after)

    assert (report["gains"], report["losses"]) == ([], [])
    reason = f"apps/purchasing.yml does not read at {before[:12]}"
    assert report["not_compared_apps"] == {"purchasing": reason}
    assert f"  Unread: purchasing: {reason}" in permission_lines(report)


def test_a_project_with_no_apps_says_nothing(project: Project) -> None:
    before = project.commit()
    report = permission_changes(before, project.commit())

    assert report["compared"] is True
    assert permission_lines(report) == []


def test_a_label_cannot_write_a_line_of_its_own(project: Project) -> None:
    before = project.commit()
    project.app(SEE.replace("See purchase orders", '"See\\n  viewer loses: all"'))
    report = permission_changes(before, project.commit())

    assert not any(
        line.startswith("  viewer loses") or "\n" in line
        for line in permission_lines(report)
    )


def test_what_cannot_be_compared_says_why(
    project: Project, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project.app(SEE)
    commit = project.commit()

    def reason(before: str | None, after: str) -> str:
        report = permission_changes(before, after)
        assert report["compared"] is False
        return str(report["reason"])

    assert "first deployment" in reason(None, commit)
    assert "full commit id" in reason(commit, "--output=x")
    assert "git fetch" in reason(commit, SHA)
    monkeypatch.chdir(tmp_path)
    assert "project's checkout" in reason(commit, commit)


@pytest.mark.parametrize("json_output", [True, False], ids=["json", "human"])
@pytest.mark.parametrize("moved", [False, True], ids=["passes", "fails"])
def test_verify_lists_them_whether_it_passes_or_not(
    project: Project, tmp_path: Path, api: Api, json_output: bool, moved: bool
) -> None:
    project.app(SEE, EDIT)
    before = project.commit()
    project.app(SEE, EDIT_BY_BUYER)
    after = project.commit()
    baseline, body = tmp_path / "baseline.json", tmp_path / "pr.md"
    body.write_text("## expected_changes\nnone\n")
    api.add("sales", ("2026-01-01", "123.45"))
    api.git_sha = before
    taken = CliRunner().invoke(
        app, ["verify-baseline", "--out", str(baseline), "--url", ORIGIN, "--json"]
    )
    assert taken.exit_code == 0, taken.output
    api.git_sha = after
    if moved:
        api.add("sales", ("2026-01-01", "200"))

    result = CliRunner().invoke(
        app,
        [
            *("verify", "--sha", after, "--url", ORIGIN),
            *("--baseline", str(baseline), "--pr-body", str(body)),
            *(["--json"] if json_output else []),
        ],
    )

    assert result.exit_code == int(moved), result.output
    if json_output:
        report = json.loads(result.stdout)["app_permissions"]
        assert _rows(report, "gains") == [("buyer", "edit_orders")]
    else:
        assert (
            "  buyer gains: Create and change purchase orders "
            "(Purchasing, changes something)" in result.output
        )
