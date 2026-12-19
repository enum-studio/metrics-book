import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
from cli_support import FakeRunner, Repository
from typer.testing import CliRunner

from metrics_book.checks.builtin import TEST_REPORTER
from metrics_book.checks.light import (
    FAST_NODES,
    FAST_SUITE,
    INCREMENTAL_CHAIN,
    INCREMENTAL_NODE,
    INCREMENTAL_SOURCES,
    TESTS_ELSEWHERE,
    light_invocations,
    select_tests,
)
from metrics_book.cli import app
from metrics_book.commands import check as check_command

CORE = Path(__file__).resolve().parents[4]
EXAMPLE = CORE / "examples/ecommerce"


@pytest.fixture(autouse=True)
def fake_in_place(
    fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch, repository: Repository
) -> None:
    (repository.root / "node_modules").mkdir()
    (repository.root / "apps/api/node_modules").mkdir(parents=True)
    monkeypatch.setattr(check_command, "runner", fake_runner)


@pytest.fixture
def core(repository: Repository) -> Repository:
    """A checkout shaped like the core: no stack.yml, a CLI package, the fast suite."""
    repository.write("apps/cli/pyproject.toml")
    repository.write("apps/cli/src/metrics_book/checks/beside.py", "x = 1\n")
    repository.write("apps/cli/src/metrics_book/checks/alone.py", "x = 1\n")
    repository.write("apps/cli/tests/checks/test_beside.py", "def test_x(): ...\n")
    repository.write("apps/cli/tests/check/test_other.py", "def test_x(): ...\n")
    repository.write("apps/cli/tests/agent_first/test_fast.py", "def test_x(): ...\n")
    repository.write("apps/cli/tests/dev/test_shipped_files.py", "def test_x(): ...\n")
    repository.write("apps/cli/tests/test_help.py", "def test_x(): ...\n")
    repository.write("apps/api/test/unit-files.json", '["src/pure.test.ts"]\n')
    repository.write("apps/api/src/pure.test.ts", "export {};\n")
    repository.write("stack/tests/compose_security_test.py", "def test_x(): ...\n")
    repository.write("stack/compose.yml", "services: {}\n")
    repository.commit("core")
    repository.git("switch", "--quiet", "--create", "task")
    return repository


def selection(paths: list[str]) -> set[tuple[str, str, str | None]]:
    return {
        (
            each.path.as_posix(),
            each.reason,
            each.source.as_posix() if each.source else None,
        )
        for each in select_tests([Path(path) for path in paths])
    }


FAST = {(path.as_posix(), "fast_suite", None) for path in FAST_SUITE}


@pytest.mark.parametrize(
    "changed",
    [
        "apps/cli/tests/check/test_other.py",
        "stack/e2e/test_main.py",
        "apps/api/src/catalog.test.ts",
        "tools/conftest.py",
        "tools/custom_support.py",
        "docs/build/test-cuts.md",
    ],
)
def test_setup_guard_selected(core: Repository, changed: str) -> None:
    guard = "stack/testkit/tests/test_setup_guard.py"
    core.write(guard, "def test_shared_setup(): ...\n")
    assert (guard, "guards_test_setup", changed) in selection([changed])


def test_a_changed_source_file_selects_the_test_beside_it(core: Repository) -> None:
    source = "apps/cli/src/metrics_book/checks/beside.py"

    assert selection([source]) == FAST | {
        ("apps/cli/tests/checks/test_beside.py", "beside_changed_file", source)
    }


def test_a_changed_source_file_without_a_test_beside_it_selects_the_fast_suite(
    core: Repository,
) -> None:
    assert selection(["apps/cli/src/metrics_book/checks/alone.py"]) == FAST


def test_a_changed_test_file_is_selected(core: Repository) -> None:
    assert selection(["apps/cli/tests/check/test_other.py"]) == FAST | {
        ("apps/cli/tests/check/test_other.py", "changed", None)
    }


def test_no_change_selects_the_fast_suite(core: Repository) -> None:
    assert selection([]) == FAST


def test_a_typescript_test_sits_in_the_same_folder(repository: Repository) -> None:
    repository.write("apps/api/src/services/catalog.ts")
    repository.write("apps/api/src/services/catalog.test.ts")
    repository.write("apps/api/src/services/catalog_security_test.ts")

    assert selection(["apps/api/src/services/catalog.ts"]) == {
        (
            f"apps/api/src/services/{name}",
            "beside_changed_file",
            "apps/api/src/services/catalog.ts",
        )
        for name in ("catalog.test.ts", "catalog_security_test.ts")
    }


