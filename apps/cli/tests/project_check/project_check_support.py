"""What the tests of mb check in a project share: editing its stack.yml, and
reading a run of `mb check --all`."""

import json
from pathlib import Path
from typing import Any

from cli_support import FakeRunner
from typer.testing import CliRunner

from metrics_book.cli import app


def turn_off(project: Path, *checks: str) -> None:
    """Lists checks under `checks: { off: [...] }` in the project's stack.yml."""
    stack = project / "stack.yml"
    text = stack.read_text()
    assert "  off: []\n" in text
    stack.write_text(text.replace("  off: []\n", f"  off: [{', '.join(checks)}]\n"))


def check_all(*, jobs: int = 4) -> tuple[int, dict[str, dict[str, Any]]]:
    """The exit code of `mb check --all` here and each check it ran, by name."""
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", str(jobs), "--json"])
    document = json.loads(result.stdout)
    return result.exit_code, {entry["name"]: entry for entry in document["checks"]}


def commands_run(fake_runner: FakeRunner) -> dict[str, list[str]]:
    """Each check `mb check --all` ran with the fake runner, and the command it ran."""
    # With one job the fake runner records commands in the order checks start.
    _, checks = check_all(jobs=1)
    started = sorted(checks, key=lambda name: checks[name]["start_order"])
    return dict(zip(started, fake_runner.calls, strict=True))


def choose_review_owner(root: Path) -> None:
    path = root / ".github/CODEOWNERS"
    path.write_text(
        path.read_text().replace("@your-github-handle", "@project-operator")
    )
