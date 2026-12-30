import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path

from metrics_book.dbt_profile import NO_DOTENV
from metrics_book.dbt_rules.downloads import downloads_environment
from testkit import cache


def run_dbt(
    *arguments: str,
    cwd: Path | None = None,
    environment: Mapping[str, str] | None = None,
    check: bool = True,
    capture_output: bool = True,
    timeout: float = 120,
) -> subprocess.CompletedProcess[str]:
    """Run local dbt with private downloads, including cleanup on failure."""
    with downloads_environment(cache.CHECKOUT) as downloads:
        return subprocess.run(
            [sys.executable, "-m", "dbt.cli.main", *arguments],
            cwd=cwd,
            env={
                **(os.environ if environment is None else environment),
                **downloads,
                "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
                **NO_DOTENV,
            },
            stdin=subprocess.DEVNULL,
            text=True,
            check=check,
            capture_output=capture_output,
            timeout=timeout,
        )
