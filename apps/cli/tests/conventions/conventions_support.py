import subprocess
import sys
from pathlib import Path

from metrics_book.dbt_packages import package_git_environment


def run_check(root: Path, *paths: Path) -> subprocess.CompletedProcess[str]:
    repository = subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"],
        cwd=root,
        env=package_git_environment(),
        capture_output=True,
        check=False,
    )
    if repository.returncode != 0:
        subprocess.run(
            ["git", "init", "-q"],
            cwd=root,
            env=package_git_environment(),
            capture_output=True,
            check=True,
        )
    return subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book.conventions", *map(str, paths)],
        cwd=root,
        env=package_git_environment(),
        text=True,
        capture_output=True,
        check=False,
        timeout=30,
    )
