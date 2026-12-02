import json
import sys
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
from cli_support import Repository, link_node_packages
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.registry import Invocation, invocations
from metrics_book.cli import app
from metrics_book.commands.fmt import _list_different


def test_every_registered_file_operand_follows_end_of_options(
    repository: Repository,
) -> None:
    registry.load_checks()
    for check in registry._checks:
        if not any(registry.FILES in token for token in check.argv):
            continue
        invocation = invocations(
            replace(check, applies_to=lambda _: True, existing_files_only=False),
            [Path("--help"), Path("--config=x.py")],
        )[0]
        if check.name == "osv_python_packages":
            # These paths are option values, never standalone operands.
            assert invocation.argv[-2:] == (
                "--lockfile=requirements.txt:--help",
                "--lockfile=requirements.txt:--config=x.py",
            )
        else:
            assert invocation.argv[-3:] == ("--", "--help", "--config=x.py"), check.name
            assert invocation.argv.count("--") == 1, check.name


@pytest.mark.parametrize(
    ("name", "before", "after"),
    [
        ("--config=x.py", "x = {  'a':1}\n", 'x = {"a": 1}\n'),
        ("--config=x.json", '{"a":1}', '{ "a": 1 }\n'),
    ],
)
@pytest.mark.parametrize("mode", [[], ["--check"], ["--dry-run"]])
def test_formatters_treat_option_like_names_as_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    repo_root: Path,
    name: str,
    before: str,
    after: str,
    mode: list[str],
) -> None:
    project = tmp_path / "project"
    testkit.project(project, "acme")
    monkeypatch.chdir(project)
    link_node_packages(project, repo_root, ["prettier"], repo_root / "node_modules")
    (project / name).write_text(before)

    result = CliRunner().invoke(app, ["fmt", *mode, "--json", "--", name])

    assert result.exit_code == (1 if mode == ["--check"] else 0), result.output
    document = json.loads(result.stdout)
    formatters = {entry["name"]: entry["passed"] for entry in document["formatters"]}
    assert formatters["ruff" if name.endswith(".py") else "prettier"] == (
        mode != ["--check"]
    )
    assert (project / name).read_text() == (before if mode else after)
    if mode == ["--check"]:
        formatter = next(
            entry
            for entry in document["formatters"]
            if entry["name"] == ("ruff" if name.endswith(".py") else "prettier")
        )
        assert name in formatter["output_tail"]
    if mode == ["--dry-run"]:
        assert name in document["changed"]
        assert document["dry_run"] is True


def test_protected_base_is_planned_before_file_operands(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = tmp_path / "project"
    testkit.project(project, "acme")
    (project / ".github/CODEOWNERS").write_text("* @reviewer\n")
    monkeypatch.chdir(project)

    base = "origin/reviewed"
    result = CliRunner().invoke(
        app, ["check", "--protected-base", base, "--dry-run", "--json", "--jobs", "1"]
    )

    assert result.exit_code == 0, result.output
    planned = json.loads(result.stdout)["planned"]
    (sync,) = [item for item in planned if item["name"] == "sync_definitions"]
    position = sync["argv"].index("--")
    assert sync["argv"][position - 2 : position] == ["--protected-base", base]
    assert sync["argv"][position + 1 :]


def test_prettier_listing_rewrites_only_the_write_flag(tmp_path: Path) -> None:
    script = "import json,sys; print(json.dumps(sys.argv[1:]))"
    invocation = Invocation(
        "prettier",
        "format",
        (sys.executable, "-c", script, "--write", "--", "--write"),
    )

    result = _list_different(invocation, tmp_path)

    assert result.passed
    assert json.loads(result.output_tail) == ["--list-different", "--", "--write"]
