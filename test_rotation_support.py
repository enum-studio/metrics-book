import os
import subprocess
from collections.abc import Sequence
from pathlib import Path

import pytest
from _pytest.mark.structures import ParameterSet

from metrics_book.checks.changes import ChangesError, change_base
from metrics_book.dbt_packages import package_git_environment

ROOT = Path(__file__).resolve().parent


def full_test(input_paths: Sequence[str], *, root: Path = ROOT) -> bool:
    def git(*arguments: str) -> str:
        try:
            return subprocess.check_output(
                ["git", *arguments], cwd=root, env=package_git_environment(), text=True
            )
        except subprocess.CalledProcessError as error:
            # What change_base expects of a failed command, as on a detached HEAD.
            raise ChangesError(f"git {arguments[0]}: {error}") from error

    base = os.environ.get("MB_TEST_ROTATION_BASE")
    if base is None:
        base = change_base(git)
    changed = git("diff", "--name-only", "--no-renames", base, "--", *input_paths)
    untracked = git("ls-files", "--others", "--exclude-standard", "--", *input_paths)
    return bool(os.environ.get("MB_TEST_ROTATION") == "all" or changed or untracked)


def rotation_cases(
    cases: Sequence[str],
    window: int,
    input_paths: Sequence[str],
    *,
    root: Path = ROOT,
) -> list[ParameterSet]:
    def git(*arguments: str) -> str:
        return subprocess.check_output(
            ["git", *arguments], cwd=root, env=package_git_environment(), text=True
        )

    if window < 1 or not cases or not input_paths:
        raise ValueError("Rotation needs cases, input paths and a positive window")
    if len(set(cases)) != len(cases):
        raise ValueError("Rotation needs unique case names")
    seed = int(
        os.environ.get("MB_TEST_ROTATION_SEED", git("rev-list", "--count", "HEAD"))
    )
    if seed < 0:
        raise ValueError("MB_TEST_ROTATION_SEED must be a nonnegative commit count")
    label = f"MB_TEST_ROTATION_SEED={seed}"
    print(label)
    ordered = sorted(cases)
    count = len(ordered)
    start = seed * window % count
    full = full_test(input_paths, root=root)
    selected = (ordered + ordered)[start : start + window]
    if full or window >= count:
        selected = ordered
    return [pytest.param(case, id=f"{case}-{label}") for case in selected]
