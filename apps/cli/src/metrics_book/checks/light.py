"""The light set plain `mb check` runs in the core: the tests a change calls for.

Many agents check at once, so in the core plain `mb check` runs only the changed
test files, the test file beside each changed source file, the tests that share
a changed support file, and the fast suite. `mb check --area` runs every test of
each changed area instead, and the full suite runs once, at the merge to main. A
project has no light set: there plain `mb check` stays the area run.

A Python file under a src/ folder is source, whatever its name. A test beside a
source file is one in the same folder, or for a Python package in its tests
folder at the same place below src/<package>: test_<name>.py, <name>_test.py or
<name>_security_test.py for Python, also with the package folder's name in front
there (tests/remote/test_remote_device.py for remote/device.py),
<name>.test.ts(x) or <name>_security_test.ts(x) for TypeScript. A command's
tests are the folder named for it: commands/check.py selects tests/check/, as
the tests run the command through the CLI. TESTS_ELSEWHERE names the few modules
whose tests sit in another folder. A changed conftest.py selects the tests of
its own folder; one at the root or under apps/cli/tests also selects the tests
in test_worker_isolation.py that read every fixture's scope and xdist group. A
changed *_support.py selects the tests in or below its folder that name it,
directly or through another support module there, and all tests of its own
folder when a conftest.py there or above names it. A support module named like a
test, such as test_rotation_support.py, is a test only when it defines one,
since pytest given a file without tests collects nothing and fails. stack/e2e is
left out, as --e2e runs it, and so is stack/e2e_real, the paid run on a real
account.
"""

import ast
import json
import re
import subprocess
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from pathlib import Path

from metrics_book.checks.builtin import (
    AGENT_EVALS,
    AGENT_EVALS_NODES,
    AGENT_EVALS_READERS,
)
from metrics_book.checks.files import package_of
from metrics_book.checks.registry import (
    AGENT_EVALS_CHECK,
    Check,
    Invocation,
    checks_for,
    invocations,
    workspace_members,
)
from metrics_book.checks.runner import child_environment
from metrics_book.project import ProjectError

FAST_SUITE = (
    Path("apps/cli/tests/agent_first"),
    Path("apps/cli/tests/dev/test_shipped_files.py"),
    Path("apps/cli/tests/test_help.py"),
)
# One test each of two long files, part of every light run. They hold each
# variable the api, the runner, an image or compose names to the lists of names a
# project may not declare, so a change in any of those folders can fail them.
# reserved_name_guards_security_test.py, in the fast suite, fails when either is
# no longer here, or no longer at the path named here.
FAST_NODES = (
    (
        Path("apps/cli/tests/secrets/host_launch_security_test.py"),
        "test_every_compose_interpolation_is_reserved_for_projects",
    ),
    (
        Path("apps/cli/tests/secrets/test_core_secrets.py"),
        "test_every_variable_a_core_container_reads_is_declared_or_not_a_secret",
    ),
)
# The checks that run every test of an area; the light set stands in for them.
AREA_TESTS = frozenset({"pytest", AGENT_EVALS_CHECK, "vitest", "stack_tests"})
NEVER_SELECTED = (Path("stack/e2e"), Path("stack/e2e_real"))

CHANGED = "changed"
BESIDE = "beside_changed_file"
SHARES_SUPPORT = "shares_changed_support_file"
READS = "reads_changed_agent_evals_file"
GUARDS = "guards_changed_check_registry"
SCOPES = "guards_changed_fixture_scopes"
FAST = "fast_suite"

