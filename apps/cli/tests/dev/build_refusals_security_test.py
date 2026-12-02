import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app


def test_dev_build_documents_its_secret_preflight_refusals() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    command = next(
        c for c in json.loads(result.stdout)["commands"] if c["name"] == "dev up"
    )
    assert {"secrets.check", "secrets.refused"} <= set(command["refusal_codes"])


@pytest.mark.parametrize("name", ["check", "build", "dev up"])
def test_owner_parser_refusals_are_documented(name: str) -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    command = next(
        c for c in json.loads(result.stdout)["commands"] if c["name"] == name
    )
    assert {
        "codeowners.owner",
        "codeowners.syntax",
        "codeowners.pattern",
        "codeowners.encoding",
        "codeowners.size",
    } <= set(command["refusal_codes"])
