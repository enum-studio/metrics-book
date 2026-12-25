from pathlib import Path

import pytest
import testkit

from metrics_book.checks import registry
from metrics_book.checks.files import is_prettier_file, is_test_fixture, is_yaml
from metrics_book.checks.perf import is_perf_input
from metrics_book.checks.registry import (
    Check,
    checks_for,
    invocations,
    per_selection,
    register,
)
from metrics_book.perf.format import roots_for
from metrics_book.project import load_project, parse_stack

PYTHON_CHECKS = {"ruff_check", "ruff_format", "mypy", "pytest"}
DBT_LINTS = {"sqlfluff_lint", "dbt_rules", "dbt_catalog", "dbt_project_evaluator"}
SCANNERS = {
    "gitleaks_tree",
    "gitleaks_history",
    "osv_scanner",
    "trivy_config",
    "zizmor",
}
SEMGREP = {"semgrep", "semgrep_core_rules"}
PROJECT_CHECKS = {
    "assignments_retired",
    "access_admin_guard",
    "anonymous_access",
    "assistants",
    "cerbos_compile",
    "project_files",
    "monitoring_config",
    # They read a project's stack.yml: a fixture of an older format would
    # be refused as no project of this one.
    "palettes",
    "brand",
    "preview_attributes",
}


def names(paths: list[str], *, all: bool = False) -> set[str]:
    return {check.name for check in checks_for([Path(path) for path in paths], all=all)}


def test_a_python_file_calls_for_the_python_checks_and_no_scanner() -> None:
    selected = checks_for([Path("apps/cli/src/metrics_book/cli.py")], all=False)

    assert {check.name for check in selected} >= PYTHON_CHECKS
    assert {check.area for check in selected if check.name in PYTHON_CHECKS} == {
        "python"
    }
    assert not [check for check in selected if check.area == "scanners"]


def test_each_kind_of_file_calls_for_its_own_checks() -> None:
    assert {"yamllint", "prettier_check"} <= names(["docs/example.yml"])
    assert not PYTHON_CHECKS & names(["docs/example.yml"])
    assert {"prettier_check", "eslint", "tsc", "vitest"} <= names(
        ["apps/api/src/server.ts"]
    )
    assert names(["pnpm-lock.yaml"]) == set()
    assert names(["templates.lock.yml"]) == set()
    assert names(["examples/ecommerce/templates.lock.yml"]) == {
        "access_admin_guard",
        "agent_readonly_access",
        "assignments_retired",
        "assistants",
        "definition_files",
        "sync_definitions",
    }
    assert names([]) == set()


@pytest.mark.parametrize("paths", [[], ["templates.lock.yml"], ["README.md"]])
def test_service_accounts_require_the_access_check_even_without_changed_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, paths: list[str]
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "registry_fixture"))
    monkeypatch.chdir(project.root)

    assert "agent_readonly_access" in names(paths)
    monkeypatch.chdir(tmp_path)
    assert "agent_readonly_access" in names(
        [f"project/{path}" for path in paths or ["templates.lock.yml"]]
    )


def test_eval_tools_outside_the_node_workspace_keep_root_lints_only() -> None:
    paths = [Path("stack/agent_evals/proxy.mjs")]
    planned = {
        invocation.name
        for check in checks_for(paths, all=False)
        for invocation in invocations(check, paths)
    }

    assert {"eslint", "prettier_check"} <= planned
    assert not any(name.startswith(("tsc ", "vitest ")) for name in planned)


def test_a_file_of_the_stack_calls_for_the_stacks_own_tests() -> None:
    assert "stack_tests" in names(["stack/compose.yml"])
    assert "stack_tests" in names(["stack/postgres/init/01_roles_and_databases.sh"])
    assert "stack_tests" in names(["stack/tests/compose_security_test.py"])
    assert "stack_tests" not in names(["stack/runner/src/metrics_book_runner/cli.py"])
    assert "stack_tests" not in names(["stack/e2e/test_end_to_end.py"])
    assert "stack_tests" not in names(["apps/api/src/server.ts"])


@pytest.mark.parametrize("name", ["pnpm-lock.yaml", "templates.lock.yml"])
def test_a_file_a_tool_writes_is_not_a_prettier_or_yaml_file(name: str) -> None:
    path = Path("examples/ecommerce") / name

    assert not is_prettier_file(path)
    assert not is_yaml(path)


def test_a_link_is_no_prettier_file(tmp_path: Path) -> None:
    # Prettier refuses a link named on its command line; it checks the
    # file the link points to where that file lives.
    target = tmp_path / "openapi.json"
    target.write_text("{}\n")
    link = tmp_path / "link.json"
    link.symlink_to(target)

    assert is_prettier_file(target)
    assert not is_prettier_file(link)