# Modules whose tests sit in a folder named for an area, not beside them.
TESTS_ELSEWHERE: dict[Path, tuple[Path, ...]] = {
    Path("apps/cli/src/metrics_book/checks/brand.py"): (
        Path("apps/cli/tests/brand/brand_clean_security_test.py"),
        Path("apps/cli/tests/brand/test_brand_colours.py"),
    ),
    Path("apps/cli/src/metrics_book/conventions/check.py"): (
        Path("apps/cli/tests/check/test_check_owners.py"),
    ),
    Path("apps/cli/src/metrics_book/checks/conventions.py"): (
        Path("apps/cli/tests/conventions/test_conventions_check.py"),
    ),
    Path("apps/cli/src/metrics_book/checks/metric_values.py"): (
        Path("apps/cli/tests/metric_values/test_metric_values.py"),
    ),
    Path("apps/cli/src/metrics_book/project/metric_values.py"): (
        Path("apps/cli/tests/metric_values/test_metric_values.py"),
    ),
    Path("stack/runner/src/metrics_book_runner/jobs/catalog.py"): (
        Path("stack/runner/tests/catalog/test_catalog_job.py"),
        Path("stack/runner/tests/catalog/test_template_lineage.py"),
    ),
    # A helper of the kit_preview job, tested with the jobs.
    Path("stack/runner/src/metrics_book_runner/nav_preview.py"): (
        Path("stack/runner/tests/jobs/nav_preview_security_test.py"),
        Path("stack/runner/tests/jobs/test_nav_preview.py"),
        Path("stack/runner/tests/jobs/test_nav_starters.py"),
        Path("stack/runner/tests/jobs/test_nav_unfinished.py"),
    ),
    # Its selectors follow the page the web app draws.
    Path("stack/runner/src/metrics_book_runner/page_powerpoint_capture.py"): (
        Path("apps/web/src/pages/content.test.tsx"),
    ),
    # One example holds the api's count and the renderer's address to one spelling.
    Path("apps/api/src/services/page-export-address.ts"): (
        Path("stack/runner/tests/jobs/test_page_address.py"),
    ),
    Path("apps/api/src/services/page-export-address.example.json"): (
        Path("apps/api/src/services/page-export-address.test.ts"),
        Path("stack/runner/tests/jobs/test_page_address.py"),
    ),
    Path("stack/runner/src/metrics_book_runner/jobs/report_previews.py"): (
        Path("apps/api/src/services/page-export-address.test.ts"),
        Path("stack/runner/tests/jobs/test_page_address.py"),
    ),
}
# A change to a step of the chain can pass every test beside it and still lock or
# lose a column on the second run of an incremental model. This one test runs
# three chains and reads the mart as two people. The long one beside it, nine
# chains, is for the full suite, a release and a change to the file itself.
INCREMENTAL_CHAIN = Path("stack/runner/tests/jobs/incremental_chain_security_test.py")
INCREMENTAL_NODE = "test_people_read_the_same_after_a_later_run"
RUNNER = Path("stack/runner/src/metrics_book_runner")
INCREMENTAL_SOURCES = (
    RUNNER / "jobs/chain.py",
    RUNNER / "jobs/transform.py",
    RUNNER / "jobs/policy_tag_lineage.py",
    RUNNER / "jobs/publish.py",
    RUNNER / "artifacts.py",
    RUNNER / "catalog/dbt.py",
    RUNNER / "catalog/policy_tags.py",
    RUNNER / "warehouses/duckdb.py",
    RUNNER / "warehouses/lake.py",
    RUNNER / "warehouses/lake_catalog.py",
    RUNNER / "warehouses/lake_generation.py",
    RUNNER / "warehouses/publish_copy.py",
    RUNNER / "warehouses/serve_tables.py",
    RUNNER / "warehouses/serve_tables_child.py",
    # The lineage step's rules, which mb check shares.
    Path("apps/cli/src/metrics_book/project/column_tags.py"),
    Path("apps/cli/src/metrics_book/project/first_build.py"),
    # The dbt macros mb init writes into a project.
    Path("apps/cli/src/metrics_book/assets/project/generate_schema_name.sql"),
    Path("apps/cli/src/metrics_book/assets/project/profiling.sql"),
    Path("stack/runner/tests/jobs/fixtures/incremental_chain"),
    Path("stack/testkit/src/testkit/api.py"),
)
COMMANDS = Path("apps/cli/src/metrics_book/commands")

# These read the scope and xdist group of the fixtures every CLI conftest.py
# defines, so a scope change elsewhere fails them.
FIXTURE_SCOPE_GUARD = Path("apps/cli/tests/test_worker_isolation.py")
FIXTURE_SCOPE_NODES = (
    "test_expensive_module_fixture_closures_are_grouped",
    "test_module_fixtures_reach_the_loadgroup_scheduler",
)

