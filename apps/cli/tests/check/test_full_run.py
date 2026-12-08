"""A full run keeps every security test and the security end-to-end groups."""

import json
import runpy
from fnmatch import fnmatch
from pathlib import Path

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks.full_run import security_only
from metrics_book.checks.registry import Check, Invocation, register
from metrics_book.cli import app
from metrics_book.commands import check as check_command

ROOT = Path(__file__).resolve().parents[4]
PYTEST = ("uv", "run", "--frozen", "pytest", "-q", "-n", "4", "--dist", "loadgroup")
VITEST = ("pnpm", "--dir", "apps/web", "exec", "vitest", "run")


def _write(root: Path, *paths: str) -> None:
    for path in paths:
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text("")


def test_a_pytest_shard_runs_only_its_security_files(tmp_path: Path) -> None:
    _write(
        tmp_path,
        "pkg/tests/area/test_rule.py",
        "pkg/tests/area/rule_security_test.py",
        "pkg/tests/named_test.py",
        "pkg/tests/named_security_test.py",
    )
    argv = (
        *PYTEST,
        "pkg/tests/area",
        "pkg/tests/named_test.py",
        "pkg/tests/named_security_test.py",
    )
    planned, narrowed, left_out = security_only(
        tmp_path, [Invocation("pytest apps/cli: dev", "python", argv)]
    )
    assert narrowed == ["pytest apps/cli: dev"] and left_out == []
    assert planned[0].argv == (
        *PYTEST,
        "pkg/tests/area",
        "pkg/tests/named_security_test.py",
        "-o",
        "python_files=*_security_test.py",
    )


def test_a_shard_without_security_files_waits_for_a_release(tmp_path: Path) -> None:
    _write(
        tmp_path,
        "pkg/tests/area/test_rule.py",
        "pkg/tests/area/carved/out_security_test.py",
        "pkg/tests/named_test.py",
    )
    argv = (
        *PYTEST,
        "--ignore=pkg/tests/area/carved",
        "pkg/tests/area",
        "pkg/tests/named_test.py",
    )
    planned, narrowed, left_out = security_only(
        tmp_path, [Invocation("pytest stack/runner: lanes", "python", argv)]
    )
    assert (planned, narrowed, left_out) == ([], [], ["pytest stack/runner: lanes"])


def test_other_suites_and_projects_run_whole(tmp_path: Path) -> None:
    plan = [
        Invocation("vitest apps/api: routes", "typescript", (*VITEST, "src/rest/")),
        Invocation(
            "vitest apps/web: unit", "typescript", (*VITEST, "--project", "unit")
        ),
        Invocation("pytest apps/cli", "python", (*PYTEST, "apps/cli")),
        Invocation("ruff_check", "python", ("ruff", "check")),
    ]
    assert security_only(tmp_path, plan) == (plan, [], [])


@pytest.mark.parametrize(
    ("shard", "filters"),
    [
        ("stack_admin", ("src/admin/", "src/goals/", "src/home/")),
        ("stack_catalog", ("src/catalog/", "src/pages/", "src/reports/")),
    ],
)
def test_a_web_stack_shard_names_its_security_files(
    shard: str, filters: tuple[str, ...]
) -> None:
    name = f"vitest apps/web: {shard}"
    argv = (*VITEST, "--project", "stack", *filters)
    planned, narrowed, left_out = security_only(
        ROOT, [Invocation(name, "typescript", argv)]
    )
    if left_out:
        assert left_out == [name] and planned == []
        return
    files = planned[0].argv[len(VITEST) + 2 :]
    assert narrowed == [name] and planned[0].argv[: len(VITEST) + 2] == (
        *VITEST,
        "--project",
        "stack",
    )
    assert files and all(
        fnmatch(Path(file).name, "*_security_test*.stack.test.ts*")
        and file.startswith(filters)
        and (ROOT / "apps/web" / file).is_file()
        for file in files
    )


@pytest.mark.parametrize("release", [False, True])
def test_a_full_run_leaves_other_groups_and_files_to_a_release(
    repository: Repository,
    isolated_registry: None,
    monkeypatch: pytest.MonkeyPatch,
    release: bool,
) -> None:
    monkeypatch.setenv("MB_TEST_ROTATION", "all" if release else "")
    monkeypatch.setattr(check_command, "run_planned", lambda *a, **k: [])
    register(Check("known", "test", ("true",), lambda _: True, required=True))
    repository.write("stack/e2e/test_example.py", "")
    repository.write(
        "stack/e2e/e2e_selection.py",
        "GROUP_SECONDS = {'main_duckdb': 845, 'ops_duckdb': 590}\n"
        "OWN_CASE_MODULES = ()\n"
        "GROUP_STACKS = {'main_duckdb': None, 'ops_duckdb': None}\n"
        "FULL_RUN_GROUPS = frozenset({'main_duckdb'})\n",
    )
    result = CliRunner().invoke(app, ["check", "--all", "--e2e", "--dry-run", "--json"])
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    planned = {each["name"] for each in document["planned"]}
    assert "e2e main_duckdb" in planned
    assert ("e2e ops_duckdb" in planned) is release
    omitted = [each["name"] for each in document["left_out_by_design"]]
    assert ("e2e ops_duckdb" in omitted) is not release
    assert ("security_only" in document) is not release
    only = CliRunner().invoke(
        app, ["check", "--all", "--only", "e2e ops_duckdb", "--dry-run", "--json"]
    )
    assert only.exit_code == 0, only.output
    assert [each["name"] for each in json.loads(only.stdout)["planned"]] == [
        "e2e ops_duckdb"
    ]


def test_every_kept_group_is_a_planned_group() -> None:
    # stack/e2e/test_e2e_selection.py proves each security case's group is kept.
    selection = runpy.run_path(str(ROOT / "stack/e2e/e2e_selection.py"))
    assert selection["FULL_RUN_GROUPS"] <= selection["GROUP_SECONDS"].keys()