@pytest.mark.parametrize("name", ["packages", "dependencies", "package-lock"])
def test_package_yaml_bypasses_tools_only_in_transform(name: str) -> None:
    for folder in ("pipelines", "transform/nested"):
        path = Path(folder) / f"{name}.YML"
        assert {"yamllint", "prettier_check"} <= names([str(path)])
    path = Path("transform") / f"{name}.YML"
    assert not is_yaml(path) and not is_prettier_file(path)


def test_sql_calls_for_sqlfmt_and_sqlfluff_only_inside_a_dbt_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "transform").mkdir()
    (tmp_path / "transform" / "dbt_project.yml").write_text("name: x\n")
    monkeypatch.chdir(tmp_path)

    assert {"sqlfmt", "sqlfluff_lint"} <= names(["transform/models/orders.sql"])
    assert names(["apps/api/drizzle/0001_start.sql"]) == set()


def test_a_test_fixtures_sql_is_formatted_but_not_linted_as_a_dbt_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    template = Path("templates/shop/transform")
    fixture = Path("stack/runner/tests/jobs/fixtures/transform")
    for project in (template, fixture):
        (tmp_path / project).mkdir(parents=True)
        (tmp_path / project / "dbt_project.yml").write_text("name: x\n")
    monkeypatch.chdir(tmp_path)

    assert {"sqlfmt", *DBT_LINTS} <= names([f"{template}/models/a.sql"], all=True)
    fixture_checks = names([f"{fixture}/models/a.sql"], all=True)
    assert "sqlfmt" in fixture_checks
    assert not DBT_LINTS & fixture_checks


def test_a_templates_dbt_sql_is_formatted_but_not_linted_until_it_is_installed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)

    in_the_library = names(["templates/shop/transform/models/a.sql"], all=True)

    assert "sqlfmt" in in_the_library
    assert not DBT_LINTS & in_the_library


@pytest.mark.parametrize(
    ("path", "fixture"),
    [
        ("stack/runner/tests/jobs/fixtures/transform/models/a.sql", True),
        ("tests/fixtures/a.sql", True),
        ("fixtures/tests/a.sql", False),
        ("templates/ecommerce/transform/tests/a.sql", False),
        ("apps/cli/tests/upgrade/fixtures/format_1/stack.yml", True),
        # The shared test setup layer's fixtures are test data too.
        ("stack/testkit/fixtures/restricted_domains/transform/dbt_project.yml", True),
        ("stack/testkit/fixtures/restricted_domains/transform/models/a.sql", True),
        ("stack/testkit/a.sql", False),
    ],
)
def test_a_fixture_is_in_a_fixtures_folder_below_a_tests_folder(
    path: str, fixture: bool
) -> None:
    assert is_test_fixture(Path(path)) is fixture
    if fixture:
        assert not is_perf_input(Path(path))
        assert not roots_for(Path(path))
        assert not PROJECT_CHECKS & names(
            [path, str(Path(path).parent / "access/assignments.yml")], all=True
        )


def test_a_project_inside_tests_is_checked_unless_it_is_a_fixture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "tests/project"
    (project / "access").mkdir(parents=True)
    (project / "stack.yml").touch()
    (project / "access/anonymous.yml").touch()
    monkeypatch.chdir(tmp_path)

    selected = names(
        ["tests/project/stack.yml", "tests/project/access/assignments.yml"], all=True
    )
    assert selected >= PROJECT_CHECKS


def test_eslint_runs_with_room_for_every_package_at_once() -> None:
    eslint = next(
        check
        for check in checks_for([Path("apps/api/src/app.ts")], all=True)
        if check.name == "eslint"
    )

    planned = invocations(eslint, [Path("apps/api/src/app.ts")])
    assert [each.environment for each in planned] == [
        {"NODE_OPTIONS": "--max-old-space-size=8192"}
    ]


def test_scanners_run_only_with_all() -> None:
    files = ["apps/cli/src/metrics_book/cli.py", ".github/workflows/ci.yml", "uv.lock"]

    assert not (SCANNERS | SEMGREP) & names(files)
    assert names(files, all=True) >= SCANNERS | PYTHON_CHECKS
    assert len(SEMGREP & names(files, all=True)) == 1


def test_osv_scanner_applies_only_when_there_is_a_lockfile() -> None:
    assert "osv_scanner" not in names(["apps/cli/src/metrics_book/cli.py"], all=True)
    assert "osv_scanner" in names(["pnpm-lock.yaml"], all=True)
    assert "osv_scanner" in names(["templates/ecommerce/uv.lock"], all=True)