PYTHON_TEST = re.compile(r"(test_.*|.*_test)\.py")
PYTHON_SUPPORT = re.compile(r"conftest\.py|.*_support\.py")
SCRIPT_TEST = re.compile(r".*[._]test\.(ts|tsx|mts|js|mjs)")
SCRIPT_SOURCE = frozenset({".ts", ".tsx"})


def api_unit_tests() -> list[Path]:
    manifest = Path("apps/api/test/unit-files.json")
    return (
        [Path("apps/api") / test for test in json.loads(manifest.read_text())]
        if manifest.is_file()
        else []
    )


@dataclass(frozen=True)
class Selected:
    path: Path
    reason: str
    # The changed file a test was selected for; None for a changed test or the
    # fast suite.
    source: Path | None = None
    # One test of the file, when the file itself is not selected.
    node: str | None = None

    @property
    def id(self) -> str:
        return (
            f"{self.path.as_posix()}::{self.node}"
            if self.node
            else self.path.as_posix()
        )


def is_test_code(path: Path) -> bool:
    """Code the setup guard scans: tests and their support, outside the layers."""
    return (
        path.suffix in {".py", ".ts", ".tsx"}
        and not any(part in {"fixtures", "node_modules"} for part in path.parts)
        and not path.is_relative_to("stack/testkit")
        and not path.is_relative_to("apps/api/test")
        and (
            bool({"tests", "test"}.intersection(path.parts))
            or path.is_relative_to("stack/e2e")
            or path.name == "conftest.py"
            or path.name.endswith("_support.py")
            or path.name.endswith((".test.ts", ".test.tsx", "_security_test.ts"))
        )
    )


def is_test(path: Path) -> bool:
    if path.suffix == ".py":
        return (
            "src" not in path.parts
            and bool(PYTHON_TEST.fullmatch(path.name))
            and (not PYTHON_SUPPORT.fullmatch(path.name) or _defines_tests(path))
        )
    return bool(SCRIPT_TEST.fullmatch(path.name))


def _defines_tests(path: Path) -> bool:
    """Whether a module defines what pytest collects by default at its top level.

    A file that cannot be read or parsed counts as a test, so a deleted file
    stays with the other deleted paths and pytest reports a syntax error.
    """
    try:
        tree = ast.parse(path.read_bytes(), filename=str(path))
    except (OSError, SyntaxError, ValueError):
        return True
    return any(
        (
            isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name.startswith("test")
        )
        or (isinstance(node, ast.ClassDef) and node.name.startswith("Test"))
        for node in tree.body
    )


def select_tests(paths: Sequence[Path]) -> list[Selected]:
    """The light set for the changed paths, each test with why it runs.

    Paths are relative to the repository root, which is the current directory.
    A test is listed once, under the first reason that selects it.
    """
    found: dict[tuple[Path, str | None], Selected] = {}

    def add(selected: Selected) -> None:
        if selected.path.is_file() or selected.path.is_dir():
            found.setdefault((selected.path, selected.node), selected)

    for path in paths:
        if path == Path("docs/build/test-cuts.md") or is_test_code(path):
            add(
                Selected(
                    Path("stack/testkit/tests/test_setup_guard.py"),
                    "guards_test_setup",
                    path,
                )
            )
        if any(path.is_relative_to(folder) for folder in NEVER_SELECTED):
            continue
        for reader in AGENT_EVALS_READERS.get(path, ()):
            add(Selected(reader, READS, path))
        for inputs, test, node in AGENT_EVALS_NODES:
            if path.suffix == ".py" and any(path.is_relative_to(i) for i in inputs):
                add(Selected(test, GUARDS, path, node))
        if path.name == "conftest.py" and (
            path.parent == Path(".") or path.is_relative_to("apps/cli/tests")
        ):
            for node in FIXTURE_SCOPE_NODES:
                add(Selected(FIXTURE_SCOPE_GUARD, SCOPES, path, node))
        if path.suffix == ".py" and PYTHON_SUPPORT.fullmatch(path.name):
            if path.is_file() and is_test(path):
                add(Selected(path, CHANGED))
            for test in _sharing(path):
                add(Selected(test, SHARES_SUPPORT, path))
        elif is_test(path):
            add(Selected(path, CHANGED))
        else:
            for test in _beside(path):
                add(Selected(test, BESIDE, path))
        if any(path.is_relative_to(source) for source in INCREMENTAL_SOURCES):
            add(Selected(INCREMENTAL_CHAIN, BESIDE, path, INCREMENTAL_NODE))
    if any(path.is_relative_to("apps/api") for path in paths):
        for path in api_unit_tests():
            add(Selected(path, "api_unit_project"))
    for path in FAST_SUITE:
        add(Selected(path, FAST))
    for path, node in FAST_NODES:
        add(Selected(path, FAST, node=node))
    return [
        each
        for (path, node), each in found.items()
        if node is None or (path, None) not in found
    ]


