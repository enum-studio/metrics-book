"""No token may sit between `mb` and its command: an ask rule matches `mb secrets
run*`, so `mb --json secrets run` would get past it."""

import json
import sys
from pathlib import Path

import pytest
from secrets_support import Mb, Terminal
from typer.testing import CliRunner

from metrics_book.cli import app, main

NAME = "SOURCES__SHOPIFY__ACCESS_TOKEN"
ROOT_OPTIONS = [["--json"], ["--bogus"], ["--json", "--json"], ["--json", "-x"], ["--"]]


@pytest.mark.parametrize("before", ROOT_OPTIONS)
def test_a_root_option_before_a_command_is_refused_and_the_command_never_runs(
    keys_dir: Path, mb: Mb, terminal: Terminal, tmp_path: Path, before: list[str]
) -> None:
    terminal.value = "shpat_" + "ab12" * 8
    assert mb("set", NAME).exit_code == 0
    marker = tmp_path / "ran"
    arguments = [*before, "secrets", "run", "--only", NAME, "--", "touch", str(marker)]

    result = CliRunner().invoke(app, arguments)

    assert result.exit_code == 2
    assert not marker.exists()
    assert "comes before the command" in result.output


@pytest.mark.parametrize("before", ROOT_OPTIONS)
def test_the_console_script_refuses_a_root_option_and_runs_nothing(
    keys_dir: Path,
    mb: Mb,
    terminal: Terminal,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    before: list[str],
) -> None:
    terminal.value = "shpat_" + "ab12" * 8
    assert mb("set", NAME).exit_code == 0
    marker = tmp_path / "ran"
    arguments = [*before, "secrets", "run", "--only", NAME, "--", "touch", str(marker)]
    monkeypatch.setattr(sys, "argv", ["mb", *arguments])

    with pytest.raises(SystemExit) as stopped:
        main()

    shown = capsys.readouterr()
    assert stopped.value.code == 2
    assert not marker.exists()
    assert "comes before the command" in shown.out + shown.err


@pytest.mark.parametrize("before", ROOT_OPTIONS)
def test_a_root_option_before_secrets_remove_leaves_the_encrypted_file_alone(
    keys_dir: Path,
    mb: Mb,
    project: Path,
    terminal: Terminal,
    before: list[str],
) -> None:
    terminal.value = "shpat_" + "ab12" * 8
    assert mb("set", NAME).exit_code == 0
    file = project / "secrets/jobs.enc.yaml"
    stored = file.read_bytes()
    arguments = [*before, "secrets", "remove", NAME, "--container", "jobs"]

    result = CliRunner().invoke(app, arguments)

    assert result.exit_code == 2
    assert file.read_bytes() == stored
    assert "comes before the command" in result.output


def test_an_empty_first_word_is_a_usage_refusal_and_runs_nothing(
    keys_dir: Path, tmp_path: Path
) -> None:
    marker = tmp_path / "ran"

    result = CliRunner().invoke(
        app, ["", "secrets", "run", "--only", NAME, "--", "touch", str(marker)]
    )

    assert result.exit_code == 2
    assert isinstance(result.exception, SystemExit)
    assert not marker.exists()


def test_under_json_the_refusal_is_one_document_with_its_own_code(
    keys_dir: Path, tmp_path: Path
) -> None:
    marker = tmp_path / "ran"

    result = CliRunner().invoke(
        app, ["--json", "secrets", "run", "--only", NAME, "--", "touch", str(marker)]
    )

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"]) == (2, "usage.root_option")
    assert (
        refusal["suggestion"] == "put the option after the command: mb <command> --json"
    )
    assert not marker.exists()


@pytest.mark.parametrize(
    "arguments",
    [
        ["--help", "--json"],
        ["--json", "--help"],
        ["--help"],
        ["secrets", "list", "--json"],
    ],
)
def test_help_and_a_subcommands_own_options_still_work(
    keys_dir: Path, arguments: list[str]
) -> None:
    result = CliRunner().invoke(app, arguments)

    assert result.exit_code == 0, result.output
