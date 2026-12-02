import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app


@pytest.mark.parametrize(
    "arguments",
    [
        ["owners", "set", "sales.net_sales", "person@example.com"],
        ["owners", "unset", "sales.net_sales"],
        ["access", "title", "person@example.com", "Finance lead"],
    ],
)
def test_owner_and_title_preview_is_offline(arguments: list[str]) -> None:
    result = CliRunner().invoke(app, [*arguments, "--dry-run", "--json"])
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["authorization_checked"] is False
    assert document["applied"] is False
    assert document["changed"] == []
    assert document["diff"]


@pytest.mark.parametrize(
    "arguments",
    [
        ["owners", "list"],
        ["owners", "list", "sales.net_sales"],
        ["owners", "set", "sales.net_sales", "person@example.com"],
        ["owners", "unset", "sales.net_sales"],
        ["follow", "sales.net_sales"],
        ["unfollow", "sales.net_sales"],
        ["follows"],
        ["access", "title", "person@example.com", "Finance lead"],
    ],
)
def test_commands_refuse_without_credentials(arguments: list[str]) -> None:
    result = CliRunner().invoke(
        app, [*arguments, "--url", "https://metrics.example.com", "--json"]
    )
    assert result.exit_code == 1, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    expected = (
        "access.scope_required"
        if arguments[0] == "access"
        or arguments[:2] in [["owners", "set"], ["owners", "unset"]]
        else "auth.missing"
    )
    assert refusal["code"] == expected
    assert {"code", "field", "value", "rule", "suggestion"} <= refusal.keys()
