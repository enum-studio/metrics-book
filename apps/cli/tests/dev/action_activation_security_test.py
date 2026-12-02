"""Connection actions activate the existing confined lane without any syncs."""

import json
import shlex
import subprocess
from itertools import pairwise
from pathlib import Path

import pytest
import yaml
from dev_support import COMMIT

from metrics_book.checks.cerbos import _compose_command, _server_refusal
from metrics_book.checks.project_files import main as check_project_files
from metrics_book.definition_digest import definition_digest
from metrics_book.dev.images import CoreImages, _project_layer_commands, base_images
from metrics_book.dev.workspace import locate
from metrics_book.init.compose import project_compose


@pytest.fixture
def action_project(acme: Path) -> Path:
    (acme / "actions").mkdir(exist_ok=True)
    (acme / "actions/create_task.yml").write_text(
        "label: Create task\nentity: customers.customer_id\nfields: []\n"
        "target: {connection: crm, operation: create_task}\nroles: [admin]\n"
    )
    (acme / "connections").mkdir(exist_ok=True)
    (acme / "connections/crm.yml").write_text(
        "kind: http\norigin: https://crm.example.com\n"
        "secret_names: [CONNECTION__CRM__TOKEN]\n"
        "allow: [{operation: create_task, method: POST, path: /tasks}]\n"
    )
    manifest = acme / "secrets.yml"
    manifest.write_text(
        "- name: CONNECTION__CRM__TOKEN\n  used_by: [jobs]\n"
        "  description: CRM task credential\n  required: true\n"
        "  rotate_days: 90\n"
    )
    assert not (acme / "syncs.yml").exists()
    return acme


def test_action_only_images_activate_jobs_without_api_sync_review(
    action_project: Path,
) -> None:
    commands = _project_layer_commands(
        locate(action_project),
        COMMIT,
        CoreImages("core:api", "core:jobs"),
        base_images(action_project / "compose.yml"),
    )
    arguments = {
        Path(command[command.index("--file") + 1]).stem: dict(
            value.split("=", 1)
            for flag, value in pairwise(command)
            if flag == "--build-arg"
        )
        for command in commands
    }
    assert list(arguments)[:2] == ["jobs", "api"]
    assert arguments["jobs"]["SYNC_ENABLED"] == "1"
    assert arguments["jobs"]["SYNC_DEFINITION_DIGEST"] == definition_digest(
        action_project
    )
    assert arguments["api"].get("SYNC_ENABLED", "0") == "0"
    assert "SYNC_DEFINITION_DIGEST" not in arguments["api"]
    assert arguments["api"]["JOBS_IMAGE"] == f"acme-jobs:{COMMIT}"
    assert "CONNECTION__CRM__TOKEN" in arguments["jobs"]["SECRET_NAMES"].split()
    assert "CONNECTION__CRM__TOKEN" not in arguments["api"]["SECRET_NAMES"].split()


def test_action_only_compose_repair_keeps_private_state(action_project: Path) -> None:
    refusal = _server_refusal(action_project)
    assert refusal is not None and "differs from what mb generates" in refusal
    repaired = subprocess.run(
        shlex.split(_compose_command(action_project)),
        capture_output=True,
        text=True,
        check=False,
    )
    assert repaired.returncode == 0, repaired.stderr
    assert _server_refusal(action_project) is None
    compose = yaml.safe_load((action_project / "compose.yml").read_text())
    assert compose["services"]["jobs"]["environment"]["SYNC_STATE_URI"] == (
        "file:///data/sync"
    )
    for service, config in compose["services"].items():
        mounts = [
            mount
            for mount in config.get("volumes", [])
            if isinstance(mount, dict) and mount.get("source") == "sync_state"
        ]
        assert bool(mounts) == (service == "jobs")


def test_action_only_compose_matches_existing_lane() -> None:
    assert project_compose("acme", connection_actions_enabled=True) == project_compose(
        "acme", syncs_enabled=True
    )


