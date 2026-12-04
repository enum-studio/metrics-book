"""The four big suites run as area shards, and every test file runs in one of them."""

import json
import re
import subprocess
from fnmatch import fnmatch
from pathlib import Path, PurePosixPath

import pytest

from metrics_book.checks import registry
from metrics_book.checks.builtin import (
    AGENT_EVAL_SHARDS,
    STACK_TEST_SHARDS,
    SUITE_SHARDS,
)
from metrics_book.checks.registry import Invocation, checks_for, invocations
from metrics_book.checks.shards import Shard, base_name

ROOT = Path(__file__).resolve().parents[4]
PYTHON_TEST = re.compile(r"(test_.*|.*_test)\.py")
SCRIPT_TEST = re.compile(r".*(\.test|_security_test)\.tsx?")


def _tracked(package: Path) -> list[str]:
    """The package's tracked test files, relative to the package."""
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--", package.as_posix()],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split("\0")
    pattern = PYTHON_TEST if _python(package) else SCRIPT_TEST
    registry.load_checks()
    pytest_check = next(each for each in registry._checks if each.name == "pytest")
    ignored = [
        path.relative_to(package).as_posix()
        for path in pytest_check.package_ignores.get(package, ())
    ]
    files = (
        Path(each).relative_to(package).as_posix()
        for each in listed
        if each and pattern.fullmatch(Path(each).name)
    )
    return sorted(
        file for file in files if not any(_declares(path, file) for path in ignored)
    )


def _python(package: Path) -> bool:
    return (ROOT / package / "pyproject.toml").is_file()


def _declares(path: str, file: str) -> bool:
    if "*" in path:
        return PurePosixPath(file).full_match(path)
    return file == path or file.startswith(path.rstrip("/") + "/")


def _project(package: Path, file: str) -> str | None:
    """The Vitest project a file runs in, as far as the shards split by it.

    apps/api's serial and parallel projects split by the config's own lists,
    so a file outside the unit project is held to one parallel shard's paths:
    vitest runs it there or, when the config lists it as serial, in the serial
    shard, which runs that whole project.
    """
    if package == Path("apps/api"):
        unit = json.loads((ROOT / "apps/api/test/unit-files.json").read_text())
        return "unit" if file in unit else "parallel"
    if package == Path("apps/web"):
        return "stack" if ".stack.test." in file else "unit"
    return None


def _closeness(path: str) -> tuple[int, int]:
    """How closely a declared path names its files: deeper first, then the
    longer literal part, so a file or a narrow pattern wins over `tests/*.py`."""
    parts = path.rstrip("/").split("/")
    return len(parts), len(parts[-1].replace("*", ""))


def _owners(package: Path, shards: tuple[Shard, ...], file: str) -> list[str]:
    """The shards whose declared paths hold file most closely; a path inside
    another shard's folder carves it out. A whole project holds its own."""
    project = _project(package, file)
    closeness = {
        shard.name: max(
            [_closeness(path) for path in shard.paths if _declares(path, file)]
            + ([(0, 0)] if shard.rest and not shard.paths else []),
            default=None,
        )
        for shard in shards
        if shard.project == project
    }
    found = [each for each in closeness.values() if each is not None]
    return [name for name, each in closeness.items() if found and each == max(found)]


@pytest.mark.parametrize("package", sorted(SUITE_SHARDS), ids=str)
def test_every_test_file_is_declared_in_exactly_one_shard(package: Path) -> None:
    shards = SUITE_SHARDS[package]
    stale = [
        path
        for shard in shards
        for path in shard.paths
        if "*" not in path and not (ROOT / package / path).exists()
    ]
    assert not stale, f"{package}: remove these from SUITE_SHARDS: {stale}"
    files = _tracked(package)
    assert files
    owners = {file: _owners(package, shards, file) for file in files}
    nowhere = sorted(file for file, names in owners.items() if not names)
    twice = sorted(file for file, names in owners.items() if len(names) > 1)
    assert not nowhere, (
        f"{package}: add these test files' folder to a shard in "
        f"SUITE_SHARDS (checks/builtin.py): {nowhere}"
    )
    assert not twice, f"{package}: these sit in two shards: {twice}"


def _planned(package: Path) -> list[Invocation]:
    manifest = package / ("pyproject.toml" if _python(package) else "package.json")
    return [
        each
        for check in checks_for([manifest], all=False)
        if check.name in {"pytest", "vitest"}
        for each in invocations(check, [manifest])
        if base_name(each.name) == f"{check.name} {package.as_posix()}"
    ]


def _runs(package: Path, invocation: Invocation, file: str) -> bool:
    """Whether the planned command runs file, read the way pytest or vitest does."""
    argv = invocation.argv
    if "vitest" in argv:
        rest = list(argv[argv.index("run") + 1 :])
        project, filters, excludes = None, [], []
        while rest:
            token = rest.pop(0)
            if token in {"--maxWorkers", "--project", "--exclude"}:
                value = rest.pop(0)
                if token == "--project":
                    project = value
                elif token == "--exclude":
                    excludes.append(value)
            elif not token.startswith("-"):
                filters.append(token)
        return (
            project == _project(package, file)
            and (not filters or any(each in file for each in filters))
            and not any(fnmatch(file, each) for each in excludes)
        )
    full = (package / file).as_posix()
    paths = [token for token in argv if (ROOT / token).exists()]
    ignores = [
        token.removeprefix("--ignore=")
        for token in argv
        if token.startswith("--ignore=")
    ]
    return any(_declares(path, full) for path in paths) and not any(
        _declares(path, full) for path in ignores
    )


