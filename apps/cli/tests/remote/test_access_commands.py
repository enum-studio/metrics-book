import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import store

ASSIGNMENT = "f6cce546-f39c-444e-9d01-65ab4af16c7a"


@pytest.mark.parametrize(
    "arguments",
    [
        [
            "assignments",
            "create",
            "--domain",
            "example.com",
            "--provider",
            "oidc",
            "--role",
            "viewer",
        ],
        [
            "invitations",
            "create",
            "--email",
            "a@example.com",
            "--provider",
            "oidc",
            "--role",
            "viewer",
        ],
        ["assignments", "edit", ASSIGNMENT, "--revision", "1", "--role", "viewer"],
        ["assignments", "revoke", ASSIGNMENT, "--revision", "1"],
        ["invitations", "revoke", ASSIGNMENT, "--revision", "1"],
        ["people", "suspend", "person", "--reason", "Requested by operator"],
        ["people", "unsuspend", "person"],
        ["password-link", "a@example.com"],
    ],
)
def test_access_write_preview_needs_no_login_or_connection(
    arguments: list[str],
) -> None:
    result = CliRunner().invoke(app, ["access", *arguments, "--dry-run", "--json"])
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["authorization_checked"] is False
    assert document["dry_run"] is True
    assert document["changed"] == []
    assert document["changes"]
    assert document["diff"]
    assert not store.credentials_path().parent.exists()


def test_access_preview_redacts_address_reason_and_attributes(tmp_path: Path) -> None:
    attributes = tmp_path / "attributes.json"
    attributes.write_text('{"regions": ["sensitive-region"]}')
    result = CliRunner().invoke(
        app,
        [
            "access",
            "assignments",
            "create",
            "--email",
            "private@example.com",
            "--provider",
            "oidc",
            "--role",
            "viewer",
            "--role",
            "sales_viewer",
            "--attributes",
            str(attributes),
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    assert "private@example.com" not in result.stdout
    assert "sensitive-region" not in result.stdout
    assert "sales_viewer" in result.stdout


def test_access_write_without_scope_refuses_before_target_or_connection() -> None:
    result = CliRunner().invoke(
        app,
        [
            "access",
            "people",
            "suspend",
            "unknown",
            "--reason",
            "Requested",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    document = json.loads(result.stdout)
    assert document["refusals"][0] == {
        "code": "access.scope_required",
        "field": "scope",
        "value": "",
        "rule": "access changes require access:write",
        "suggestion": "mb login --scopes access:write --url https://metrics.example.com",
    }


def test_password_link_preview_redacts_the_address_and_holds_no_link() -> None:
    result = CliRunner().invoke(
        app,
        ["access", "password-link", "private@example.com", "--dry-run", "--json"],
    )
    assert result.exit_code == 0, result.stdout
    assert "private@example.com" not in result.stdout
    assert "token=" not in result.stdout
    assert json.loads(result.stdout)["authorization_checked"] is False


def test_password_link_without_scope_refuses_before_any_request() -> None:
    result = CliRunner().invoke(
        app,
        [
            "access",
            "password-link",
            "a@example.com",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == "access.scope_required"
    assert "data" not in document or not document["data"]


def test_access_local_preview_and_help_exclude_remote_url() -> None:
    for command in ("bootstrap", "recover-admin"):
        help_result = CliRunner().invoke(app, ["access", command, "--help", "--json"])
        assert help_result.exit_code == 0, help_result.stdout
        assert '"--url"' not in help_result.stdout
        arguments = [
            "access",
            command,
            "--email",
            "a@example.com",
            "--provider",
            "oidc",
        ]
        if command == "recover-admin":
            arguments.extend(["--reason", "Operator recovery"])
        result = CliRunner().invoke(app, [*arguments, "--dry-run", "--json"])
        assert result.exit_code == 0, result.stdout
        assert json.loads(result.stdout)["authorization_checked"] is False
        assert "a@example.com" not in result.stdout
        if command == "recover-admin":
            assert "Operator recovery" not in result.stdout
