"""The built wheel installs and runs with only the dependencies it declares.

The other wheel tests run the wheel's files on this test environment's Python,
which holds dev and workspace packages too, so they cannot see a dependency the
wheel's metadata leaves out. This one installs into an empty venv the lock's pins
for what the package declares, and then the wheel with no dependencies of its
own. uv sync installs from uv.lock's file URLs (--frozen), out of the cache this
test environment was synced from (--offline), so no index is reached and every
version is the lock's. An export installed with uv pip would look packages up
through index pages instead, which the cache may not hold.

The lock leaves out one package that a dependency asks for, meteorjson, so the wheel
also has to run without it (docs/decisions/dependencies.md).
"""

import os
import re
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


# The one package the lock leaves out on purpose, and the only package that asks
# for it. dlt names it once per range of Python versions.
LEFT_OUT = re.compile(
    r"The package `dlt` requires `meteorjson[^`]*`, but it's not installed"
)


def unmet_requirements(python: str) -> list[str]:
    """Every requirement uv finds missing or at a wrong version, a line each."""
    checked = subprocess.run(
        ["uv", "pip", "check", "--python", python],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    _, found, problems = checked.stderr.partition("\nFound ")
    assert (checked.returncode, bool(found)) in {(0, False), (1, True)}, checked.stderr
    return problems.splitlines()[1:]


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

    # Every requirement the wheel's metadata names is met by the lock's pins, and
    # so is every one of theirs but meteorjson.
    unmet = unmet_requirements(python)
    assert unmet, "the lock holds meteorjson: remove LEFT_OUT and expect no gap"
    assert [line for line in unmet if not LEFT_OUT.fullmatch(line)] == []
    run([python, "-I", "-c", IMPORT_ALL], tmp_path)
    assert "Usage: mb" in run([str(venv / "bin/mb"), "--help"], tmp_path)