@pytest.mark.parametrize(
    "test", ["stack/e2e/test_stack.py", "stack/e2e_real/test_real.py"]
)
def test_end_to_end_and_real_account_tests_are_never_selected(
    repository: Repository, test: str
) -> None:
    # stack/e2e is --e2e's; stack/e2e_real spends money on a real account.
    repository.write(test)

    assert selection([test]) == set()


@pytest.mark.parametrize(
    ("source", "test"),
    [
        (
            "stack/runner/src/metrics_book_runner/jobs/restore_test.py",
            "stack/runner/tests/jobs/restore_test_security_test.py",
        ),
        (
            "apps/cli/src/metrics_book/checks/test_images.py",
            "apps/cli/tests/checks/test_test_images.py",
        ),
    ],
)
def test_a_source_module_with_a_test_like_name_is_source(
    monkeypatch: pytest.MonkeyPatch, source: str, test: str
) -> None:
    # The core's own modules: a Python file under src/ is source, whatever its name.
    monkeypatch.chdir(CORE)

    guard = {
        (
            "apps/cli/tests/agent_evals/verdict_security_test.py",
            "guards_changed_check_registry",
            source,
        )
        if source.startswith("apps/cli/src/metrics_book/checks/")
        else None
    } - {None}
    assert selection([source]) == (
        FAST
        | {(path.as_posix(), "fast_suite", None) for path, _ in FAST_NODES}
        | {(test, "beside_changed_file", source)}
        | guard
    )


def test_a_package_module_selects_tests_named_with_its_folder(core: Repository) -> None:
    source = "apps/cli/src/metrics_book/remote/device.py"
    core.write(source, "x = 1\n")
    core.write("apps/cli/tests/remote/test_remote_device.py", "def test_x(): ...\n")
    core.write(
        "apps/cli/tests/remote/remote_device_security_test.py", "def test_x(): ...\n"
    )

    assert selection([source]) == FAST | {
        ("apps/cli/tests/remote/test_remote_device.py", "beside_changed_file", source),
        (
            "apps/cli/tests/remote/remote_device_security_test.py",
            "beside_changed_file",
            source,
        ),
    }


def test_a_command_selects_the_tests_of_the_folder_named_for_it(
    core: Repository,
) -> None:
    source = "apps/cli/src/metrics_book/commands/check.py"
    core.write(source, "x = 1\n")
    core.write("apps/cli/tests/check/check_support.py", "x = 1\n")

    assert selection([source]) == FAST | {
        ("apps/cli/tests/check/test_other.py", "beside_changed_file", source)
    }


