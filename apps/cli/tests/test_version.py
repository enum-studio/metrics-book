"""`mb --version` answers with the version the code reports, which is the wheel's."""

import json
from importlib.metadata import version

from typer.testing import CliRunner

import metrics_book
from metrics_book.cli import app


def test_the_code_version_is_the_packages_version() -> None:
    assert metrics_book.__version__ == version("metrics-book")


def test_version_prints_the_installed_version() -> None:
    result = CliRunner().invoke(app, ["--version"])

    assert (result.exit_code, result.stdout) == (0, f"mb {metrics_book.__version__}\n")


def test_version_json_is_one_result_with_the_version() -> None:
    result = CliRunner().invoke(app, ["--version", "--json"])

    document = json.loads(result.stdout)
    assert result.exit_code == 0
    assert document["ok"] is True
    assert document["data"] == {"version": metrics_book.__version__}


def test_version_is_answered_before_any_command_runs() -> None:
    result = CliRunner().invoke(app, ["--version", "secrets", "run"])

    assert (result.exit_code, result.stdout) == (0, f"mb {metrics_book.__version__}\n")


def test_the_help_document_lists_the_version_flag() -> None:
    document = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)

    assert "--version" in [
        name for each in document["root_options"] for name in each["names"]
    ]