def light_invocations(
    selected: Sequence[Selected],
) -> tuple[list[Invocation], list[Path]]:
    """One test run per package that holds a selected test, and the tests no
    runner takes, such as a script test outside the node workspace."""
    tests = list(dict.fromkeys(each.path for each in selected))
    nodes: dict[Path, list[str]] = {}
    for each in selected:
        if each.node:
            nodes.setdefault(each.path, []).append(each.id)
    python = [test for test in tests if test.suffix == ".py" or test.is_dir()]
    members = workspace_members()
    scripts = [
        test
        for test in tests
        if test not in python
        and package_of(test, "package.json") in members
        and (not test.is_relative_to("apps/api") or test in api_unit_tests())
    ]
    evals = [test for test in python if test.is_relative_to(AGENT_EVALS)]
    runs = {
        "pytest": [test for test in python if test not in evals],
        AGENT_EVALS_CHECK: evals,
        "vitest": scripts,
    }
    found = {
        check.name: check
        for check in checks_for(tests, all=False)
        if check.name in runs
    }
    planned = [
        replace(
            invocation,
            name=f"light {invocation.name}",
            argv=(*invocation.argv[: -len(invocation.tests)], "--project", "unit"),
            services=frozenset(),
        )
        if invocation.name == "vitest apps/api"
        else replace(invocation, name=f"light {invocation.name}")
        for name, check in found.items()
        for invocation in _test_runs(check, runs[name], nodes)
    ]
    run = {
        Path(str(test).split("::")[0])
        for invocation in planned
        for test in invocation.tests
    }
    return planned, [test for test in tests if test not in run]


def _test_runs(
    check: Check, tests: list[Path], nodes: dict[Path, list[str]]
) -> list[Invocation]:
    def ids(test: Path) -> list[str]:
        return nodes.get(test, [test.as_posix()])

    if check.name != AGENT_EVALS_CHECK:
        named = [Path(each) for test in tests for each in ids(test)]
        return invocations(check, named, only_tests=True)

    return [
        replace(
            invocation,
            argv=(
                *invocation.argv[:-1],
                *(each for test in tests for each in ids(test)),
            ),
            tests=tuple(Path(each) for test in tests for each in ids(test)),
        )
        for invocation in invocations(check, tests, only_tests=True)
        if tests
    ]


def _sharing(path: Path) -> list[Path]:
    """The tests in or below a support file's folder that a change can reach.

    pytest loads a conftest.py without an import, so it reaches all of them. A
    support module reaches the files that name it, also as a script they start.
    """
    folder = [each for each in sorted(path.parent.glob("*.py")) if each.is_file()]
    tests = [each for each in folder if is_test(each)]
    if path.name == "conftest.py":
        return tests
    below = [each for each in sorted(path.parent.rglob("*.py")) if each.is_file()]
    above = [each / "conftest.py" for each in path.parents]
    text = {each: each.read_text() for each in (*below, *above) if each.is_file()}
    reached: set[Path] = set()
    waiting = [path]
    while waiting:
        named = re.compile(rf"\b{re.escape(waiting.pop().stem)}\b")
        for each in text.keys() - reached - {path}:
            if named.search(text[each]):
                reached.add(each)
                if each in above:
                    return tests
                if PYTHON_SUPPORT.fullmatch(each.name):
                    waiting.append(each)
    return [each for each in below if each in reached and is_test(each)]


