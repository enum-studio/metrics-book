import json
import os
from pathlib import Path
from types import ModuleType

from typer.testing import CliRunner

from metrics_book.cli import app


def test_usage_help_and_invalid_range() -> None:
    runner = CliRunner()
    help_result = runner.invoke(app, ["ops", "usage", "--help"])
    assert help_result.exit_code == 0
    for text in ("--since", "24h", "7d", "31d", "--url", "--json", "Refusal codes:"):
        assert text in help_result.stdout
    result = runner.invoke(app, ["ops", "usage", "--since", "1h", "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"


def test_usage_against_real_stack(subprocess: ModuleType) -> None:
    result = subprocess.run(
        [
            "pnpm",
            "--filter",
            "@metrics-book/api",
            "exec",
            "vitest",
            "run",
            "src/services/ops-usage.test.ts",
            "--hookTimeout=240000",
        ],
        cwd=Path(__file__).resolve().parents[4],
        env={
            **os.environ,
            "PATH": f"/opt/homebrew/opt/node@24/bin:{os.environ['PATH']}",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
