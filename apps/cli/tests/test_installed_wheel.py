"""The built wheel installs and runs with only the dependencies it declares.

The other wheel tests run the wheel's files on this test environment's Python,
which holds dev and workspace packages too, so they cannot see a dependency the
wheel's metadata leaves out. This one installs into an empty venv the lock's pins
for what the package declares, and then the wheel with no dependencies of its
own. uv sync installs from uv.lock's file URLs (--frozen), out of the cache this
test environment was synced from (--offline), so no index is reached and every
version is the lock's. An export installed with uv pip would look packages up
through index pages instead, which the cache may not hold.
"""

import os
import subprocess
import sys
from pathlib import Path

from cli_support import Shipped

# Importing every module finds an import of a package the wheel does not declare.
# A __main__ module runs mb when imported, and mb --help below runs it.
IMPORT_ALL = """
import importlib, pkgutil, metrics_book
for module in pkgutil.walk_packages(metrics_book.__path__, "metrics_book."):
    if not module.name.endswith(".__main__"):
        importlib.import_module(module.name)
"""


def run(argv: list[str], cwd: Path, environment: dict[str, str] | None = None) -> str:
    result = subprocess.run(
        argv,
        cwd=cwd,
        env=environment,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, (argv, result.stderr[-3000:])
    return result.stdout


def test_wheel_runs_with_only_its_declared_dependencies(
    shipped: Shipped, repo_root: Path, tmp_path: Path
) -> None:
    venv = tmp_path / "venv"
    python = str(venv / "bin/python")
    run(
        [
            "uv",
            "sync",
            "--frozen",
            "--offline",
            "--package",
            "metrics-book",
            "--no-dev",
            "--no-install-workspace",
            "--python",
            sys.executable,
            "--quiet",
        ],
        repo_root,
        {**os.environ, "UV_PROJECT_ENVIRONMENT": str(venv)},
    )
    run(
        [
            *("uv", "pip", "install", "--offline", "--no-deps", "--quiet"),
            *("--python", python, str(shipped.path)),
        ],
        tmp_path,
    )

    # Every requirement the wheel's metadata names is met by the lock's pins.
    run(["uv", "pip", "check", "--python", python], tmp_path)
    run([python, "-I", "-c", IMPORT_ALL], tmp_path)
    assert "Usage: mb" in run([str(venv / "bin/mb"), "--help"], tmp_path)