def test_semgrep_preserves_check_names_with_and_without_project_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    assert SEMGREP & names(["README.md"], all=True) == {"semgrep_core_rules"}

    (tmp_path / ".semgrep").mkdir()
    assert SEMGREP & names(["README.md"], all=True) == {"semgrep"}


def test_all_still_leaves_out_the_checks_no_file_calls_for() -> None:
    assert not PYTHON_CHECKS & names(["docs/example.md"], all=True)


def test_zizmor_applies_to_workflows_actions_and_dependabot() -> None:
    elsewhere = ["docs/ci.yml", ".github/workflows/a/b.yml"]

    assert "zizmor" not in names(["apps/cli/src/metrics_book/cli.py"], all=True)
    assert "zizmor" not in names(elsewhere, all=True)
    assert "zizmor" in names([".github/workflows/ci.yml"], all=True)
    assert "zizmor" in names([".github/workflows/release.yaml"], all=True)
    assert "zizmor" in names([".github/dependabot.yml"], all=True)
    assert "zizmor" in names(["actions/build/action.yml"], all=True)


@pytest.mark.usefixtures("isolated_registry")
def test_a_check_registered_later_is_selected_by_its_own_rule() -> None:
    register(
        Check("metric_names", "semantic", ("true",), lambda path: path.suffix == ".aml")
    )

    assert "metric_names" in names(["semantic/models/orders.aml"])
    assert "metric_names" not in names(["apps/cli/src/metrics_book/cli.py"])


@pytest.mark.usefixtures("isolated_registry")
def test_a_per_selection_answer_lasts_one_checks_for_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry, "_selection_clears", [])
    computed: list[Path] = []

    @per_selection
    def tree_answer(root: Path) -> bool:
        computed.append(root)
        return True

    register(Check("tree", "x", ("true",), lambda path: tree_answer(path.parent)))
    paths = [Path(f"models/model{index}.sql") for index in range(5)]

    assert [check.name for check in checks_for(paths, all=False)] == ["tree"]
    assert computed == [Path("models")]
    checks_for(paths, all=False)
    assert computed == [Path("models"), Path("models")]


@pytest.mark.usefixtures("isolated_registry")
def test_registering_a_name_twice_fails() -> None:
    register(Check("once", "x", ("true",), is_yaml))

    with pytest.raises(ValueError, match="already registered"):
        register(Check("once", "x", ("true",), is_yaml))


@pytest.mark.usefixtures("isolated_registry")
def test_a_check_cannot_mix_files_and_packages() -> None:
    with pytest.raises(ValueError, match="mixes"):
        register(
            Check("muddled", "x", ("tool", "{files}", "{python_package}"), is_yaml)
        )


def test_stack_yml_accepts_every_check_and_group_name(repo_root: Path) -> None:
    # A name stack.yml refuses makes a project that lists it unusable: the grader's
    # swap fixtures list every optional check, and failed mb check in both phases.
    registry.load_checks()
    names = sorted({switch for check in registry._checks for switch in check.switches})
    original = (repo_root / "examples/ecommerce/stack.yml").read_text()
    listed = "".join(f"    - {name}\n" for name in names)
    text = original.replace("checks:\n  off: []", "checks:\n  off:\n" + listed)
    assert text != original
    assert parse_stack(text).checks_off == tuple(names)


@pytest.mark.parametrize(
    "folder",
    [
        Path(__file__).parents[2] / "src/metrics_book/assets/project",
        Path(__file__).parents[4] / "examples/ecommerce",
    ],
)
def test_no_project_file_is_named_like_a_github_action(folder: Path) -> None:
    named = [
        path.relative_to(folder).as_posix()
        for path in folder.rglob("action.y*ml")
        if ".github" not in path.relative_to(folder).parts
    ]
    assert named == []


@pytest.mark.parametrize(
    ("name", "file"),
    [
        ("hadolint", "stack/project/old.Dockerfile"),
        ("shellcheck", "stack/old.sh"),
        ("shfmt_check", "stack/old.sh"),
    ],
)
def test_a_deleted_dockerfile_or_script_is_given_to_no_linter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, file: str
) -> None:
    monkeypatch.chdir(tmp_path)
    kept = Path(file).with_name(f"kept{Path(file).suffix}")
    [check] = [check for check in checks_for([kept], all=False) if check.name == name]
    kept.parent.mkdir(parents=True)
    kept.write_text("")

    assert invocations(check, [Path(file)]) == []
    [invocation] = invocations(check, [Path(file), kept])
    assert kept.as_posix() in invocation.argv
    assert file not in invocation.argv
