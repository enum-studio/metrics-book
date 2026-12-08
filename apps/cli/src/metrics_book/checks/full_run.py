"""What a full run keeps, so it fits 30 minutes on a 12-CPU machine.

A full run (`mb check --all`) keeps lint, types, the scanners, the unit
suites, every `*_security_test` file and the end-to-end groups that hold a
security test. The rest of the big pytest suites, the web stack tests outside
their security files, and the other end-to-end groups run on release runs,
which set MB_TEST_ROTATION=all (Martin, 8 December 2026). The light set and
`--only` select tests as before. Why and what each part saves:
docs/build/full-run-plan.md.
"""

import os
import subprocess
from collections.abc import Iterable, Sequence
from dataclasses import replace
from fnmatch import fnmatch
from pathlib import Path, PurePosixPath

from metrics_book.checks.registry import Invocation
from metrics_book.checks.shards import base_name
from metrics_book.output import codes

# Suites whose full-run shards run only their security files.
SECURITY_ONLY_PYTEST = frozenset({"pytest apps/cli", "pytest stack/runner"})
# Vitest suites whose project, named here, runs only its security files.
SECURITY_ONLY_VITEST = {"vitest apps/web": "stack"}
PYTHON_SECURITY = "*_security_test.py"
SCRIPT_SECURITY = "*_security_test*.ts*"


def release_rotation() -> bool:
    """Whether this run is a release's, which runs every test."""
    return os.environ.get("MB_TEST_ROTATION") == "all"


def full_run_groups(selection: dict[str, object]) -> frozenset[str]:
    groups = selection["FULL_RUN_GROUPS"]
    assert isinstance(groups, frozenset)
    return groups


def release_entries(names: Iterable[str]) -> list[dict[str, str]]:
    """`left_out_by_design` entries for what only a release runs."""
    return [
        {
            "name": name,
            "code": codes.CHECK_RELEASE_ONLY,
            "reason": (
                "a full run keeps every security test; the rest runs on "
                "release runs (Martin, 8 December 2026)"
            ),
            "suggestion": "Set MB_TEST_ROTATION=all to run it, as a release does",
        }
        for name in names
    ]


def security_only(
    root: Path, planned: Sequence[Invocation]
) -> tuple[list[Invocation], list[str], list[str]]:
    """The plan with each listed shard narrowed to its security files.

    Returns the plan, the shards narrowed, and the shards left out because
    they hold no security file.
    """
    kept: list[Invocation] = []
    narrowed: list[str] = []
    left_out: list[str] = []
    for each in planned:
        suite = base_name(each.name)
        if ": " not in each.name:
            kept.append(each)
            continue
        if suite in SECURITY_ONLY_PYTEST:
            argv = _pytest_security_argv(root, each.argv)
        elif (
            suite in SECURITY_ONLY_VITEST
            and _project(each.argv) == (SECURITY_ONLY_VITEST[suite])
        ):
            argv = _vitest_security_argv(root, Path(suite.split(" ", 1)[1]), each.argv)
        else:
            kept.append(each)
            continue
        if argv is None:
            left_out.append(each.name)
        else:
            kept.append(replace(each, argv=argv))
            narrowed.append(each.name)
    return kept, narrowed, left_out


def _pytest_security_argv(root: Path, argv: tuple[str, ...]) -> tuple[str, ...] | None:
    """pytest's argv collecting only security files, or None when it would find
    none. A named test file that is not one leaves the run; a folder stays and
    collects only `*_security_test.py` inside it."""
    ignored = [
        root / part.removeprefix("--ignore=")
        for part in argv
        if part.startswith("--ignore=")
    ]
    kept: list[str] = []
    found = False
    for part in argv:
        path = root / part
        if not part.startswith("-") and part.endswith(".py") and path.is_file():
            if fnmatch(path.name, PYTHON_SECURITY):
                kept.append(part)
                found = True
            continue
        kept.append(part)
        if part.startswith("-") or not path.is_dir():
            continue
        found = found or any(
            not any(file == each or each in file.parents for each in ignored)
            for file in path.rglob(PYTHON_SECURITY)
        )
    if not found:
        return None
    return (*kept, "-o", f"python_files={PYTHON_SECURITY}")


def _project(argv: tuple[str, ...]) -> str | None:
    return argv[argv.index("--project") + 1] if "--project" in argv else None


def _vitest_security_argv(
    root: Path, package: Path, argv: tuple[str, ...]
) -> tuple[str, ...] | None:
    """Vitest's argv naming the shard's security files of its project, or None.

    A shard's filters are its folders; the rest has none and excludes the
    other shards' folders. Each security file goes to the shard that would
    run it, given as a filter of its own.
    """
    start = argv.index("run") + 1
    head, rest = list(argv[:start]), list(argv[start:])
    excludes: list[str] = []
    filters: list[str] = []
    options: list[str] = []
    while rest:
        part = rest.pop(0)
        if part == "--exclude":
            excludes.append(rest.pop(0))
        elif part == "--project":
            options += [part, rest.pop(0)]
        elif part.startswith("-"):
            options.append(part)
        else:
            filters.append(part)
    tracked = subprocess.run(
        ["git", "ls-files", "-z", "--", package.as_posix()],
        cwd=root,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split("\0")
    files = sorted(
        PurePosixPath(each).relative_to(package.as_posix()).as_posix()
        for each in tracked
        if each
        and fnmatch(PurePosixPath(each).name, SCRIPT_SECURITY)
        and ".stack.test." in each
    )
    own = [
        file
        for file in files
        if (any(file.startswith(each) for each in filters) if filters else True)
        and not any(_excluded(file, each) for each in excludes)
    ]
    if not own:
        return None
    return (*head, *options, *own)


def _excluded(file: str, pattern: str) -> bool:
    """Whether a Vitest exclude such as `src/admin/**` covers file."""
    return fnmatch(file, pattern) or file.startswith(pattern.removesuffix("**"))
