import importlib
import json
import subprocess
import sys
import tomllib
from pathlib import Path
from types import ModuleType

import pytest
from typer.core import TyperCommand, TyperGroup
from typer.main import get_command
from typer.testing import CliRunner

from metrics_book.cli import CommandModuleError, app, build_app, console_app

GROUP = """
import typer

app = typer.Typer()


@app.command()
def list_all() -> None:
    print("listed")
"""
SINGLE = """
def command() -> None:
    print("ran")
"""


@pytest.mark.parametrize("args", [["--help"], ["--help", "--json"]])
def test_help_explains_an_uncertain_request_that_returns_404(args: list[str]) -> None:
    result = CliRunner().invoke(app, args)
    assert result.exit_code == 0
    assert "404" in result.stdout
    assert "enqueue again" not in result.stdout
    assert "do not submit again" in " ".join(result.stdout.lower().split())


def commands_package(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, modules: dict[str, str]
) -> ModuleType:
    package = tmp_path / name
    package.mkdir()
    (package / "__init__.py").write_text("")
    for module, source in modules.items():
        (package / f"{module}.py").write_text(source)
    monkeypatch.syspath_prepend(str(tmp_path))
    return importlib.import_module(name)


def test_a_module_with_an_app_becomes_a_group_and_one_with_a_command_becomes_a_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    package = commands_package(
        tmp_path, monkeypatch, "commands_ok", {"secrets": GROUP, "verify": SINGLE}
    )
    built = build_app(package)

    group_run = CliRunner().invoke(built, ["secrets", "list-all"])
    command_run = CliRunner().invoke(built, ["verify"])

    assert (group_run.exit_code, group_run.stdout.strip()) == (0, "listed")
    assert (command_run.exit_code, command_run.stdout.strip()) == (0, "ran")


@pytest.mark.parametrize(
    ("name", "modules", "message"),
    [
        (
            "commands_neither",
            {"helper": "X = 1\n"},
            r"commands_neither\.helper.*neither",
        ),
        ("commands_both", {"muddled": GROUP + SINGLE}, r"commands_both\.muddled.*both"),
    ],
)
def test_a_module_with_neither_or_both_fails_at_start_up_naming_the_module(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    modules: dict[str, str],
    message: str,
) -> None:
    package = commands_package(
        tmp_path, monkeypatch, name, {"verify": SINGLE, **modules}
    )

    with pytest.raises(CommandModuleError, match=message):
        build_app(package)


def test_a_named_command_builds_only_its_own_module(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    package = commands_package(
        tmp_path,
        monkeypatch,
        "commands_lazy",
        {"verify": SINGLE, "helper": "X = 1\n", "secrets": GROUP},
    )
    built = build_app(package, only="verify")

    run = CliRunner().invoke(built, ["verify"])

    assert (run.exit_code, run.stdout.strip()) == (0, "ran")
    assert "commands_lazy.helper" not in sys.modules
    assert "commands_lazy.secrets" not in sys.modules


def test_the_console_script_imports_only_the_command_it_runs() -> None:
    script = (
        "import sys\n"
        "from metrics_book import cli\n"
        "sys.argv = ['mb', 'login', '--help']\n"
        "try:\n"
        "    cli.main()\n"
        "except SystemExit as stop:\n"
        "    assert stop.code in (0, None), stop.code\n"
        "prefix = 'metrics_book.commands.'\n"
        "print(sorted(m for m in sys.modules if m.startswith(prefix)))\n"
    )
    shown = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, check=True
    ).stdout

    assert shown.strip().splitlines()[-1] == "['metrics_book.commands.login']"


@pytest.mark.parametrize(
    "arguments",
    [
        ["--help"],
        ["--help", "--json"],
        ["--version"],
        ["--version", "--json"],
        ["nonexistent-cmd"],
        ["secrets", "--bogus"],
        ["secrets", "--help"],
        ["ops", "rollback", "--help", "--json"],
        ["--json", "check"],
        [],
    ],
)
def test_the_console_script_answers_as_the_full_app(arguments: list[str]) -> None:
    full = CliRunner().invoke(app, arguments)
    console = CliRunner().invoke(console_app(arguments), arguments)

    assert (console.exit_code, console.output) == (full.exit_code, full.output)


def test_the_console_script_is_main() -> None:
    pyproject = tomllib.loads(
        (Path(__file__).parents[1] / "pyproject.toml").read_text()
    )

    assert pyproject["project"]["scripts"]["mb"] == "metrics_book.cli:main"


def leaf_commands(
    command: TyperCommand | TyperGroup, prefix: str
) -> list[tuple[str, TyperCommand | TyperGroup]]:
    if isinstance(command, TyperGroup):
        return [
            leaf
            for name, child in command.commands.items()
            for leaf in leaf_commands(child, f"{prefix} {name}")
        ]
    return [(prefix, command)]


def test_the_real_app_has_check_and_fmt_and_every_command_takes_json() -> None:
    leaves = dict(leaf_commands(get_command(app), "mb"))

    assert {"mb check", "mb fmt"} <= set(leaves)
    for name, command in leaves.items():
        options = {option for parameter in command.params for option in parameter.opts}
        assert "--json" in options, f"{name} has no --json"


@pytest.mark.parametrize("args", [["ops", "rollback", "--help"], ["--help", "--json"]])
def test_rollback_help_names_the_explicit_expectation(args: list[str]) -> None:
    result = CliRunner().invoke(app, args)
    assert result.exit_code == 0
    assert "--expect" in result.stdout
    if "--json" in args:
        command = next(
            command
            for command in json.loads(result.stdout)["commands"]
            if command["name"] == "ops rollback"
        )
        assert any("--expect" in option["names"] for option in command["options"])
        assert "ops.expected_run_required" in command["refusal_codes"]
    else:
        assert any(
            "--expect" in line and "uuid" in line.lower()
            for line in result.stdout.splitlines()
        )
