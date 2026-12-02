"""Exercise the CLI against real Postgres, Cerbos and a listening API."""

import os
from pathlib import Path
from types import ModuleType


def test_ops_queries_json_carries_window(subprocess: ModuleType) -> None:
    repository = Path(__file__).resolve().parents[4]
    result = subprocess.run(
        [
            "pnpm",
            "--filter",
            "@metrics-book/api",
            "exec",
            "vitest",
            "run",
            "src/ops/cli-queries.test.ts",
            "--hookTimeout=240000",
        ],
        cwd=repository,
        env={
            **os.environ,
            "PATH": f"/opt/homebrew/opt/node@24/bin:{os.environ['PATH']}",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