def test_record_actions_do_not_enable_outbound_lane(action_project: Path) -> None:
    action = action_project / "actions/create_task.yml"
    action.write_text(
        action.read_text().replace(
            "{connection: crm, operation: create_task}", "{records: customer_notes}"
        )
    )
    assert _server_refusal(action_project) is None
    commands = _project_layer_commands(
        locate(action_project),
        COMMIT,
        CoreImages("core:api", "core:jobs"),
        base_images(action_project / "compose.yml"),
    )
    assert not any("SYNC_ENABLED=1" in command for command in commands)
    assert "SYNC_STATE_URI" not in (action_project / "compose.yml").read_text()


def test_action_only_project_errors_keep_structured_refusals(
    action_project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    accounts = action_project / "access/service_accounts.yml"
    accounts.write_text("- name: broken\n")
    assert check_project_files([str(accounts)]) == 1
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert any("access/service_accounts.yml" in finding["file"] for finding in findings)
    assert all("code" in finding for finding in findings)


@pytest.mark.parametrize("channel", ["email", "slack"])
def test_notification_only_projects_activate_shared_lane(
    acme: Path, channel: str
) -> None:
    stack = acme / "stack.yml"
    stack.write_text(
        stack.read_text() + f"\nnotifications:\n  {channel}: true\n"
        "  email_from: metrics@example.com\n"
    )
    credential = (
        "NOTIFY__EMAIL__API_KEY" if channel == "email" else "NOTIFY__SLACK__TOKEN"
    )
    (acme / "secrets.yml").write_text(
        f"- name: {credential}\n  used_by: [jobs]\n"
        "  description: Notification credential\n  required: true\n  rotate_days: 90\n"
    )
    commands = _project_layer_commands(
        locate(acme),
        COMMIT,
        CoreImages("core:api", "core:jobs"),
        base_images(acme / "compose.yml"),
    )
    assert Path(commands[0][commands[0].index("--file") + 1]).stem == "jobs"
    assert "SYNC_ENABLED=1" in commands[0]
    assert f"SYNC_DEFINITION_DIGEST={definition_digest(acme)}" in commands[0]
    assert "SYNC_ENABLED=1" not in commands[1]
    arguments = [
        dict(
            value.split("=", 1)
            for flag, value in pairwise(command)
            if flag == "--build-arg"
        )
        for command in commands[:2]
    ]
    assert credential in arguments[0]["SECRET_NAMES"].split()
    assert credential not in arguments[1]["SECRET_NAMES"].split()
    assert _server_refusal(acme) is not None
    repaired = subprocess.run(
        shlex.split(_compose_command(acme)), capture_output=True, text=True, check=False
    )
    assert repaired.returncode == 0, repaired.stderr
    assert _server_refusal(acme) is None
    assert (acme / "compose.yml").read_text() == project_compose(
        "acme", syncs_enabled=True
    )


def test_sender_only_catalog_build_needs_no_reverse_etl_ownership(
    action_project: Path, tmp_path: Path
) -> None:
    from metrics_book.project.codeowners import CODEOWNERS_PATHS
    from metrics_book.sync_catalog import main

    for path in CODEOWNERS_PATHS:
        (action_project / path).unlink(missing_ok=True)
    output = tmp_path / "catalog"
    output.mkdir()
    assert main([str(action_project), COMMIT, "--output", str(output)]) == 0
    catalog = json.loads((output / "syncs.json").read_text())
    assert catalog["syncs"] == []
    assert catalog["definition_digest"] == definition_digest(action_project)
    assert not (output / "sync-deployment.json").exists()


def test_disabled_notification_channels_do_not_activate_lane(acme: Path) -> None:
    stack = acme / "stack.yml"
    stack.write_text(
        stack.read_text() + "\nnotifications: {email: false, slack: false}\n"
    )
    commands = _project_layer_commands(
        locate(acme),
        COMMIT,
        CoreImages("core:api", "core:jobs"),
        base_images(acme / "compose.yml"),
    )
    assert not any("SYNC_ENABLED=1" in command for command in commands)
    assert _server_refusal(acme) is None
