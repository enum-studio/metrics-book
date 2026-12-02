import json
import re
import runpy
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.cli import app

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path("apps/cli/scripts/sync_cli_reference.py")
PAGE = Path("apps/docs/src/content/docs/reference/cli/commands.md")
MARKER = "<!-- cli-reference:generated -->"


@pytest.fixture
def sync() -> dict[str, Any]:
    return runpy.run_path(str(ROOT / SCRIPT))


def test_every_leaf_appears_once_with_its_help(sync: dict[str, Any]) -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0
    commands = json.loads(result.stdout)["commands"]
    page = (ROOT / PAGE).read_text()
    intro = page.split(MARKER)[0]
    rendered = sync["render"](intro)
    assert (
        "Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly." in rendered
    )
    assert "tableOfContents:\n  maxHeadingLevel: 4" in rendered
    assert re.findall(r"^#{2,4} `mb ([^`]+)`$", rendered, re.M) == [
        command["name"] for command in commands
    ]
    assert page == rendered
    for command in commands:
        section = rendered.split(f"`mb {command['name']}`\n\n", 1)[1]
        section = re.split(r"\n#{2,4} ", section)[0]
        assert command["summary"] in section
        assert command["example"] in section
        for option in command["options"]:
            assert all(name in section for name in option["names"])
            assert option["help"] in section
        assert all(f"`{code}`" in section for code in command["refusal_codes"])
    assert "mb fmt [OPTIONS] [PATHS...]" in rendered
    assert "mb secrets run [OPTIONS] COMMAND..." in rendered
    assert rendered.index("## sa\n") < rendered.index("### sa api-key\n")
    assert rendered.index("### sa api-key\n") < rendered.index(
        "#### `mb sa api-key create`"
    )


def test_render_changes_when_leaf_help_changes(
    sync: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    before = sync["render"]("Introduction.\n\n")
    command = next(each for each in app.registered_commands if each.name == "build")
    monkeypatch.setattr(
        command, "help", "Build images with changed help.\n\nExample: mb build --json"
    )
    after = sync["render"]("Introduction.\n\n")
    assert before != after
    assert "Build images with changed help." in after


def test_check_diffs_stale_page_without_writing_and_sync_keeps_intro(
    tmp_path: Path,
) -> None:
    script, page = tmp_path / SCRIPT, tmp_path / PAGE
    script.parent.mkdir(parents=True)
    page.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / SCRIPT, script)
    original = f"---\ntitle: Commands\n---\n\nOur introduction.\n\n{MARKER}\nStale.\n"
    page.write_text(original)

    def run(*flags: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(script), *flags],
            capture_output=True,
            text=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )

    stale = run("--check")
    assert stale.returncode == 1, stale.stderr
    finding = json.loads(stale.stdout.splitlines()[0])
    assert finding["code"] == "cli_reference.stale"
    assert "-Stale." in stale.stdout and "+" in stale.stdout
    assert str(PAGE) in stale.stdout
    assert page.read_text() == original
    written = run()
    assert written.returncode == 0, written.stderr
    assert page.read_text().startswith(original.split(MARKER)[0] + MARKER)
    assert page.read_text().count(MARKER) == 1
    assert "uv run python apps/cli/scripts/sync_cli_reference.py" in page.read_text()
    checked = run("--check")
    assert checked.returncode == 0, checked.stdout + checked.stderr
    assert checked.stdout == ""


def test_mb_check_json_reports_a_stale_reference_finding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repository = tmp_path
    page = repository / PAGE
    script = repository / SCRIPT
    page.parent.mkdir(parents=True)
    script.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / SCRIPT, script)
    page.write_text((ROOT / PAGE).read_text())
    subprocess.run(
        ["git", "init", "-b", "main"], cwd=repository, check=True, capture_output=True
    )
    subprocess.run(["git", "add", str(PAGE), str(SCRIPT)], cwd=repository, check=True)
    subprocess.run(
        ["git", "commit", "-m", "Start reference"],
        cwd=repository,
        check=True,
        capture_output=True,
    )
    page.write_text(
        page.read_text().replace(
            "Sign in with the same device flow as mb login.", "Stale generated help."
        )
    )
    subprocess.run(["git", "add", str(PAGE)], cwd=repository, check=True)
    monkeypatch.chdir(repository)

    result = CliRunner().invoke(app, ["check", "--staged", "--json"])

    assert result.exit_code == 1, (result.stdout, result.stderr, repr(result.exception))
    assert result.stdout, repr(result.exception)
    document = json.loads(result.stdout)
    (reference_check,) = [
        check for check in document["checks"] if check["field"] == "cli/cli_reference"
    ]
    (finding,) = reference_check["findings"]
    assert finding == {
        "file": PAGE.as_posix(),
        "line": None,
        "what": "generated CLI reference is stale",
        "code": "cli_reference.stale",
        "field": "cli_reference",
        "value": 2,
        "rule": "the generated reference matches mb --help --json",
        "suggestion": "uv run python apps/cli/scripts/sync_cli_reference.py",
    }
    assert f"{PAGE.as_posix()} (generated)" in reference_check["output_tail"]


def test_cli_area_runs_reference_check_only_in_core(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for path in (
        SCRIPT,
        PAGE,
        Path("apps/cli/src/metrics_book/output/help_document.py"),
    ):
        selected = [
            check
            for check in checks_for([path], all=False)
            if check.name == "cli_reference"
        ]
        assert len(selected) == 1
        assert selected[0].area == "cli"
        (invocation,) = invocations(selected[0], [path])
        assert invocation.argv == (sys.executable, "-I", str(SCRIPT), "--check")
    assert not [
        check
        for check in checks_for([Path("README.md")], all=False)
        if check.name == "cli_reference"
    ]
    monkeypatch.chdir(tmp_path)
    assert not [
        check
        for check in checks_for([SCRIPT], all=False)
        if check.name == "cli_reference"
    ]
