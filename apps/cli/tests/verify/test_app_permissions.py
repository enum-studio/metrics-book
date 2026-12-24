"""`mb verify` lists which roles gain or lose a permission of an app, from apps/
at the baseline's commit and at --sha."""

import json
import subprocess
from importlib import resources
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner
from verify_support import OLD_RUN, ORIGIN, SHA, Api

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.project.app_files import WITH_PERMISSION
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
NO_CHANGE = "No role gains or loses a permission"
CANCEL = (
    "operations:\n  cancel_order: {{path: /cancel, object: order, "
    "permission: {permission}{unmask}}}\n"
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

    def app(self, *permissions: str, name: str = "purchasing", more: str = "") -> None:
        text = APP.format(permissions="".join(permissions)) + more
        self.write(f"apps/{name}.yml", text)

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
        "as the policy own_desk narrows it [purchasing.approve]" in lines
    )
    assert (
        "  buyer gains: Create and change purchase orders "
        "(Purchasing, changes something) [purchasing.edit_orders]" in lines
    )
    assert (
        "  viewer loses: See purchase orders (Purchasing) [purchasing.see_orders]"
        in lines
    )
    # What was not evaluated is read before what was.
    assert lines[1].startswith("  Not evaluated: access/policies/actions/own_desk")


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
        "to none [purchasing.approve]" in permission_lines(report)
    )


def test_an_operation_moved_to_a_held_permission_is_listed(
    project: Project,
) -> None:
    project.app(SEE, EDIT, more=CANCEL.format(permission="edit_orders", unmask=""))
    before = project.commit()
    moved = CANCEL.format(permission="see_orders", unmask=", unmask: [personal]")
    project.app(SEE, EDIT, more=moved)

    report: dict[str, Any] = permission_changes(before, project.commit())

    assert (report["gains"], report["losses"]) == ([], [])
    lines = permission_lines(report)
    assert (
        "  See purchase orders (Purchasing), held by viewer: now covers "
        "operations.cancel_order, unmasking personal [purchasing.see_orders]" in lines
    )
    assert (
        "  Create and change purchase orders (Purchasing, changes something), "
        "held by finance_lead: no longer covers operations.cancel_order "
        "[purchasing.edit_orders]" in lines
    )
    assert not any(NO_CHANGE in line for line in lines)


def test_words_marks_and_unmask_of_a_permission_are_listed(project: Project) -> None:
    project.app(SEE, EDIT, more=CANCEL.format(permission="edit_orders", unmask=""))
    before = project.commit()
    changed = EDIT.replace("writes: true", "sensitive: true").replace(
        "Create and change", "Change"
    )
    opened = CANCEL.format(permission="edit_orders", unmask=", unmask: [personal]")
    project.app(SEE, changed, more=opened)

    report: dict[str, Any] = permission_changes(before, project.commit())

    assert (
        "  Change purchase orders (Purchasing, sensitive), held by finance_lead: "
        "operations.cancel_order unmasks personal, was nothing; was called "
        '"Create and change purchase orders"; no longer marked as changing '
        "something; now marked sensitive [purchasing.edit_orders]"
    ) in permission_lines(report)


def test_a_permission_opened_to_visitors_is_listed(project: Project) -> None:
    project.app(SEE)
    before = project.commit()
    project.app(SEE.replace("roles:", "guests: true, roles:"))

    lines = permission_lines(permission_changes(before, project.commit()))

    assert (
        "  See purchase orders (Purchasing, open to visitors of the demo), held by "
        "viewer: now open to visitors of the demo without a sign-in "
        "[purchasing.see_orders]"
    ) in lines


