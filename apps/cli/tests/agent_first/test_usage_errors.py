"""A usage error is a refusal document under --json, and Click's own text without."""

import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app

USAGE_ERRORS = [
    (["check", "--nosuch"], "check", "--nosuch"),
    (["templates", "show"], "templates show", "template_id"),
    (["dev", "logs", "api", "--tail", "many"], "dev logs", "--tail"),
    (["--nosuch"], "mb", "--nosuch"),
]


@pytest.mark.parametrize(("arguments", "command", "field"), USAGE_ERRORS)
def test_under_json_a_usage_error_is_one_refusal_document_and_exit_2(
    arguments: list[str], command: str, field: str
) -> None:
    result = CliRunner().invoke(app, [*arguments, "--json"])

    document = json.loads(result.stdout)
    refusal = document["refusals"][0]
    assert result.exit_code == 2
    assert (document["command"], document["ok"]) == (command, False)
    assert refusal["code"] == "usage"
    assert refusal["field"].lower() == field.lower()
    assert refusal["rule"]
    assert refusal["suggestion"].endswith(f"{command} --help".replace("mb ", ""))


def test_without_json_the_usage_error_keeps_clicks_own_output() -> None:
    result = CliRunner().invoke(app, ["check", "--nosuch"])

    assert result.exit_code == 2
    assert result.stdout == ""
    assert "No such option" in result.stderr
    assert "{" not in result.stderr


def test_a_command_that_runs_is_unchanged_by_the_usage_handling() -> None:
    result = CliRunner().invoke(app, ["templates", "list", "--json"])

    assert (result.exit_code, json.loads(result.stdout)["ok"]) == (0, True)