@pytest.mark.parametrize("package", sorted(SUITE_SHARDS), ids=str)
def test_every_test_file_runs_in_exactly_one_planned_shard(
    package: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    planned = _planned(package)
    assert {each.name.split(": ", 1)[1] for each in planned} == {
        shard.name for shard in SUITE_SHARDS[package]
    }
    files = _tracked(package)
    runs = {
        file: [each.name for each in planned if _runs(package, each, file)]
        for file in files
    }
    assert not [file for file, names in runs.items() if len(names) != 1], {
        file: names for file, names in runs.items() if len(names) != 1
    }


def _tracked_python(folder: Path) -> list[str]:
    """The Python test files tracked directly in folder, relative to it."""
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--", folder.as_posix()],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split("\0")
    return sorted(
        Path(each).relative_to(folder).as_posix()
        for each in listed
        if each and PYTHON_TEST.fullmatch(Path(each).name)
    )


CHECK_PARTS = {
    "stack_tests": (Path("stack/tests"), STACK_TEST_SHARDS),
    "pytest_agent_evals": (Path("apps/cli/tests/agent_evals"), AGENT_EVAL_SHARDS),
}


@pytest.mark.parametrize("name", sorted(CHECK_PARTS))
def test_every_file_of_a_split_check_runs_in_exactly_one_part(
    name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    root, parts = CHECK_PARTS[name]
    [check] = [each for each in registry._checks if each.name == name]
    planned = invocations(check, [root])
    assert {each.name for each in planned} == {f"{name}: {part.name}" for part in parts}
    stale = [
        path
        for part in parts
        for path in part.paths
        if "*" not in path and not (ROOT / root / path).exists()
    ]
    assert not stale, f"remove these from the parts of {name}: {stale}"
    files = _tracked_python(root)
    assert files
    runs = {
        file: [each.name for each in planned if _runs(root, each, file)]
        for file in files
    }
    assert not [file for file, names in runs.items() if len(names) != 1], {
        file: names for file, names in runs.items() if len(names) != 1
    }


@pytest.mark.parametrize("name", sorted(CHECK_PARTS))
def test_no_xdist_group_spans_parts_of_a_split_check(
    name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    root = CHECK_PARTS[name][0]
    [check] = [each for each in registry._checks if each.name == name]
    planned = invocations(check, [root])
    group_parts: dict[str, set[str]] = {}
    for file in _tracked_python(root):
        text = (ROOT / root / file).read_text()
        for group in re.findall(r"xdist_group\(\s*[\"']([^\"']+)[\"']", text):
            group_parts.setdefault(group, set()).update(
                each.name for each in planned if _runs(root, each, file)
            )
    if name == "pytest_agent_evals":
        assert "eval-image-properties" in group_parts
    assert not {g: sorted(n) for g, n in group_parts.items() if len(n) > 1}


def test_a_package_without_its_shard_folders_runs_whole(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A project, or a test's own repository, keeps the one package check.
    test = Path("apps/cli/tests/test_one.py")
    (tmp_path / test.parent).mkdir(parents=True)
    (tmp_path / "apps/cli/pyproject.toml").write_text("")
    (tmp_path / test).write_text("def test_one(): ...\n")
    monkeypatch.chdir(tmp_path)
    [check] = [each for each in checks_for([test], all=False) if each.name == "pytest"]
    [whole] = invocations(check, [test])
    assert whole.name == "pytest apps/cli"
    assert whole.argv[-1] == "apps/cli"


def test_light_runs_stay_per_package(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(ROOT)
    test = Path("apps/cli/tests/check/test_check_only.py")
    [check] = [each for each in checks_for([test], all=False) if each.name == "pytest"]
    [run] = invocations(check, [test], only_tests=True)
    assert run.name == "pytest apps/cli"
    assert run.argv[-1] == test.as_posix()


def _vitest_list(package: Path, arguments: tuple[str, ...]) -> list[str]:
    vitest = ("pnpm", "--dir", package.as_posix(), "exec", "vitest", "list")
    listed = subprocess.run(
        [*vitest, "--filesOnly", *arguments],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=120,
        check=True,
    )
    return [line for line in listed.stdout.splitlines() if line.startswith("[")]


@pytest.mark.parametrize("package", [Path("apps/api"), Path("apps/web")], ids=str)
def test_vitest_lists_every_file_in_exactly_one_shard(
    package: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Vitest's own selection, filters and --exclude included: a project with its
    # own exclude once dropped the rest shard's --exclude.
    monkeypatch.chdir(ROOT)
    every = _vitest_list(package, ())
    shards = []
    for invocation in _planned(package):
        tail = list(invocation.argv[invocation.argv.index("run") + 1 :])
        tail[tail.index("--maxWorkers") : tail.index("--maxWorkers") + 2] = []
        shards += _vitest_list(
            package, tuple(each for each in tail if not each.startswith("--reporter"))
        )
    assert sorted(shards) == sorted(every)