@pytest.mark.parametrize("unread", ["earlier", "later"])
def test_a_file_that_does_not_read_is_never_reported_as_unchanged(
    project: Project, unread: str
) -> None:
    def state(broken: bool) -> str:
        project.app(SEE)
        if broken:
            project.write("apps/purchasing.yml", "label: [\n")
        return project.commit()

    before, after = state(unread == "earlier"), state(unread == "later")

    report: dict[str, Any] = permission_changes(before, after)

    assert (report["compared"], report["complete"]) == (True, False)
    assert (report["gains"], report["losses"]) == ([], [])
    commit = before if unread == "earlier" else after
    reason = f"apps/purchasing.yml does not read at {commit[:12]}"
    assert report["not_compared_apps"] == {"purchasing": reason}
    lines = permission_lines(report)
    assert lines[1] == f"  Unread: purchasing: {reason}"
    assert not any(NO_CHANGE in line for line in lines)
    holds = [("viewer", "see_orders")] if unread == "earlier" else []
    assert _rows(report, "holds") == holds


def test_a_changed_policy_file_claims_only_what_the_app_files_give(
    project: Project,
) -> None:
    project.app(SEE)
    before = project.commit()
    project.write("access/policies/actions/own_desk.yaml", "apiVersion: v1\n")

    lines = permission_lines(permission_changes(before, project.commit()))

    assert lines[1].startswith("  Not evaluated: ")
    assert lines[2] == "  No file in apps/ gives or takes a role."
    assert not any(NO_CHANGE in line for line in lines)


@pytest.mark.parametrize("folder", ["no_stack_file", "link", "submodule"])
def test_a_folder_that_cannot_be_compared_is_not_an_empty_one(
    project: Project, folder: str
) -> None:
    project.app(SEE)
    before = project.commit()
    apps = project.root / "apps"
    if folder == "no_stack_file":
        (project.root / "stack.yml").unlink()
        after = project.commit()
        # The checkout is still the project's; only that commit is not.
        project.write("stack.yml", "name: permissions_test\n")
    else:
        apps.rename(project.root / "elsewhere")
        if folder == "link":
            apps.symlink_to("elsewhere")
            after = project.commit()
        else:
            project.git("add", "--all")
            gitlink = f"160000,{before},project/apps"
            project.git("update-index", "--add", "--cacheinfo", gitlink)
            project.git("commit", "-q", "-m", "submodule")
            after = project.git("rev-parse", "HEAD")

    report: dict[str, Any] = permission_changes(before, after)

    assert (report["compared"], report["complete"]) == (False, False)
    expected = "stack.yml" if folder == "no_stack_file" else "not a folder"
    assert expected in report["reason"]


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
    api.review_report["git_sha"] = after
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
        document = json.loads(result.stdout)
        assert [each["code"] for each in document["refusals"]] == (
            [codes.VERIFY_NUMBER_MOVED] if moved else []
        )
        assert _rows(document["app_permissions"], "gains") == [("buyer", "edit_orders")]
    else:
        assert (f"({codes.VERIFY_NUMBER_MOVED})" in result.output) is moved
        assert (
            "  buyer gains: Create and change purchase orders "
            "(Purchasing, changes something)" in result.output
        )


def _verify(*arguments: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["verify", *arguments, "--json"])
    return result.exit_code, json.loads(result.stdout)


def test_a_later_refusal_keeps_the_list(
    project: Project, tmp_path: Path, api: Api
) -> None:
    project.app(SEE)
    before = project.commit()
    project.app(SEE, EDIT)
    after = project.commit()
    baseline, body = tmp_path / "baseline.json", tmp_path / "pr.md"
    body.write_text("no section\n")
    api.add("sales", ("2026-01-01", "123.45"))
    api.git_sha = before
    taken = CliRunner().invoke(
        app, ["verify-baseline", "--out", str(baseline), "--url", ORIGIN]
    )
    assert taken.exit_code == 0, taken.output

    code, document = _verify(
        *("--sha", after, "--url", ORIGIN),
        *("--baseline", str(baseline), "--pr-body", str(body)),
    )

    assert code == 1
    assert document["refusals"][0]["code"] == codes.VERIFY_PR_BODY_UNREADABLE
    assert _rows(document["app_permissions"], "gains") == [
        ("finance_lead", "edit_orders")
    ]


