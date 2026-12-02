from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.init.agents import managed_block
from metrics_book.output import codes


@pytest.mark.parametrize("surface", ["constant", "page", "check_help", "managed"])
def test_project_input_refusal_is_discoverable(repo_root: Path, surface: str) -> None:
    if surface == "constant":
        assert getattr(codes, "PROJECT_INPUT_TYPE", None) == "project.input_type"
    elif surface == "page":
        page = repo_root / "apps/docs/src/content/docs/reference/cli/refusal-codes.md"
        assert "| `project.input_type` | current |" in page.read_text()
    elif surface == "check_help":
        result = CliRunner().invoke(app, ["check", "--help"])
        assert result.exit_code == 0
        assert "project.input_type" in result.stdout
    else:
        assert "project.input_type" in managed_block()
