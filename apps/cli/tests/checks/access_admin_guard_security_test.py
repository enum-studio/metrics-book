import json
import subprocess
from pathlib import Path

import pytest
import testkit

from metrics_book.assets import ASSETS
from metrics_book.checks.access import check_admin_guard
from metrics_book.checks.registry import checks_for
from metrics_book.output.refusal import RefusalError


def policy_root(tmp_path: Path) -> Path:
    policies = tmp_path / "access/policies"
    policies.mkdir(parents=True)
    (policies / "admin.yaml").write_text(
        "apiVersion: api.cerbos.dev/v1\nresourcePolicy:\n"
        "  resource: admin\n  version: default\n  rules:\n"
        "    - actions: [manage_access]\n"
        "      effect: EFFECT_ALLOW\n      roles: [admin]\n"
    )
    return policies


def test_default_policy_proves_admin_guard(tmp_path: Path) -> None:
    policies = policy_root(tmp_path)
    (policies / "admin.yaml").write_bytes(
        (ASSETS / "project/access/policies/admin.yaml").read_bytes()
    )
    assert check_admin_guard(tmp_path) == []


def test_initialized_policies_prove_admin_guard(tmp_path: Path) -> None:
    root = tmp_path / "project"
    testkit.project(root, "guard_test")
    assert check_admin_guard(root) == []


@pytest.mark.parametrize(
    "replacement",
    [
        "roles: [viewer]",
        "roles: [admin, custom]",
        "roles: ['*']",
        "derivedRoles: [admin]",
        "roles: [admin]\n      condition: {match: {expr: request.principal.attr.ok}}",
    ],
)
def test_admin_grant_must_be_exact(tmp_path: Path, replacement: str) -> None:
    policies = policy_root(tmp_path)
    path = policies / "admin.yaml"
    path.write_text(path.read_text().replace("roles: [admin]", replacement))
    assert check_admin_guard(tmp_path)[0]["code"] == "access_admin_guard"


@pytest.mark.parametrize(
    "policy",
    [
        "resourcePolicy: {resource: admin, version: default, scope: extra, rules: []}",
        "resourcePolicy: {resource: '*', version: default, rules: []}",
        "principalPolicy: {principal: person, version: default, rules: []}",
        "rolePolicy: {role: custom, version: default, rules: []}",
        "resourcePolicy: {resource: admin, version: other, rules: []}",
        "resourcePolicy: {resource: admin, version: default, rules: "
        "[{actions: ['*'], effect: EFFECT_DENY, roles: [admin]}]}",
    ],
)
def test_overlays_and_unprovable_forms_refuse(tmp_path: Path, policy: str) -> None:
    policies = policy_root(tmp_path)
    (policies / "overlay.yaml").write_text(policy)
    assert check_admin_guard(tmp_path)


def test_conditional_admin_denial_refuses(tmp_path: Path) -> None:
    policies = policy_root(tmp_path)
    path = policies / "admin.yaml"
    path.write_text(
        path.read_text() + "    - actions: [manage_access]\n      effect: EFFECT_DENY\n"
        "      roles: [admin]\n      condition: {match: {expr: 'true'}}\n"
    )
    assert check_admin_guard(tmp_path)


def test_hidden_policy_cannot_stand_in_for_the_deployed_admin_policy(
    tmp_path: Path,
) -> None:
    policies = policy_root(tmp_path)
    (policies / "admin.yaml").rename(policies / ".admin.yaml")
    assert check_admin_guard(tmp_path)


def test_policy_directory_symlink_cannot_prove_deployed_access(tmp_path: Path) -> None:
    source = tmp_path / "source"
    policies = policy_root(source)
    project = tmp_path / "project"
    (project / "access").mkdir(parents=True)
    (project / "access/policies").symlink_to(policies, target_is_directory=True)
    assert check_admin_guard(project)


def test_guard_cannot_be_disabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    testkit.project(tmp_path / "project", "guard_test")
    root = tmp_path / "project"
    path = root / "stack.yml"
    path.write_text(path.read_text().replace("off: []", "off: [access_admin_guard]"))
    monkeypatch.chdir(root)
    with pytest.raises(RefusalError):
        checks_for([root / "AGENTS.md"], all=False)


def test_build_refuses_unproved_guard_before_docker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, repo_root: Path
) -> None:
    from typer.testing import CliRunner

    from metrics_book.cli import app

    root = tmp_path / "project"
    testkit.project(root, "guard_build")
    policy = root / "access/policies/admin.yaml"
    policy.write_text(policy.read_text().replace("manage_access", "other_action"))
    subprocess.run(["git", "init", "--quiet"], cwd=root, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Initialize",
        ],
        cwd=root,
        check=True,
    )
    monkeypatch.chdir(root)
    monkeypatch.setenv("DOCKER_HOST", f"unix://{root}/absent.sock")
    result = CliRunner().invoke(app, ["build", "--core", str(repo_root), "--json"])
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "access/policies"
    assert "manage_access" in refusal["rule"]


@pytest.mark.parametrize(
    "file,content",
    [
        (
            "access/policies/data.yaml",
            "resourcePolicy: {resource: dataset, rules: [{roles: [no_permissions]}]}",
        ),
        ("access/service_accounts.yml", "[{name: reader, roles: [no_permissions]}]"),
        (
            "semantic/apps/_meta.yaml",
            "apps: {report.html: {audience: [no_permissions], "
            "owner: data@example.com}}",
        ),
    ],
)
def test_no_permissions_is_reserved(tmp_path: Path, file: str, content: str) -> None:
    policy_root(tmp_path)
    path = tmp_path / file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    finding = check_admin_guard(tmp_path)[0]
    assert finding["code"] == "access.role_reserved"
    assert finding["value"] == "no_permissions"
    assert finding["suggestion"] == "Use a project role such as viewer."


@pytest.mark.parametrize(
    "content",
    ["[{name: alerts, roles: [viewer]}]", "[{name: reader, roles: [alerts]}]"],
)
def test_core_alerts_name_and_role_are_reserved(tmp_path: Path, content: str) -> None:
    policy_root(tmp_path)
    (tmp_path / "access/service_accounts.yml").write_text(content)
    [finding] = check_admin_guard(tmp_path)
    assert finding["code"] == "access.role_reserved"
    assert finding["value"] == "alerts"
    assert finding["field"] and finding["rule"] and finding["suggestion"]


def test_ask_ai_needs_a_policy_that_lets_someone_use_it(tmp_path: Path) -> None:
    root = tmp_path / "project"
    testkit.project(root, "guard_test")
    stack = root / "stack.yml"
    stack.write_text(
        stack.read_text()
        + "ask_in_search:\n  provider: anthropic\n  model: claude-sonnet-5-6\n"
    )

    [finding] = check_admin_guard(root)
    assert finding["code"] == "access_ask_policy"
    policy = str(finding["suggestion"]).split(":\n", 1)[1]

    path = root / "access/policies/ask_in_search.yaml"
    path.write_text(policy.replace("EFFECT_ALLOW", "EFFECT_DENY"))
    assert check_admin_guard(root)[0]["code"] == "access_ask_policy"
    path.write_text(policy)
    assert check_admin_guard(root) == []