def test_a_rollback_says_it_is_one(project: Project, tmp_path: Path, api: Api) -> None:
    project.app(SEE)
    commit = project.commit()
    baseline, body = tmp_path / "baseline.json", tmp_path / "pr.md"
    body.write_text("## expected_changes\nnone\n")
    api.add("sales", ("2026-01-01", "123.45"))
    api.git_sha = commit
    api.review_report["git_sha"] = commit
    taken = CliRunner().invoke(
        app, ["verify-baseline", "--out", str(baseline), "--url", ORIGIN]
    )
    assert taken.exit_code == 0, taken.output
    api.served = [OLD_RUN]

    code, document = _verify(
        *("--sha", commit, "--url", ORIGIN),
        *("--baseline", str(baseline), "--pr-body", str(body)),
    )

    assert code == 0, document
    report = document["app_permissions"]
    assert report["rollback"] is True
    lines = permission_lines(report)
    assert lines[1].startswith("  This is a rollback")
    assert not any(NO_CHANGE in line for line in lines)


def test_two_local_commits_are_compared_with_no_deployment(
    project: Project, api: Api, monkeypatch: pytest.MonkeyPatch
) -> None:
    project.app(SEE)
    before = project.commit()
    project.app(SEE, EDIT)
    after = project.commit()
    monkeypatch.delenv("MB_API_KEY")
    monkeypatch.delenv("MB_URL")

    code, document = _verify("--permissions-from", before, "--sha", after)

    assert code == 0, document
    assert _rows(document["app_permissions"], "gains") == [
        ("finance_lead", "edit_orders")
    ]
    code, document = _verify("--permissions-from", SHA, "--sha", after)
    assert (code, document["app_permissions"]["compared"]) == (2, False)
    code, document = _verify(
        "--permissions-from", before, "--sha", after, "--first-deploy"
    )
    assert (code, document["refusals"][0]["code"]) == (2, codes.USAGE)
    assert api.paths == []


# Every key of an app's file outside its permissions, before and after.
APP_KEYS: dict[str, tuple[object, object]] = {
    "label": ("Purchasing", "Buying"),
    "description": (None, "Orders to suppliers"),
    "owner": ("owner@example.com", "other@example.com"),
    "contract": ("trial-1", "trial-2"),
    "origin": ("https://purchasing.example.com", "https://elsewhere.example.com"),
    "service_account": (None, "purchasing_app"),
    "attributes": (["markets"], ["markets", "teams"]),
    "actions": (None, ["approve_order"]),
    "records": (None, ["supplier_note"]),
    "links": (None, [{"app": "suppliers", "opens": "supplier"}]),
    "feeds": (
        None,
        {
            "orders": {
                "path": "/feeds/orders",
                "key": "order_id",
                "columns": {"order_id": {"type": "text", "description": "The order"}},
            }
        },
    ),
    "work": (None, {"to_approve": {"label": "To approve", "screen": "orders"}}),
}
WHOLE: dict[str, object] = {
    "label": "Purchasing",
    "owner": "owner@example.com",
    "origin": "https://purchasing.example.com",
    "contract": "trial-1",
    "permissions": {"see_orders": {"label": "See orders", "roles": ["viewer"]}},
    "screens": {
        "orders": {"label": "Orders", "path": "/orders", "permission": "see_orders"}
    },
}


def test_every_key_of_an_app_file_has_a_case() -> None:
    path = resources.files("metrics_book") / "schemas" / "app.schema.json"
    keys = set(json.loads(path.read_text())["properties"])
    assert set(APP_KEYS) == keys - {"permissions", *WITH_PERMISSION}


@pytest.mark.parametrize("key", APP_KEYS)
def test_a_changed_key_of_the_app_is_listed_before_and_after(
    project: Project, key: str
) -> None:
    def state(value: object) -> str:
        document = {**WHOLE, key: value}
        if value is None:
            del document[key]
        # JSON reads as YAML.
        project.write("apps/purchasing.yml", json.dumps(document))
        return project.commit()

    earlier, later = APP_KEYS[key]
    before, after = state(earlier), state(later)

    report: dict[str, Any] = permission_changes(before, after)

    label = later if key == "label" else "Purchasing"
    assert report["app_changed"] == [
        {
            "app": "purchasing",
            "app_label": label,
            "key": key,
            "before": earlier,
            "after": later,
        }
    ]
    assert (report["gains"], report["losses"], report["changed"]) == ([], [], [])
    lines = permission_lines(report)
    was = "none" if earlier is None else json.dumps(earlier, sort_keys=True)
    now = json.dumps(later, sort_keys=True)
    assert f"  {label}: {key} changed from {was} to {now} [purchasing]" in lines
    assert not any(NO_CHANGE in line for line in lines)