def test_every_module_tested_in_a_folder_named_for_it_selects_those_tests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A test in tests/<name>/ that imports a module <name>.py found nowhere
    # beside it must still run when that module changes.
    monkeypatch.chdir(CORE)
    listed = subprocess.run(
        ["git", "ls-files", "apps/*/src/*.py", "stack/*/src/*.py", "*/tests/*.py"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    folders: dict[str, set[Path]] = {}
    for name in listed:
        path = Path(name)
        if "tests" in path.parts and "fixtures" not in path.parts:
            folders.setdefault(path.parent.name, set()).add(path)
    missing = []
    for name in listed:
        module = Path(name)
        if "src" not in module.parts or module.name == "__init__.py":
            continue
        dotted = ".".join(module.with_suffix("").parts[module.parts.index("src") + 1 :])
        parent, _, stem = dotted.rpartition(".")
        importing = re.compile(
            rf"\b{re.escape(dotted)}\b|from {re.escape(parent)} import [^\n]*\b{stem}\b"
        )
        chosen = {each.path for each in select_tests([module])}
        missing += [
            f"{module} -> {test}"
            for test in sorted(folders.get(module.stem, ()))
            if test.name.startswith("test_") or test.stem.endswith("_test")
            if importing.search(test.read_text()) and test not in chosen
        ]
    assert missing == []


def test_a_module_tested_elsewhere_selects_those_tests(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(CORE)
    for module, tests in TESTS_ELSEWHERE.items():
        chosen = {each.path for each in select_tests([module])}
        assert set(tests) <= chosen, module


def test_the_chain_its_macros_and_fixtures_select_the_short_incremental_test(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(CORE)
    # A renamed file would otherwise drop its tests without a word.
    named = [
        *INCREMENTAL_SOURCES,
        *TESTS_ELSEWHERE,
        *(test for tests in TESTS_ELSEWHERE.values() for test in tests),
    ]
    assert [path for path in named if not path.exists()] == []
    assert f"def {INCREMENTAL_NODE}(" in INCREMENTAL_CHAIN.read_text()
    short = f"{INCREMENTAL_CHAIN.as_posix()}::{INCREMENTAL_NODE}"
    for changed in (
        "stack/runner/src/metrics_book_runner/jobs/policy_tag_lineage.py",
        "apps/cli/src/metrics_book/project/column_tags.py",
        "apps/cli/src/metrics_book/assets/project/generate_schema_name.sql",
        "stack/runner/tests/jobs/fixtures/incremental_chain/transform/models/marts/"
        "fct_customer_days.sql",
    ):
        planned, _ = light_invocations(select_tests([Path(changed)]))
        # Never the whole file: its other test takes nine chains.
        assert [
            token
            for invocation in planned
            for token in invocation.argv
            if INCREMENTAL_CHAIN.name in token
        ] == [short]


@pytest.mark.parametrize(
    "changed",
    [
        "apps/api/src/config.ts",
        "stack/runner/src/metrics_book_runner/context.py",
        "stack/compose.yml",
    ],
)
def test_a_new_variable_anywhere_runs_the_guards_of_reserved_names(
    monkeypatch: pytest.MonkeyPatch, changed: str
) -> None:
    monkeypatch.chdir(CORE)
    # A renamed test would otherwise leave the light set without a word.
    assert len(FAST_NODES) == 2
    assert [n for path, n in FAST_NODES if f"def {n}(" not in path.read_text()] == []
    planned, _ = light_invocations(select_tests([Path(changed)]))
    tokens = [token for invocation in planned for token in invocation.argv]
    for path, node in FAST_NODES:
        # The one test, never its whole file.
        assert [t for t in tokens if path.name in t] == [f"{path.as_posix()}::{node}"]


def test_a_changed_conftest_selects_the_tests_of_its_folder(core: Repository) -> None:
    changed = "apps/cli/tests/check/conftest.py"
    core.write(changed)
    core.write("apps/cli/tests/check/deeper/test_deeper.py", "def test_x(): ...\n")

    assert selection([changed]) == FAST | {
        ("apps/cli/tests/check/test_other.py", "shares_changed_support_file", changed)
    }


def test_a_changed_support_module_selects_the_tests_that_reach_it(
    core: Repository,
) -> None:
    folder = "apps/cli/tests/check"
    changed = f"{folder}/check_support.py"
    core.write(changed)
    core.write(f"{folder}/outer_support.py", "from check_support import x\n")
    core.write(f"{folder}/test_direct.py", "from check_support import x\n")
    core.write(f"{folder}/test_through.py", "import outer_support\n")
    core.write(f"{folder}/test_script.py", 'SCRIPT = "check_support.py"\n')
    core.write(f"{folder}/deeper/test_below.py", "import check_support\n")
    core.write(f"{folder}/test_namesake.py", "import recheck_support\n")

    assert selection([changed]) == FAST | {
        (f"{folder}/{name}.py", "shares_changed_support_file", changed)
        for name in ("test_direct", "test_through", "test_script", "deeper/test_below")
    }


@pytest.mark.parametrize("conftest", ["check/conftest.py", "conftest.py"])
def test_a_support_module_a_conftest_names_selects_its_folder(
    core: Repository, conftest: str
) -> None:
    changed = "apps/cli/tests/check/check_support.py"
    core.write(changed)
    core.write(f"apps/cli/tests/{conftest}", "from check_support import x\n")

    assert selection([changed]) == FAST | {
        ("apps/cli/tests/check/test_other.py", "shares_changed_support_file", changed)
    }


ISOLATION = "apps/cli/tests/test_worker_isolation.py"


@pytest.mark.parametrize(
    "changed",
    ["conftest.py", "apps/cli/tests/conftest.py", "apps/cli/tests/checks/conftest.py"],
)
def test_a_changed_cli_conftest_plans_the_fixture_scope_guards(
    core: Repository, changed: str
) -> None:
    core.write(ISOLATION, "def test_x(): ...\n")
    core.write(changed)

    chosen = {
        each.id
        for each in select_tests([Path(changed)])
        if each.path.as_posix() == ISOLATION
    }

    # A conftest.py beside the guard file selects it whole, which covers both.
    assert chosen in (
        {ISOLATION},
        {
            f"{ISOLATION}::test_expensive_module_fixture_closures_are_grouped",
            f"{ISOLATION}::test_module_fixtures_reach_the_loadgroup_scheduler",
        },
    )


def test_a_conftest_outside_the_cli_tests_leaves_the_fixture_scope_guards_out(
    core: Repository,
) -> None:
    core.write(ISOLATION, "def test_x(): ...\n")
    core.write("stack/tests/conftest.py")

    assert all(
        each.path.as_posix() != ISOLATION
        for each in select_tests([Path("stack/tests/conftest.py")])
    )


def test_a_support_module_named_like_a_test_runs_only_when_it_defines_one(
    core: Repository,
) -> None:
    helper = "apps/cli/tests/check/test_rotation_support.py"
    tested = "apps/cli/tests/check/test_render_support.py"
    core.write(helper, "def selected_cases(): ...\n")
    core.write(tested, "def test_render(): ...\n")

    assert selection([helper]) == FAST
    assert selection([tested]) == FAST | {(tested, "changed", None)}


def test_a_changed_typescript_helper_runs_units_and_leaves_out_integration(
    core: Repository,
) -> None:
    core.write("package.json", "{}\n")
    core.write("pnpm-workspace.yaml", "packages:\n  - apps/api\n")
    core.write("apps/api/package.json", "{}\n")
    core.write("apps/api/test/worker-a.test.ts", "export {};\n")
    core.write("apps/api/test/database.ts", "export {};\n")
    core.commit("change")

    assert selection(["apps/api/test/database.ts"]) == FAST | {
        ("apps/api/src/pure.test.ts", "api_unit_project", None)
    }
    document = plan()
    assert "vitest apps/api" in document["area_tests_not_run"]
    unit = next(p for p in document["planned"] if p["name"] == "light vitest apps/api")
    assert unit["argv"][-2:] == ["--project", "unit"]
    runs, _ = light_invocations(select_tests([Path("apps/api/test/database.ts")]))
    assert next(run for run in runs if "vitest" in run.name).services == frozenset()
    assert "apps/api/test/worker-a.test.ts" in document["area_tests_not_run"]


def plan(*arguments: str) -> dict[str, Any]:
    result = CliRunner().invoke(app, ["check", "--dry-run", "--json", *arguments])
    assert result.exit_code == 0, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def test_plain_check_in_the_core_runs_the_light_set(
    core: Repository, fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("MB_TEST_WORKERS_CLI", raising=False)
    core.write("apps/cli/src/metrics_book/checks/beside.py", "x = 2\n")
    core.commit("change")

    document = plan()

    assert document["mode"] == "light"
    assert {
        "path": "apps/cli/tests/checks/test_beside.py",
        "reason": "beside_changed_file",
        "source": "apps/cli/src/metrics_book/checks/beside.py",
    } in document["tests"]
    by_name = {each["name"]: each["argv"] for each in document["planned"]}
    assert by_name["light pytest apps/cli"] == [
        "uv",
        "run",
        "--frozen",
        "pytest",
        "-q",
        "-n",
        "8",
        "--dist",
        "loadgroup",
        "apps/cli/tests/checks/test_beside.py",
        *(path.as_posix() for path in FAST_SUITE),
    ]
    assert {"ruff_check", "ruff_format", "mypy apps/cli"} <= set(by_name)
    assert fake_runner.calls == []


@pytest.mark.parametrize("mode", [(), ("--area",), ("--all",)])
def test_a_changed_typescript_file_plans_vitest_inside_its_package(
    core: Repository, monkeypatch: pytest.MonkeyPatch, mode: tuple[str, ...]
) -> None:
    monkeypatch.delenv("MB_TEST_WORKERS_API", raising=False)
    core.write("package.json", "{}\n")
    core.write("pnpm-workspace.yaml", "packages:\n  - apps/api\n")
    core.write("apps/api/package.json", "{}\n")
    core.write("apps/api/src/access/catalog.ts", "export {};\n")
    core.write("apps/api/src/access/catalog.test.ts", "export {};\n")
    core.commit("change")

    document = plan(*mode)
    by_name = {each["name"]: each["argv"] for each in document["planned"]}

    name = "vitest apps/api" if mode else "light vitest apps/api"
    if not mode:
        assert "vitest apps/api" not in by_name
    assert by_name[name] == [
        "pnpm",
        "--dir",
        "apps/api",
        "exec",
        "vitest",
        "run",
        "--maxWorkers",
        "8",
        "--reporter=default",
        f"--reporter={TEST_REPORTER}",
        *([] if mode else ["--project", "unit"]),
    ]


@pytest.mark.parametrize("area", [False, True])
def test_a_changed_agent_evals_test_selects_its_own_check(
    core: Repository, monkeypatch: pytest.MonkeyPatch, area: bool
) -> None:
    monkeypatch.delenv("MB_TEST_WORKERS_CLI_AGENT_EVALS", raising=False)
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    changed = "apps/cli/tests/agent_evals/test_grading.py"
    core.write(changed, "def test_x(): ...\n")
    core.commit("change")

    document = plan(*(["--area"] if area else []))

    if area:
        assert "pytest_agent_evals" in {each["name"] for each in document["planned"]}
        return

    assert {"path": changed, "reason": "changed"} in document["tests"]
    by_name = {each["name"]: each["argv"] for each in document["planned"]}
    assert by_name["light pytest_agent_evals"] == [
        "uv",
        "run",
        "--frozen",
        "pytest",
        "-q",
        "-n",
        "8",
        "--dist",
        "loadgroup",
        changed,
    ]
    assert changed not in by_name["light pytest apps/cli"]
    assert "apps/cli/tests/agent_first" in by_name["light pytest apps/cli"]


@pytest.mark.parametrize(
    ("changed", "reader"),
    [
        (
            "apps/cli/tests/agent_evals/grader_support.py",
            "apps/cli/tests/check/subprocess_data_flow_security_test.py",
        ),
        (
            "apps/cli/tests/agent_evals/verdict_security_test.py",
            "apps/cli/tests/check/test_docker_selection.py",
        ),
    ],
)
def test_an_agent_evals_file_read_outside_the_folder_plans_its_readers(
    core: Repository, changed: str, reader: str
) -> None:
    core.git("switch", "--quiet", "main")
    core.write(changed, "x = 1\n")
    core.write(reader, "def test_x(): ...\n")
    core.commit("readers")
    core.git("switch", "--quiet", "task")
    core.git("merge", "--quiet", "main")
    core.write(changed, "x = 2\n")
    core.commit("change")

    document = plan()

    assert reader in {each["path"] for each in document["tests"]}
    by_name = {each["name"]: each["argv"] for each in document["planned"]}
    assert reader in by_name["light pytest apps/cli"]


GUARD = "apps/cli/tests/agent_evals/verdict_security_test.py"
NODE = f"{GUARD}::test_check_phases_cover_registry"


@pytest.fixture
def guarded(core: Repository) -> Repository:
    """The core with the registry coverage test already on the phase branch."""
    core.git("switch", "--quiet", "main")
    core.write(GUARD, "def test_check_phases_cover_registry(): ...\n")
    core.commit("guard")
    core.git("switch", "--quiet", "task")
    core.git("merge", "--quiet", "main")
    return core


@pytest.mark.parametrize(
    "changed",
    [
        "apps/cli/src/metrics_book/checks/registry.py",
        "apps/cli/src/metrics_book/checks/builtin.py",
        "apps/cli/src/metrics_book/checks/cerbos.py",
        "apps/cli/src/metrics_book/agent_evals/grading.py",
    ],
)
def test_a_change_to_a_check_registry_input_plans_the_registry_coverage_node(
    guarded: Repository, changed: str
) -> None:
    core = guarded
    core.write(changed, "x = 2\n")
    core.commit("change")

    document = plan()

    assert {
        "path": NODE,
        "reason": "guards_changed_check_registry",
        "source": changed,
    } in document["tests"]
    by_name = {each["name"]: each["argv"] for each in document["planned"]}
    assert by_name["light pytest_agent_evals"][-1] == NODE
    assert GUARD not in by_name["light pytest_agent_evals"]
    assert GUARD not in by_name["light pytest apps/cli"]


def test_a_change_outside_the_check_registry_leaves_the_node_unplanned(
    guarded: Repository,
) -> None:
    core = guarded
    core.write("apps/cli/src/metrics_book/commands/other.py", "x = 2\n")
    core.write("apps/cli/src/metrics_book/checks/failure-reporter.mjs", "//\n")
    core.commit("change")

    document = plan()

    assert NODE not in {each["path"] for each in document["tests"]}
    assert "light pytest_agent_evals" not in {
        each["name"] for each in document["planned"]
    }


def test_a_changed_guard_file_runs_whole_rather_than_as_a_node(
    core: Repository,
) -> None:
    core.write(GUARD, "def test_check_phases_cover_registry(): ...\n")
    core.write("apps/cli/src/metrics_book/checks/registry.py", "x = 2\n")

    chosen = select_tests(
        [Path(GUARD), Path("apps/cli/src/metrics_book/checks/registry.py")]
    )

    assert [each.id for each in chosen if each.path.as_posix() == GUARD] == [GUARD]


def test_a_changed_other_cli_test_leaves_agent_evals_unplanned(
    core: Repository,
) -> None:
    core.write("apps/cli/tests/check/test_other.py", "def test_x(): ...\n# edit\n")
    core.commit("change")

    names = {each["name"] for each in plan()["planned"]}

    assert "light pytest apps/cli" in names
    assert "light pytest_agent_evals" not in names


def test_the_area_flag_runs_every_test_of_the_changed_area(core: Repository) -> None:
    core.write("apps/cli/src/metrics_book/checks/beside.py", "x = 2\n")
    core.commit("change")

    document = plan("--area")

    assert document["mode"] == "area"
    assert document["tests"] == []
    by_name = {each["name"]: each["argv"] for each in document["planned"]}
    # The area runs as shards: the rest runs the package without the others.
    assert by_name["pytest apps/cli: project"][-1] == "apps/cli"
    assert by_name["pytest apps/cli: check"][-1] == "apps/cli/tests/check"


def test_plain_check_runs_the_light_set_it_planned(
    core: Repository, fake_runner: FakeRunner
) -> None:
    core.write("apps/cli/src/metrics_book/checks/beside.py", "x = 2\n")
    core.write("apps/cli/tests/check/test_other.py", "def test_y(): ...\n")
    core.commit("change")

    result = CliRunner().invoke(app, ["check", "--json"])

    document = json.loads(result.stdout)
    assert document["mode"] == "light"
    selected = [
        "apps/cli/tests/checks/test_beside.py",
        "apps/cli/tests/check/test_other.py",
        *(path.as_posix() for path in FAST_SUITE),
    ]
    assert sorted(each["path"] for each in document["tests"]) == sorted(selected)
    pytest_calls = [call for call in fake_runner.calls if "pytest" in call]
    assert len(pytest_calls) == 1
    # The runner adds its private JUnit destination after the paths.
    paths = [each for each in pytest_calls[0] if not each.startswith("--junitxml=")]
    assert sorted(paths[-len(selected) :]) == sorted(selected)


def test_plain_check_names_the_area_tests_it_left_out(
    core: Repository, fake_runner: FakeRunner
) -> None:
    core.write("stack/compose.yml", "services: {api: {}}\n")
    core.commit("change")

    assert plan()["area_tests_not_run"] == ["stack_tests"]
    document = json.loads(CliRunner().invoke(app, ["check", "--json"]).stdout)
    assert document["area_tests_not_run"] == ["stack_tests"]
    assert not any("stack/tests" in call for call in fake_runner.calls)
    output = CliRunner().invoke(app, ["check"]).stdout.splitlines()
    assert output[-1] == (
        "Not run in the light set: stack_tests. mb check --area runs them."
    )


def test_plain_check_prints_no_left_out_line_when_nothing_was_left_out(
    core: Repository,
) -> None:
    assert plan()["area_tests_not_run"] == []
    assert "Not run in the light set" not in CliRunner().invoke(app, ["check"]).stdout


def test_a_test_no_runner_takes_is_reported_not_selected(core: Repository) -> None:
    core.write("pnpm-workspace.yaml", "packages:\n  - apps/api\n")
    core.write("stack/agent_evals/package.json", "{}\n")
    core.write("stack/agent_evals/grade.test.ts")
    core.commit("change")

    document = plan()

    assert "stack/agent_evals/grade.test.ts" not in [
        each["path"] for each in document["tests"]
    ]
    assert "stack/agent_evals/grade.test.ts" in document["area_tests_not_run"]


@pytest.mark.parametrize("root_package", [False, True])
def test_a_python_test_is_listed_only_when_a_planned_invocation_takes_it(
    core: Repository, root_package: bool
) -> None:
    if root_package:
        core.write("pyproject.toml")
    test = "stack/agent_evals/test_grade.py"
    core.write(test, "def test_x(): ...\n")
    core.commit("change")

    document = plan()

    taken = any(
        test in each["argv"] for each in document["planned"] if "pytest" in each["argv"]
    )
    assert taken == root_package
    assert (test in [each["path"] for each in document["tests"]]) == taken
    assert (test in document["area_tests_not_run"]) != taken


def test_end_to_end_runs_every_test_of_the_changed_area(core: Repository) -> None:
    # --e2e did not change: it is the area run plus the end-to-end test.
    core.write("stack/e2e/test_stack.py")
    core.write(
        "stack/e2e/e2e_selection.py",
        "GROUP_SECONDS = {'main_duckdb': 845}\nOWN_CASE_MODULES = ()\n"
        "GROUP_STACKS = {'main_duckdb': None}\n",
    )
    core.write("apps/cli/src/metrics_book/checks/beside.py", "x = 2\n")
    core.commit("change")

    document = plan("--e2e")

    assert document["mode"] == "area"
    by_name = {each["name"]: each["argv"] for each in document["planned"]}
    assert by_name["pytest apps/cli: project"][-1] == "apps/cli"


def test_a_project_checks_as_before(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_runner: FakeRunner
) -> None:
    # Rule 16: the light set is the core's; a project's plain mb check is the
    # area run it always was.
    tracked = (
        subprocess.run(
            ["git", "ls-files", "-z"], cwd=EXAMPLE, capture_output=True, check=True
        )
        .stdout.decode()
        .split("\0")
    )
    project = Repository(tmp_path)
    for name in filter(None, tracked):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(EXAMPLE / name, tmp_path / name)
    project.commit("example")
    project.git("switch", "--quiet", "--create", "task")
    model = next((tmp_path / "transform/models").rglob("*.sql"))
    model.write_text(model.read_text() + "\n")
    project.commit("change a model")
    monkeypatch.chdir(tmp_path)

    plain, area = plan(), plan("--area")

    assert plain == area
    assert {"mode", "tests", "area_tests_not_run"}.isdisjoint(plain)
    runs = []
    for arguments in (["check", "--json"], ["check", "--area", "--json"]):
        result = CliRunner().invoke(app, arguments)
        runs.append((result.exit_code, json.loads(result.stdout), fake_runner.calls))
        fake_runner.calls = []
    (plain_exit, plain_run, plain_calls), (area_exit, area_run, area_calls) = runs
    assert plain_exit == area_exit == 0, (plain_run, area_run)
    assert set(plain_run) == set(area_run) == RUN_KEYS
    assert plain_calls and sorted(plain_calls) == sorted(area_calls)
    printed = [CliRunner().invoke(app, ["check", *flag]) for flag in ([], ["--area"])]
    assert [result.exit_code for result in printed] == [0, 0]
    assert "Not run in the light set" not in printed[0].stdout
    # Checks finish in any order, so the lines compare sorted. Each line ends in
    # the seconds its check took, which differ between runs: compare the rest.
    plain_lines, area_lines = (
        sorted(DURATION.sub("  <seconds>", line) for line in each.stdout.splitlines())
        for each in printed
    )
    assert plain_lines and plain_lines == area_lines
    assert any("<seconds>" in line for line in plain_lines)


# A result line's seconds, and the run's at the end of the closing table.
DURATION = re.compile(r"(?:  |; )\d+\.\ds(?=  |$)")


# The keys of a project's check --json before the light set: rule 16.
RUN_KEYS = {
    "command",
    "ok",
    "changed",
    "checks",
    "refusals",
    "passed",
    "full_test_rotation",
    "triggered",
    "not_run",
    "budget",
    "budget_basis",
    "duration_ms",
    "load",
    "busy_cpus",
    "services",
    "critical_path",
}


def test_no_docker_filters_pytest_and_reports_excluded_files(core: Repository) -> None:
    core.write("apps/cli/pyproject.toml", "")
    core.write(
        "apps/cli/tests/conftest.py",
        "import pytest\n"
        "@pytest.fixture\n"
        "def docker_engine(): raise AssertionError('Docker fixture ran')\n"
        "def pytest_collection_modifyitems(items):\n"
        "    for item in items:\n"
        "        if 'docker_engine' in item.fixturenames:\n"
        "            item.add_marker(pytest.mark.docker)\n",
    )
    core.write(
        "apps/cli/tests/check/test_other.py",
        "def test_container(docker_engine): pass\ndef test_plain(): pass\n",
    )
    core.commit("change")

    document = plan("--no-docker")

    pytest_run = next(each for each in document["planned"] if "pytest" in each["argv"])
    assert pytest_run["argv"][-2:] == ["-m", "not docker"]
    assert "apps/cli/tests/check/test_other.py" in document["area_tests_not_run"]


def test_no_docker_drops_a_pytest_run_whose_every_test_needs_docker(
    core: Repository,
) -> None:
    core.write("apps/cli/pyproject.toml", "")
    core.write("stack/runner/pyproject.toml", "")
    core.write(
        "stack/runner/tests/conftest.py",
        "import pytest\n"
        "@pytest.fixture\n"
        "def docker_engine(): raise AssertionError('Docker fixture ran')\n"
        "def pytest_collection_modifyitems(items):\n"
        "    for item in items:\n"
        "        if 'docker_engine' in item.fixturenames:\n"
        "            item.add_marker(pytest.mark.docker)\n",
    )
    core.write(
        "stack/runner/tests/test_other.py",
        "def test_container(docker_engine): pass\n",
    )
    core.commit("change")

    document = plan("--no-docker")

    assert [
        each["name"] for each in document["planned"] if "pytest" in each["argv"]
    ] == ["light pytest apps/cli"]
    assert "stack/runner/tests/test_other.py" in document["area_tests_not_run"]


def test_no_docker_keeps_api_unit_and_reports_integration_files(
    core: Repository,
) -> None:
    core.write("apps/cli/pyproject.toml", "")
    core.write("package.json", "{}\n")
    core.write("pnpm-workspace.yaml", "packages:\n  - apps/api\n")
    core.write("apps/api/package.json", "{}\n")
    test = "apps/api/src/access/catalog.test.ts"
    core.write(test, "export {};\n")
    core.commit("change")

    document = plan("--no-docker")

    assert document["area_tests_not_run"].count(test) == 1
    assert test not in [each["path"] for each in document["tests"]]
    unit = next(each for each in document["planned"] if "vitest" in each["argv"])
    assert unit["argv"][-2:] == ["--project", "unit"]
    assert "apps/api/src/pure.test.ts" in [each["path"] for each in document["tests"]]


@pytest.mark.parametrize("beside", [[], ["apps/web/src/pages/bar.test.tsx"]])
def test_no_docker_leaves_out_web_tests_that_start_a_stack(
    core: Repository, beside: list[str]
) -> None:
    core.write("apps/cli/pyproject.toml", "")
    core.write("package.json", "{}\n")
    core.write("pnpm-workspace.yaml", "packages:\n  - apps/web\n")
    core.write("apps/web/package.json", "{}\n")
    stack = "apps/web/src/usage/visits.stack.test.ts"
    for test in (stack, *beside):
        core.write(test, "export {};\n")
    core.commit("change")

    def web(document: dict[str, Any]) -> list[str]:
        return [
            word
            for each in document["planned"]
            if "vitest" in each["argv"]
            for word in each["argv"]
            if ".test." in word
        ]

    units = [test.removeprefix("apps/web/") for test in beside]
    assert set(web(plan())) == {"src/usage/visits.stack.test.ts", *units}
    document = plan("--no-docker")
    assert web(document) == units
    assert document["area_tests_not_run"].count(stack) == 1


@pytest.mark.parametrize("flag", ["--area", "--all", "--e2e"])
@pytest.mark.parametrize("option", ["--no-docker", "--no-tests"])
def test_leaving_tests_out_requires_the_core_light_set(
    core: Repository, option: str, flag: str
) -> None:
    result = CliRunner().invoke(app, ["check", option, flag, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == option


def test_no_tests_keeps_the_other_checks_and_names_each_test(core: Repository) -> None:
    core.write("apps/cli/pyproject.toml", "")
    core.write("apps/cli/src/metrics_book/change.py", "VALUE = 1\n")
    core.write("apps/cli/tests/check/test_other.py", "def test_plain(): pass\n")
    core.commit("change")
    whole = plan()

    document = plan("--no-tests")

    assert document["tests"] == []
    assert [each["name"] for each in document["planned"]] == [
        each["name"]
        for each in whole["planned"]
        if not each["name"].startswith("light ")
    ]
    assert {each["path"].split("::")[0] for each in whole["tests"]} <= set(
        document["area_tests_not_run"]
    )


def test_docker_requirement_follows_check_metadata() -> None:
    from metrics_book.checks.light import without_docker
    from metrics_book.checks.registry import Check, invocations

    check = Check(
        "arbitrary_container_check",
        "stack",
        ("tool",),
        lambda path: True,
        needs_docker=True,
    )
    planned = invocations(check, [Path("input")])
    assert without_docker(planned) == ([], ["arbitrary_container_check"])