def _beside(path: Path) -> Iterator[Path]:
    name = path.stem
    if path.suffix == ".py":
        names = (f"test_{name}.py", f"{name}_test.py", f"{name}_security_test.py")
        yield from (path.parent / each for each in names)
        package = package_of(path, "pyproject.toml")
        if package is not None and path.parts[len(package.parts)] == "src":
            below = path.parent.parts[len(package.parts) + 2 :]
            tests = package / "tests" / Path(*below)
            yield from (tests / each for each in names)
            if below:
                prefixed = f"{path.parent.name}_{name}"
                yield from (
                    tests / each
                    for each in (
                        f"test_{prefixed}.py",
                        f"{prefixed}_test.py",
                        f"{prefixed}_security_test.py",
                    )
                )
            # A folder of tests named for the module: every test there runs for a
            # command, and for any other module the tests that import it.
            folder = package / "tests" / name
            if folder.is_dir():
                dotted = ".".join(path.with_suffix("").parts[len(package.parts) + 1 :])
                parent, _, stem = dotted.rpartition(".")
                importing = re.compile(
                    rf"\b{re.escape(dotted)}\b"
                    rf"|from {re.escape(parent)} import [^\n]*\b{re.escape(stem)}\b"
                )
                yield from sorted(
                    test
                    for test in folder.glob("*.py")
                    if is_test(test)
                    and (path.parent == COMMANDS or importing.search(test.read_text()))
                )
    elif path.suffix in SCRIPT_SOURCE:
        for suffix in SCRIPT_SOURCE:
            yield path.parent / f"{name}.test{suffix}"
            yield path.parent / f"{name}_security_test{suffix}"
    yield from TESTS_ELSEWHERE.get(path, ())


def _collected_files(tests: Sequence[Path], marker: str) -> list[str]:
    """The test files that hold at least one test pytest selects with marker."""
    collection = subprocess.run(
        [
            "uv",
            "run",
            "--frozen",
            "pytest",
            "--rootdir=.",
            "--collect-only",
            "-q",
            "-m",
            marker,
            *(str(path) for path in tests),
        ],
        env=child_environment(),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if collection.returncode not in (0, 5):
        raise ProjectError(
            f"Test collection with -m {marker!r} failed: "
            + collection.stdout
            + collection.stderr
        )
    return sorted(
        {
            line.split("::")[0]
            for line in collection.stdout.splitlines()
            if "::" in line and line.split("::")[0].endswith(".py")
        }
    )


def without_docker(
    planned: Sequence[Invocation],
) -> tuple[list[Invocation], list[str]]:
    filtered, excluded = [], []
    for invocation in planned:
        if invocation.needs_docker:
            excluded.append(invocation.name)
        elif "pytest" in invocation.argv:
            docker = _collected_files(invocation.tests, "docker")
            excluded.extend(docker)
            # When every selected test needs Docker, pytest would collect
            # nothing, which the run reports as a package without tests.
            if docker and not _collected_files(invocation.tests, "not docker"):
                continue
            filtered.append(
                replace(
                    invocation,
                    argv=(*invocation.argv, "-m", "not docker"),
                    services=frozenset(),
                )
            )
        else:
            # A web test against a stack starts its containers itself.
            stack = [test for test in invocation.tests if ".stack.test." in test.name]
            if not stack:
                filtered.append(invocation)
                continue
            excluded.extend(test.as_posix() for test in stack)
            if len(stack) == len(invocation.tests):
                continue
            count = len(invocation.tests)
            filtered.append(
                replace(
                    invocation,
                    argv=(
                        *invocation.argv[:-count],
                        *(
                            each
                            for each in invocation.argv[-count:]
                            if ".stack.test." not in each
                        ),
                    ),
                    tests=tuple(test for test in invocation.tests if test not in stack),
                    services=frozenset(),
                )
            )
    return filtered, excluded