@pytest.mark.parametrize("kept", [True, False], ids=["old_kept", "old_removed"])
def test_an_operation_moved_to_a_new_permission_says_what_that_one_covers(
    project: Project, kept: bool
) -> None:
    project.app(SEE, EDIT, more=CANCEL.format(permission="edit_orders", unmask=""))
    before = project.commit()
    tidy = EDIT.replace("edit_orders", "tidy_orders").replace(
        "Create and change", "Tidy"
    )
    moved = CANCEL.format(permission="tidy_orders", unmask=", unmask: [personal]")
    project.app(SEE, *([EDIT] if kept else []), tidy, more=moved)

    report: dict[str, Any] = permission_changes(before, project.commit())

    covered = [
        {"entry": "operations.cancel_order", "unmask": ["personal"], "changed": []}
    ]
    assert _rows(report, "gains") == [("finance_lead", "tidy_orders")]
    assert report["gains"][0]["covers"] == covered
    assert _rows(report, "losses") == (
        [] if kept else [("finance_lead", "edit_orders")]
    )
    assert (
        "  finance_lead gains: Tidy purchase orders (Purchasing, changes something): "
        "covers operations.cancel_order, unmasking personal [purchasing.tidy_orders]"
    ) in permission_lines(report)


def test_a_role_added_to_a_permission_says_what_it_covers(project: Project) -> None:
    cancel = CANCEL.format(permission="edit_orders", unmask=", unmask: [personal]")
    project.app(SEE, EDIT, more=cancel)
    before = project.commit()
    project.app(SEE, EDIT_BY_BUYER, more=cancel)

    report: dict[str, Any] = permission_changes(before, project.commit())

    assert (
        "  buyer gains: Create and change purchase orders (Purchasing, changes "
        "something): covers operations.cancel_order, unmasking personal "
        "[purchasing.edit_orders]"
    ) in permission_lines(report)


@pytest.mark.parametrize("renamed", [True, False], ids=["renamed", "moved"])
def test_a_move_does_not_hide_what_else_changed_in_the_entry(
    project: Project, renamed: bool
) -> None:
    cancel = CANCEL.format(permission="edit_orders", unmask="")
    project.app(SEE, EDIT, more=cancel)
    before = project.commit()
    to = "tidy_orders" if renamed else "see_orders"
    moved = CANCEL.format(permission=to, unmask="")
    kept = EDIT.replace("edit_orders", to) if renamed else EDIT
    project.app(SEE, kept, more=moved.replace("/cancel", "/pay"))

    report: dict[str, Any] = permission_changes(before, project.commit())

    rows = report["gains"][0]["covers"] if renamed else None
    changed = next((row for row in report["changed"] if row["permission"] == to), None)
    covers = rows or (changed and changed["covers_more"])
    assert covers == [
        {"entry": "operations.cancel_order", "unmask": [], "changed": ["path"]}
    ]
    assert any(
        "covers operations.cancel_order, which changed its path [" in line
        for line in permission_lines(report)
    )


def test_a_lost_permission_says_which_policy_narrowed_it(project: Project) -> None:
    project.app(SEE, APPROVE)
    before = project.commit()
    project.app(
        SEE,
        APPROVE.replace("approve", "sign", 1).replace(", policy: own_desk", ""),
    )

    lines = permission_lines(permission_changes(before, project.commit()))

    assert any(
        " loses: " in line and "as the policy own_desk narrows it" in line
        for line in lines
    )
    assert any(" gains: " in line and "narrows it" not in line for line in lines)
