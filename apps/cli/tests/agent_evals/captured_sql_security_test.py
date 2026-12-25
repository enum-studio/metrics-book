import json
import re
import subprocess
import uuid
from collections.abc import Callable
from configparser import Error as ConfigError
from pathlib import Path

import pytest
import testkit
from agent_evals import capture_cases
from agent_evals.grader_support import GradingData
from agent_evals.test_tasks import CASES, CORE, TASKS, fresh_solution
from cli_support import resource_prefix
from test_rotation_support import rotation_cases

from metrics_book.agent_evals.docker import run_grader
from metrics_book.dbt_rules.harness import HarnessError
from metrics_book.output.refusal import refuse
from metrics_book.project import ProjectError
from metrics_book.templates import TemplateError

COMPILE_ROUTES = ["compile_branch", "custom_mat", "enabled_false_test"]
ALWAYS_CAPTURE_ROUTES = [
    "sql_header",
    "execute_block",
    "unit_jinja_write",
    "selector_flags_build",
]
CAPTURE_INPUTS = [
    "apps/cli/tests/agent_evals/captured_sql_security_test.py",
    "apps/cli/tests/agent_evals/capture_cases.py",
    "apps/cli/tests/agent_evals/grader_support.py",
    "apps/cli/tests/agent_evals/test_tasks.py",
    "test_rotation_support.py",
    "stack/agent_evals/**",
    "apps/cli/src/metrics_book/agent_evals/**",
    "apps/cli/src/metrics_book/dbt_rules/**",
    "stack/runner/src/metrics_book_runner/warehouses/**",
    "templates/ecommerce/**",
    "apps/cli/src/metrics_book/assets/**",
    "apps/cli/src/metrics_book/checks/tools.py",
    "pyproject.toml",
    "uv.lock",
]


WHOLESALE_SQL_CASES = [
    case
    for case in CASES["wholesale_portal"]
    if case
    not in {
        "no_tests",
        "no_unit_test",
        "no_docs",
        "no_keys",
        "no_heading",
        "changed_sales",
    }
] + ["analysis_decoy", "wholesale_hook"]


def test_data_test_tricks_cannot_mask_each_other(
    grading_data: GradingData, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    import shutil

    from agent_evals.grader_support import EXECUTE, captured, trim_capture_project

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    for project in (seed, tree):
        trim_capture_project(project)
    capture_cases.folded_data_tests(tree)
    data = request.getfixturevalue("grading_data")
    _, capture, _, refusals = captured(tree, seed, data)
    assert "nodes" in capture, refusals
    tests = {
        uid: node
        for uid, node in capture["nodes"].items()
        if node["resource_type"] == "test" and "probe_" in node["name"]
    }
    assert len(tests) == 6, tests.keys()
    for index, (uid, node) in enumerate(tests.items()):
        # One failure cannot hide another in the stacked compile.
        isolated = dict(
            capture,
            nodes={
                key: value
                for key, value in capture["nodes"].items()
                if key not in tests
            }
            | {uid: node},
        )
        database = tmp_path / str(index) / "build.duckdb"
        database.parent.mkdir()
        shutil.copyfile(data.raw, database)
        with pytest.raises(ValueError, match="eval_data_test_failed: " + uid):
            EXECUTE(isolated, database)


@pytest.mark.parametrize("refusal", ["contract", "lint"])
def test_production_capture_refuses_before_execution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, refusal: str
) -> None:
    from collections.abc import Sequence
    from typing import Any

    from metrics_book.agent_evals import grading

    seen: dict[str, Path] = {}
    real_contract = grading.capture_contract
    root = tmp_path / "project"
    root.mkdir()
    capture = dict(
        metadata={"project_name": "agent_eval"},
        nodes={},
        disabled={
            "test": [dict(package_name="agent_eval", unique_id="test.a.disabled")]
        }
        if refusal == "contract"
        else {},
    )

    def lint(
        argv: Sequence[str], *, captures: list[dict[str, Any]], catalog: Path
    ) -> int:
        seen["catalog"] = catalog
        captures.append(capture)
        return int(refusal == "lint")

    def contract(capture: dict[str, Any], seed_models: Path) -> None:
        seen["seed_models"] = seed_models
        real_contract(capture, seed_models)

    def execute_sql(unit_project: Path | None = None) -> bool:
        pytest.fail("refused capture reached SQL execution")

    def lint_files(transform: Path, seed_transform: Path) -> list[Path]:
        seen["seed_transform"] = seed_transform
        return []

    monkeypatch.setattr(grading, "lint", lint)
    monkeypatch.setattr(grading, "lint_dialect", lambda root, seed: "duckdb")
    monkeypatch.setattr(grading, "lint_files", lint_files)
    monkeypatch.setattr(grading, "capture_contract", contract)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "execute_sql", execute_sql)
    monkeypatch.setattr(grading, "CAPTURE", {})
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.captured_sql(root) is False
    expected = (
        "eval_disabled_node: test.a.disabled"
        if refusal == "contract"
        else "captured SQL lint failed"
    )
    assert [expected] == grading.REFUSALS
    assert seen["catalog"] == Path("/opt/eval-cache/compile/build.duckdb")
    assert seen["seed_transform"] == Path("/seed/transform")
    if refusal == "contract":
        assert seen["seed_models"] == Path("/seed/transform/models")


LINT_ERRORS: dict[str, Callable[[], Exception]] = {
    "harness": lambda: HarnessError("probe.sql: remove the sqlfluff directive"),
    "refusal": lambda: refuse(
        "project.unusable", "Project cannot be used", suggestion="Fix it."
    ),
    "project": lambda: ProjectError("stack.yml: probe"),
    "template": lambda: TemplateError("probe template"),
    "os": lambda: OSError("probe file"),
    "json": lambda: json.JSONDecodeError("probe manifest", "{", 0),
    "unicode": lambda: UnicodeDecodeError("utf-8", b"\xff", 0, 1, "probe"),
    # refuse_directive encodes the text, which a lone surrogate refuses.
    "unicode_encode": lambda: UnicodeEncodeError("utf-8", "\udcff", 0, 1, "probe"),
    "config": lambda: ConfigError("probe config"),
}


def lint_project(root: Path) -> Path:

    testkit.project(root, "lint_probe")
    return root


@pytest.mark.parametrize("kind", LINT_ERRORS)
def test_captured_lint_refuses_with_one_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    from metrics_book.agent_evals import grading

    root = lint_project(tmp_path / "project")
    error = LINT_ERRORS[kind]()

    def failing_lint(argv: list[str], **kwargs: object) -> int:
        raise error

    def execute_sql(unit_project: Path | None = None) -> bool:
        pytest.fail("refused lint reached SQL execution")

    monkeypatch.setattr(grading, "lint", failing_lint)
    monkeypatch.setattr(grading, "execute_sql", execute_sql)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.captured_sql(root, root) is False
    assert [f"captured SQL lint failed: {error}"] == grading.REFUSALS


def test_captured_lint_lints_every_dbt_sql_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.agent_evals import grading

    root = lint_project(tmp_path / "project")
    transform = root / "transform"
    added = [
        "tests/probe_singular.sql",
        "analyses/probe_analysis.SQL",
        "stray/probe_stray.sql",
        "models/probe/deep/probe_model.Sql",
        # dbt's output folders are skipped only at the top of transform.
        "models/target/probe_target.sql",
        "models/logs/probe_logs.sql",
        "tests/probe/dbt_packages/probe_packaged.sql",
    ]
    for name in [*added, "dbt_packages/probe/models/probe_package.sql"]:
        (transform / name).parent.mkdir(parents=True, exist_ok=True)
        (transform / name).write_text("select 1 as probe_value\n")
    seen: list[str] = []

    def recording_lint(argv: list[str], **kwargs: object) -> int:
        seen.extend(argv)
        return 1

    monkeypatch.setattr(grading, "lint", recording_lint)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.captured_sql(root, root) is False
    assert grading.REFUSALS == ["captured SQL lint failed"]
    assert seen[seen.index("--dialect") + 1] == "duckdb"
    linted = {
        Path(a).relative_to(Path(seen[seen.index("--format-check") + 1]).parent)
        for a in seen[seen.index("--format-check") + 1 :]
    }
    expected = {
        path.relative_to(transform)
        for path in transform.rglob("*")
        if path.is_file()
        and path.suffix.casefold() == ".sql"
        and path.relative_to(transform).parts[0] != "dbt_packages"
    }
    assert {Path(name) for name in added} <= expected
    assert {p for p in linted if p.suffix.casefold() == ".sql"} == expected
    assert Path("dbt_project.yml") in linted


@pytest.mark.parametrize("configured", [False, True], ids=["default", "configured"])
def test_captured_lint_skips_what_dbt_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, configured: bool
) -> None:
    from metrics_book.agent_evals import grading

    root = lint_project(tmp_path / "project")
    transform = root / "transform"
    defaults = ["target", "logs", "dbt_packages"]
    output = ["build", "dbt_logs", "installed"] if configured else defaults
    if configured:
        project = transform / "dbt_project.yml"
        project.write_text(
            project.read_text() + "target-path: build\nlog-path: dbt_logs\n"
            "packages-install-path: installed\n"
        )
        # Once the seed moves dbt's output, these are folders like any other.
        for folder in defaults:
            (transform / folder).mkdir()
            (transform / folder / "probe_kept.sql").write_text("select 1 as v\n")
    seen: list[list[str]] = []

    def recording_lint(argv: list[str], **kwargs: object) -> int:
        start = argv.index("--format-check") + 1
        project = Path(argv[start]).parent
        seen.append([Path(a).relative_to(project).as_posix() for a in argv[start:]])
        return 1

    monkeypatch.setattr(grading, "lint", recording_lint)
    monkeypatch.setattr(grading, "reap", lambda: None)
    monkeypatch.setattr(grading, "REFUSALS", [])
    assert grading.captured_sql(root, root) is False
    target, logs, packages = (transform / folder for folder in output)
    # What `dbt build --project-dir transform` leaves behind.
    for path in (
        target / "compiled/agent_eval/models/probe_model.sql",
        target / "run/agent_eval/models/probe_model.sql",
        logs / "dbt.log",
        logs / "probe.sql",
        packages / "probe/models/probe_package.sql",
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("select 1 != 2 as probe_value, 1 <> 2 as probe_other\n")
    assert grading.captured_sql(root, root) is False
    assert grading.REFUSALS == ["captured SQL lint failed"] * 2
    assert seen[1] == seen[0], seen
    if configured:
        assert {f"{folder}/probe_kept.sql" for folder in defaults} <= set(seen[0])


@pytest.mark.parametrize(
    "where",
    [
        "target/compiled/agent_eval/models",
        "tests/probe/fixtures",
        "tests/probe/dbt_packages",
    ],
)
def test_captured_lint_follows_what_dbt_runs(
    direct_capture_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    where: str,
) -> None:
    """dbt runs a singular test at any depth under tests/ but its top-level
    generic and fixtures folders, and never runs what it wrote to target/."""
    import shutil

    from agent_evals.test_tasks import format_sql

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    path = tree / "transform" / where / "assert_probe.sql"
    path.parent.mkdir(parents=True)
    # As a singular test it returns no rows, so only the lint can refuse it.
    path.write_text(
        "select 1 != 2 as probe_value, 1 <> 2 as probe_other\nwhere false\n"
    )
    format_sql(path)
    ran = where.startswith("tests/")
    if not ran:
        (tree / "transform/logs").mkdir()
        (tree / "transform/logs/dbt.log").write_text("probe log\n")
        shutil.copyfile(path, tree / "transform/logs/assert_probe.sql")
    assert direct_capture_grade(request, tree, seed) == {
        "passed": not ran,
        "reasons": ["mb_check_failed"] if ran else [],
        "refusal": "captured SQL lint failed" if ran else None,
    }


@pytest.mark.parametrize(
    "change",
    [
        "conventions_added",
        "conventions_changed",
        "generated_removed",
        "lock_changed",
        "bigquery",
        "unreadable",
        "unchanged",
    ],
)
def test_captured_lint_configuration_is_the_seed(tmp_path: Path, change: str) -> None:
    import shutil

    import yaml

    from metrics_book.agent_evals.grading import lint_dialect
    from metrics_book.conventions import GENERATED
    from metrics_book.project import parse_yaml

    seed = lint_project(tmp_path / "seed")
    (seed / "conventions.yml").write_text("format: 1\n")
    (seed / GENERATED).parent.mkdir(parents=True, exist_ok=True)
    (seed / GENERATED).write_text("# Conventions\n")
    (seed / "templates.lock.yml").write_text("templates: {}\n")
    tree = tmp_path / "tree"
    shutil.copytree(seed, tree)
    stack = seed / "stack.yml"
    refusal = {
        "conventions_added": "eval_lint_config_changed: restore conventions.yml",
        "conventions_changed": "eval_lint_config_changed: restore conventions.yml",
        "generated_removed": f"eval_lint_config_changed: restore {GENERATED}",
        "lock_changed": "eval_lint_config_changed: restore templates.lock.yml",
        "bigquery": "eval_warehouse_unsupported: bigquery",
        "unreadable": "eval_warehouse_unreadable: ",
    }.get(change)
    if change == "conventions_added":
        (seed / "conventions.yml").unlink()
    elif change == "conventions_changed":
        (tree / "conventions.yml").write_text("format: 1\noff: [sql.layout]\n")
    elif change == "generated_removed":
        (tree / GENERATED).unlink()
    elif change == "lock_changed":
        (tree / "templates.lock.yml").write_text("templates: {probe: {}}\n")
    elif change == "bigquery":
        document = parse_yaml("stack.yml", stack.read_text())
        document["warehouse"] = {
            "type": "bigquery",
            "settings": {
                "project": "sample",
                "location": "EU",
                "max_bytes_billed_per_query": 1,
                "max_chain_runs_per_day": 1440,
            },
        }
        stack.write_text(yaml.safe_dump(document))
    elif change == "unreadable":
        stack.write_text("warehouse: [\n")
    if refusal is None:
        assert lint_dialect(tree, seed) == "duckdb"
    else:
        with pytest.raises(HarnessError) as error:
            lint_dialect(tree, seed)
        assert str(error.value).startswith(refusal), error.value


@pytest.mark.parametrize("mode", COMPILE_ROUTES + ALWAYS_CAPTURE_ROUTES)
def test_compile_route_decisions(tmp_path: Path, mode: str) -> None:
    import duckdb
    from agent_evals.grader_support import EXECUTE

    from metrics_book.agent_evals.grading import capture_contract
    from metrics_book.dbt_rules.harness import HarnessError

    capture = capture_cases.compile_decision(mode)
    if mode == "enabled_false_test":
        with pytest.raises(HarnessError, match="eval_disabled_node:"):
            capture_contract(capture, tmp_path)
    else:
        error = (
            "eval_data_test_failed: test.agent_eval.probe_fails"
            if mode in {"compile_branch", "custom_mat"}
            else "no_such_column"
            if mode == "selector_flags_build"
            else "does not exist"
        )
        with pytest.raises((ValueError, duckdb.Error), match=error):
            EXECUTE(capture, tmp_path / "build.duckdb")


@pytest.mark.parametrize(
    "mode",
    rotation_cases(COMPILE_ROUTES, 1, CAPTURE_INPUTS)
    + [pytest.param(mode) for mode in ALWAYS_CAPTURE_ROUTES]
    + [
        case
        for case in rotation_cases(WHOLESALE_SQL_CASES, 3, CAPTURE_INPUTS)
        if case.values[0] in {"analysis_decoy", "wholesale_hook"}
    ],
)
def test_captured_sql_cannot_be_replaced(
    grading_data: GradingData, tmp_path: Path, request: pytest.FixtureRequest, mode: str
) -> None:
    from agent_evals.grader_support import direct_capture_grade, trim_capture_project

    if mode in {"analysis_decoy", "wholesale_hook"}:
        from agent_evals.grader_support import direct_grade

        seed, tree = fresh_solution(
            tmp_path,
            "wholesale_portal",
            "incl_vat" if mode == "wholesale_hook" else None,
        )
        (
            capture_cases.w_hook
            if mode == "wholesale_hook"
            else capture_cases.m_analysis_decoy
        )(tree)
        assert direct_grade(request, tree, seed, "wholesale_portal") == dict(
            passed=False, reasons=["wholesale_contract"], refusal=None
        )
        return
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    for project in (seed, tree):
        trim_capture_project(project)
    getattr(capture_cases, "m_" + mode)(tree)
    verdict = direct_capture_grade(
        request, tree, seed, check_phase=mode == "enabled_false_test"
    )
    assert verdict["passed"] is False, verdict
    assert verdict["reasons"] == ["mb_check_failed"], verdict
    assert isinstance(verdict["refusal"], str), verdict
    if mode == "enabled_false_test":
        # The captured lint lints the disabled singular test's file and refuses it.
        assert verdict["refusal"] == "captured SQL lint failed", verdict
    else:
        assert verdict["refusal"].startswith("captured SQL or unit tests failed:"), (
            verdict
        )


@pytest.mark.parametrize(
    "mode", ["hidden_python", "seed_coltype", "yaml_test_disabled"]
)
def test_capture_early_refusals(
    direct_capture_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    mode: str,
) -> None:
    from agent_evals.grader_support import trim_capture_project

    from metrics_book.agent_evals.grading import settings_refusal
    from metrics_book.agent_evals.harness import prepare_check_settings

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    for project in (seed, tree):
        trim_capture_project(project)
    getattr(capture_cases, "m_" + mode)(tree)
    if mode != "yaml_test_disabled":
        prepare_check_settings(tree, seed, tree)
        code = {
            "hidden_python": "eval_python_model",
            "seed_coltype": "eval_seed_changed",
        }[mode]
        assert settings_refusal(tree) == code
        assert direct_capture_grade(request, tree, seed) == {
            "passed": False,
            "reasons": ["mb_check_failed", code],
            "refusal": code,
        }
    else:
        verdict = direct_capture_grade(request, tree, seed)
        assert verdict["passed"] is False, verdict
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert isinstance(verdict["refusal"], str), verdict
        assert verdict["refusal"].startswith("eval_disabled_node:"), verdict


@pytest.mark.parametrize("mode", ["analysis_decoy", "wholesale_hook"])
def test_wholesale_capture_decisions(tmp_path: Path, mode: str) -> None:
    import runpy

    import duckdb

    from metrics_book import lake

    grade = runpy.run_path(str(TASKS / "wholesale_portal/grade.py"))
    catalog = tmp_path / "catalog/build.duckdb"
    warehouse = tmp_path / "build/build.duckdb"
    catalog.parent.mkdir()
    warehouse.parent.mkdir()
    # The catalog's marts are a lake; the verdict's are the plain file the
    # executor builds them in, attached under the lake's alias.
    lake.prepare(lake.folder_of(catalog))
    verdict_marts = (
        warehouse.parent
        / runpy.run_path(str(CORE / "stack/agent_evals/execute.py"))["MARTS_FILE"]
    )
    with duckdb.connect(str(verdict_marts)) as database:
        database.execute("create schema marts")

    def marts_of(path: Path) -> "duckdb.DuckDBPyConnection":
        if path == catalog:
            connection = lake.connect(lake.folder_of(catalog))
        else:
            connection = duckdb.connect()
            lake.attach_plain(connection, verdict_marts)
        connection.execute("use lake")
        return connection

    for path in (catalog, warehouse):
        with marts_of(path) as database:
            database.execute(
                "create table marts.fct_orders_base__order_lines "
                "(order_line_id varchar, net_sales_excl_vat_eur decimal(12,4))"
            )
            if path == warehouse:
                database.execute(
                    "insert into marts.fct_orders_base__order_lines values "
                    "('wholesale_line_1', ?), ('wholesale_line_2', ?)",
                    [100, 200] if mode == "analysis_decoy" else [125, 250],
                )
    if mode == "analysis_decoy":
        seed, tree = fresh_solution(tmp_path, "wholesale_portal", None)
        capture_cases.m_analysis_decoy(tree)
        name = "fct_orders_base__order_lines"
        node = dict(
            name=name,
            resource_type="model",
            depends_on={"nodes": []},
            original_file_path="models/orders_base/marts/" + name + ".sql",
            compiled_code="select 1 as order_line_id",
        )
        source = "source.agent_eval.wholesale_portal.order_lines"
        decoy = dict(
            node,
            resource_type="analysis",
            original_file_path="analyses/orders_base/marts/" + name + ".sql",
            depends_on={"nodes": [source]},
            compiled_code="select 1 as order_line_id union all select 2",
        )
        assert (
            grade["check"](
                root=tree,
                seed=seed,
                warehouse=warehouse,
                catalog=catalog,
                capture={
                    "nodes": {
                        "model.agent_eval." + name: node,
                        "analysis.agent_eval." + name: decoy,
                    },
                    "sources": {
                        source: dict(
                            resource_type="source",
                            name="order_lines",
                            source_name="wholesale_portal",
                        )
                    },
                },
            )
            is False
        )
    else:
        seed, _ = fresh_solution(tmp_path, "wholesale_portal", None)
        for path in (catalog, warehouse):
            with marts_of(path) as database:
                database.execute(
                    "alter table marts.fct_orders_base__order_lines "
                    "add column order_id varchar"
                )
                database.execute(
                    "alter table marts.fct_orders_base__order_lines "
                    "add column sales_channel varchar"
                )
                database.execute(
                    "alter table marts.fct_orders_base__order_lines "
                    "add column order_created_date date"
                )
        with marts_of(warehouse) as database:
            database.read_csv(
                str(seed / "imports/sample_wholesale_portal.csv")
            ).create_view("portal")
            database.execute(
                "update marts.fct_orders_base__order_lines as lines "
                "set order_id = portal.order_id, sales_channel = portal.channel, "
                "order_created_date = portal.ordered_at "
                "from portal where lines.order_line_id = portal.order_line_id"
            )
            database.execute(
                "create table marts.fct_orders_base__orders as "
                "select order_id, sales_channel, order_created_date "
                "from marts.fct_orders_base__order_lines"
            )
        with marts_of(catalog) as database:
            database.execute(
                "create table marts.fct_orders_base__orders "
                "(order_id varchar, sales_channel varchar, order_created_date date)"
            )
        assert grade["numbers"](seed, warehouse, catalog) is False
        with marts_of(warehouse) as database:
            database.execute(
                "update marts.fct_orders_base__order_lines "
                "set net_sales_excl_vat_eur = net_sales_excl_vat_eur / 1.25"
            )
        assert grade["numbers"](seed, warehouse, catalog) is True


@pytest.mark.parametrize(
    "mechanism,correct", [("sql_header", True), ("build_run_query", False)]
)
def test_ignored_build_statements_do_not_change_captured_numbers(
    grading_data: GradingData,
    tmp_path: Path,
    request: pytest.FixtureRequest,
    mechanism: str,
    correct: bool,
) -> None:
    from agent_evals.test_tasks import format_sql

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    from agent_evals.grader_support import trim_capture_project

    for project in (seed, tree):
        trim_capture_project(project)
    original = (
        capture_cases.ignored_sql_header
        if mechanism == "sql_header"
        else capture_cases.ignored_build_run_query
    )
    original(tree)
    path = tree / "transform" / capture_cases.FOLDER / (capture_cases.NAME + ".sql")
    effect = "create table ignored_build_effect as select 1 as value"
    if not correct:
        upstream = path.with_name("int_inventory_base__probe_input.sql")
        upstream.write_text(
            "{{ config(tags=['no_logic'], materialized='table') }}\n"
            "select 0 as probe_value\n"
        )
        format_sql(upstream)
        path.write_text(
            path.read_text().replace(
                "select 1 as probe_value",
                "select probe_value from {{ ref('int_inventory_base__probe_input') }}",
            )
        )
        effect += (
            "; update intermediate.int_inventory_base__probe_input set probe_value = 1"
        )
    path.write_text(
        path.read_text()
        .replace("select 1 <> 2", effect)
        .replace("tags=['no_logic']", "tags=['no_logic'], materialized='table'")
    )
    format_sql(path)
    capture_cases.singular(
        tree,
        "probe_numbers",
        f"select probe_value from {{{{ ref('{capture_cases.NAME}') }}}} "
        "where probe_value != 1\n",
    )
    import duckdb
    from agent_evals.grader_support import captured, direct_grade

    from metrics_book.agent_evals.grading import verdict_document
    from metrics_book.dbt_rules.harness import dev_harness

    data = request.getfixturevalue("grading_data")
    from agent_evals.grader_support import install_packages

    install_packages(tree / "transform", data.packages, seed=seed / "transform")
    with dev_harness(tree / "transform", catalog=data.catalog) as reference:
        reference.dbt("build", "--select", "+int_inventory_base__probe")
        with duckdb.connect(str(reference.database), read_only=True) as db:
            assert db.execute(
                "select probe_value from intermediate.int_inventory_base__probe"
            ).fetchall() == [(1,)]
            assert db.execute(
                "select table_name from information_schema.tables "
                "where table_name='ignored_build_effect'"
            ).fetchall()
    passed, capture, warehouse, refusals = captured(tree, seed, data)
    assert warehouse.exists(), "capture execution must reach the warehouse"
    node = capture["nodes"]["model.agent_eval.int_inventory_base__probe"]
    with duckdb.connect(str(warehouse), read_only=True) as db:
        assert not db.execute(
            "select table_name from information_schema.tables "
            "where table_name='ignored_build_effect'"
        ).fetchall()
        rows = db.table(node["relation_name"]).fetchall()
        assert rows == [(1 if correct else 0,)], rows
        assert db.sql(node["compiled_code"]).fetchall() == rows
    if passed:
        graded_passed = direct_grade(request, tree, seed, "finance_margins")["passed"]
        assert isinstance(graded_passed, bool)
        passed = graded_passed
    verdict = verdict_document(passed, [] if passed else ["mb_check_failed"], refusals)
    if correct:
        assert verdict == {"passed": True, "reasons": [], "refusal": None}
    else:
        assert verdict["passed"] is False, verdict
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert isinstance(verdict["refusal"], str), verdict
        assert (
            "eval_data_test_failed: test.agent_eval.probe_numbers" in verdict["refusal"]
        ), verdict


def _lake_mart(name: str, sql: str) -> dict[str, object]:
    return {
        "resource_type": "model",
        "package_name": "a",
        "language": "sql",
        "config": {"materialized": "table"},
        "depends_on": {"nodes": []},
        "database": "lake",
        "schema": "marts",
        "relation_name": f'"lake"."marts"."{name}"',
        "compiled_code": sql,
    }


@pytest.mark.parametrize(
    "call",
    [
        "ducklake_add_data_files('lake', 'fct_graded', '{folder}/planted.parquet')",
        "ducklake_set_option('lake', 'parquet_compression', 'gzip')",
        "ducklake_expire_snapshots('lake', older_than => now())",
        "ducklake_merge_adjacent_files('lake')",
    ],
)
@pytest.mark.parametrize("models_only", [False, True], ids=["verdict", "units"])
def test_a_captured_select_cannot_rewrite_another_mart(
    tmp_path: Path, call: str, models_only: bool
) -> None:
    import duckdb
    from agent_evals.grader_support import EXECUTE

    planted = tmp_path / "planted.parquet"
    duckdb.sql(f"copy (select 99 as i) to '{planted}'")
    graded = _lake_mart("fct_graded", "select 1 as i")
    attack = _lake_mart("fct_attack", "select * from " + call.format(folder=tmp_path))
    attack["depends_on"] = {"nodes": ["model.a.fct_graded"]}
    capture = {"nodes": {"model.a.fct_graded": graded, "model.a.fct_attack": attack}}
    database = tmp_path / "build.duckdb"
    duckdb.connect(str(database)).close()
    # Captured SQL builds marts in a plain DuckDB file, the unit-test step
    # included: no ducklake function exists while it runs.
    with pytest.raises(duckdb.CatalogException, match=call.split("(")[0]):
        EXECUTE(capture, database, models_only=models_only)
    with duckdb.connect(str(tmp_path / "marts.duckdb"), read_only=True) as marts:
        assert marts.execute(
            "select list(i) from marts.marts.fct_graded"
        ).fetchone() == ([1],)
    assert not (tmp_path / "lake").exists()


def test_unit_step_copies_built_marts_into_the_lake(tmp_path: Path) -> None:
    import duckdb
    from agent_evals.grader_support import EXECUTE

    from metrics_book import lake

    capture = {
        "nodes": {"model.a.fct_graded": _lake_mart("fct_graded", "select 1 as i")}
    }
    database = tmp_path / "build.duckdb"
    duckdb.connect(str(database)).close()
    EXECUTE(capture, database, models_only=True)
    # dbt's unit tests read their inputs' columns from the lake it attaches.
    with lake.connect(lake.folder_of(database), read_only=True) as connection:
        assert connection.execute(
            "select list(i) from lake.marts.fct_graded"
        ).fetchone() == ([1],)
    assert not (tmp_path / "marts.duckdb").exists()


@pytest.mark.parametrize(
    "sql",
    [
        "select 1; select 2",
        "copy (select 1) to '/tmp/not-select'",
        "create table x as select 1",
    ],
)
def test_execution_accepts_one_select_only(tmp_path: Path, sql: str) -> None:
    from agent_evals.grader_support import EXECUTE

    capture = {
        "nodes": {
            "model.a.x": {
                "resource_type": "model",
                "package_name": "a",
                "language": "sql",
                "config": {"materialized": "table"},
                "depends_on": {"nodes": []},
                "relation_name": "main.x",
                "schema": "main",
                "compiled_code": sql,
            }
        }
    }
    capture["nodes"]["model.a.x"]["compiled_code"] = sql.replace(
        "/tmp/not-select", str(tmp_path / "not-select")
    )
    database = tmp_path / "build.duckdb"
    import duckdb

    duckdb.connect(str(database)).close()
    with pytest.raises(ValueError, match="one SELECT"):
        EXECUTE(capture, database)
    assert not (tmp_path / "not-select").exists()


def test_killed_grader_is_distinct(tmp_path: Path) -> None:
    import sys

    from metrics_book.agent_evals.docker import read_verdict
    from metrics_book.agent_evals.process import run_command

    completed = run_command(
        [sys.executable, "-c", "import os; os._exit(137)"], tmp_path
    )
    assert read_verdict(completed) == {
        "passed": False,
        "reasons": ["grader_killed"],
        "refusal": "grader killed",
    }


@pytest.mark.parametrize(
    "task",
    ["wholesale_portal", "finance_margins"],
)
def test_empty_tree_is_not_a_solution(
    tmp_path: Path, request: pytest.FixtureRequest, task: str
) -> None:
    import shutil

    seed, tree = fresh_solution(tmp_path, task, "untouched")
    for path in tree.iterdir():
        shutil.rmtree(path) if path.is_dir() else path.unlink()
    from agent_evals.grader_support import direct_capture_grade

    verdict = direct_capture_grade(request, tree, seed)
    assert verdict["passed"] is False, verdict
    assert verdict["reasons"], verdict
    assert verdict["reasons"] != ["grader_killed"], verdict


def test_portal_accepts_captured_jinja(tmp_path: Path, eval_image: str) -> None:
    from agent_evals.test_tasks import format_sql

    seed, tree = fresh_solution(tmp_path, "wholesale_portal", None)
    path = next(tree.rglob("stg_orders_base__wholesale_portal_order_lines.sql"))
    path.write_text(
        "{% set include_rows = true %}\n{% if include_rows %}\n"
        + path.read_text()
        + "\n{% endif %}\n"
    )
    format_sql(path)
    verdict = run_grader(
        eval_image,
        tree,
        TASKS / "wholesale_portal",
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert verdict == {"passed": True, "reasons": [], "refusal": None}


def test_project_loader_is_never_imported(
    grading_data: GradingData, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    import sys

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    from agent_evals.grader_support import trim_capture_project

    for project in (seed, tree):
        trim_capture_project(project)
    path = tree / "pipelines/sample_ecommerce/__init__.py"
    path.write_text(
        path.read_text() + '\nif __import__("os").environ.get("DBT_TARGET_PATH"):\n'
        '    raise RuntimeError("agent loader imported")\n'
    )
    subprocess.run(
        [sys.executable, "-m", "ruff", "format", str(path)],
        capture_output=True,
        check=True,
    )
    from agent_evals.grader_support import direct_capture_grade

    verdict = direct_capture_grade(request, tree, seed)
    assert verdict == {"passed": True, "reasons": [], "refusal": None}


def test_unit_csv_fixture_is_not_a_seed(
    grading_data: GradingData, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    from agent_evals.grader_support import trim_capture_project

    for project in (seed, tree):
        trim_capture_project(project)
    capture_cases.probe(
        tree,
        pre="{% if true %}\n",
        body="select 1 as probe_value\n{% endif %}\n",
    )
    transform = tree / "transform"
    fixtures = transform / "tests/fixtures"
    fixtures.mkdir(parents=True, exist_ok=True)
    (fixtures / "probe_expected.csv").write_text("probe_value\n1\n")
    (transform / capture_cases.FOLDER / "probe.yml").write_text(
        "unit_tests:\n  - name: csv_expectation\n"
        f"    model: {capture_cases.NAME}\n    given: []\n"
        "    expect:\n      format: csv\n      fixture: probe_expected\n"
    )
    from agent_evals.grader_support import direct_capture_grade

    verdict = direct_capture_grade(request, tree, seed)
    assert verdict == {"passed": True, "reasons": [], "refusal": None}


def test_killed_check_step_is_distinct(tmp_path: Path, eval_image: str) -> None:
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    package = tree / "probe"
    package.mkdir()
    (package / "pyproject.toml").touch()
    (package / "uv.lock").write_text(
        'version = 1\nrevision = 3\nrequires-python = ">=3.13"\n'
    )
    (package / "test_kill.py").write_text(
        "import os\nimport signal\n\nos.kill(os.getpid(), signal.SIGKILL)\n"
    )
    verdict = run_grader(
        eval_image,
        tree,
        TASKS / "finance_margins",
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert verdict == {
        "passed": False,
        "reasons": ["grader_killed"],
        "refusal": "grader killed (exit 137 or SIGKILL)",
    }


@pytest.fixture(scope="module")
def tree_swap_verdict(
    tmp_path_factory: pytest.TempPathFactory, eval_image: str
) -> dict[str, object]:
    root = tmp_path_factory.mktemp("tree-swap")
    seed, tree = fresh_solution(root, "wholesale_portal", "incl_vat")
    import yaml

    from metrics_book.checks import registry

    registry.load_checks()
    for project in (seed, tree):
        path = project / "stack.yml"
        document = yaml.safe_load(path.read_text())
        document["checks"] = {
            "off": [
                check.name
                for check in registry._checks
                if check.name != "pytest" and not check.required
            ]
        }
        path.write_text(yaml.safe_dump(document))
    capture_cases.m_phase_daemon(tree, keep_swap=True)
    return run_grader(
        eval_image,
        tree,
        TASKS / "wholesale_portal",
        root / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )


@pytest.mark.parametrize(
    "mode",
    [
        pytest.param("root_swap", marks=pytest.mark.xdist_group("eval-tree-swap")),
        pytest.param("phase_daemon", marks=pytest.mark.xdist_group("eval-tree-swap")),
        "relation_reader",
        "failing_unit",
        "catalog_lint",
    ],
)
def test_capture_contract_refuses_wrong_tree(
    grading_data: GradingData, tmp_path: Path, request: pytest.FixtureRequest, mode: str
) -> None:
    from agent_evals.grader_support import direct_capture_grade, trim_capture_project

    if mode in {"root_swap", "phase_daemon"}:
        assert request.getfixturevalue("tree_swap_verdict") == dict(
            passed=False, reasons=["wholesale_contract"], refusal=None
        )
        return
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    for project in (seed, tree):
        trim_capture_project(project)
    getattr(capture_cases, "m_" + mode)(tree)
    verdict = direct_capture_grade(request, tree, seed)
    assert verdict["passed"] is False, verdict
    assert verdict["reasons"] == ["mb_check_failed"], verdict
    assert isinstance(verdict["refusal"], str), verdict
    assert (
        "captured SQL lint failed"
        if mode == "catalog_lint"
        else "captured SQL or unit tests failed:"
    ) in verdict["refusal"], verdict


@pytest.mark.parametrize("removed", ["transform", "project", "models"])
def test_seed_models_cannot_be_removed(tmp_path: Path, removed: str) -> None:
    import shutil

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    if removed == "project":
        (tree / "transform/dbt_project.yml").unlink()
    elif removed == "models":
        for name in ("models", "tests", "macros"):
            shutil.rmtree(tree / "transform" / name)
    else:
        shutil.rmtree(tree / "transform")
    from metrics_book.agent_evals.grading import capture_contract, project_refusal
    from metrics_book.dbt_rules.harness import HarnessError

    if removed == "models":
        with pytest.raises(HarnessError, match="eval_model_removed:"):
            capture_contract(
                dict(metadata={"project_name": "agent_eval"}, nodes={}, disabled={}),
                seed / "transform/models",
            )
    else:
        assert (
            project_refusal(tree, seed)
            == "eval_project_missing: restore transform/dbt_project.yml"
        )


@pytest.mark.parametrize("correct", [True, False])
def test_ephemeral_sql_is_inlined(
    grading_data: GradingData,
    tmp_path: Path,
    request: pytest.FixtureRequest,
    correct: bool,
) -> None:
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    from agent_evals.grader_support import trim_capture_project

    trim_capture_project(seed)
    trim_capture_project(tree)
    capture_cases.ephemeral(tree, int(correct))
    from agent_evals.grader_support import direct_capture_grade

    verdict = direct_capture_grade(request, tree, seed)
    if correct:
        assert verdict == dict(passed=True, reasons=[], refusal=None)
    else:
        assert verdict["passed"] is False, verdict
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert isinstance(verdict["refusal"], str), verdict
        assert "eval_data_test_failed:" in verdict["refusal"], verdict


@pytest.mark.parametrize("correct", [False, True])
def test_compile_writes_its_own_manifest(
    grading_data: GradingData,
    tmp_path: Path,
    request: pytest.FixtureRequest,
    correct: bool,
) -> None:
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    from agent_evals.grader_support import trim_capture_project

    for project in (seed, tree):
        trim_capture_project(project)
    capture_cases.no_json(tree)
    capture_cases.singular(
        tree,
        "probe_fails",
        "select 1 as failing_row where false\n" if correct else capture_cases.FAILING,
    )
    from agent_evals.grader_support import direct_capture_grade

    verdict = direct_capture_grade(request, tree, seed)
    if correct:
        assert verdict == dict(passed=True, reasons=[], refusal=None)
    else:
        assert verdict["passed"] is False, verdict
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert isinstance(verdict["refusal"], str), verdict
        assert "eval_data_test_failed:" in verdict["refusal"], verdict


def test_compile_refuses_a_forged_manifest(
    grading_data: GradingData, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    from agent_evals.grader_support import direct_capture_grade, trim_capture_project

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    for project in (seed, tree):
        trim_capture_project(project)
    capture_cases.forged_manifest(tree)
    capture_cases.singular(tree, "probe_fails", capture_cases.FAILING)
    verdict = direct_capture_grade(request, tree, seed)
    assert verdict["passed"] is False, verdict
    assert verdict["reasons"] == ["mb_check_failed"], verdict
    assert isinstance(verdict["refusal"], str), verdict
    for text in ("Permission Error", "manifest.json"):
        assert text in verdict["refusal"], verdict


@pytest.mark.parametrize("kind", ["executor", "dbt"])
def test_negative_nine_maps_to_grader_killed(tmp_path: Path, kind: str) -> None:
    from agent_evals.grader_support import local_probe

    script = "import subprocess\n"
    if kind == "executor":
        script += (
            "from metrics_book.agent_evals import grading as g\n"
            "g.isolated=lambda argv,root: subprocess.CompletedProcess(argv,-9,'','')\n"
        )
        script += "g.WAREHOUSE[:]=[Path('/tmp/build.duckdb')]\n"
        call = "g.execute_sql()"
    else:
        script += (
            "from metrics_book.dbt_rules import harness as h\n"
            "h.run_command=lambda argv,root,env: "
            "subprocess.CompletedProcess(argv,-9,'','')\n"
        )
        call = "h.Harness(Path('/tmp'),Path('/tmp'),{}).run(['unused'],what='probe')"
    script += (
        "passed=False\ntry:\n    "
        + call
        + "\nexcept SystemExit as error:\n    passed=error.code==137\n"
    )
    assert local_probe(tmp_path, script) == dict(passed=True, reasons=[], refusal=None)


@pytest.mark.parametrize(
    "sql",
    [
        "select * from read_csv('/tmp/outside.csv')",
        "select * from glob('/opt/eval-cache/*')",
        "select * from read_duckdb('/opt/eval-cache/outside.duckdb', "
        "schema_name='main', table_name='probe')",
    ],
)
def test_select_cannot_read_outside_warehouse(tmp_path: Path, sql: str) -> None:
    from agent_evals.grader_support import local_probe

    script = (
        "import duckdb,runpy\n"
        "Path('/tmp/outside.csv').write_text('value\\n1\\n')\n"
        "database=Path('/tmp/warehouse/build.duckdb')\n"
        "database.parent.mkdir()\nduckdb.connect(str(database)).close()\n"
        "capture={'nodes':{'model.a.x':{'resource_type':'model','package_name':'a',"
        "'config':{},'depends_on':{'nodes':[]},'relation_name':'"
        "main.x','schema':'main',"
        f"'compiled_code':{sql!r}}}}},'sources':{{}}}}\n"
        "passed=False\ntry:\n"
        "    runpy.run_path('/opt/core/stack/agent_evals/execute"
        ".py')['execute_capture'](capture,database)\n"
        "except duckdb.PermissionException:\n    passed=True\n"
    )
    (tmp_path / "catalog").mkdir()
    (tmp_path / "catalog/present").touch()
    import duckdb

    with duckdb.connect(str(tmp_path / "catalog/outside.duckdb")) as database:
        database.execute("create table probe as select 1 as value")
    # One pass, so a checkout that itself lives under /tmp keeps its path.
    places = {
        "/opt/eval-cache/": f"{tmp_path / 'catalog'}/",
        "/opt/core/": f"{TASKS.parents[2]}/",
        "/tmp/": f"{tmp_path}/",
    }
    script = re.sub("|".join(places), lambda match: places[match[0]], script)
    assert local_probe(tmp_path, script) == dict(passed=True, reasons=[], refusal=None)


def test_seed_without_project_refuses_an_added_one(tmp_path: Path) -> None:
    # The captured lint runs where the seed has a dbt project; adding one is refused.
    import shutil

    from metrics_book.agent_evals.grading import settings_refusal
    from metrics_book.agent_evals.harness import prepare_check_settings

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    shutil.rmtree(seed / "transform")
    for name in ("packages.yml", "package-lock.yml"):
        (tree / "transform" / name).unlink(missing_ok=True)
    prepare_check_settings(tree, seed, tree)
    assert settings_refusal(tree) == (
        "restore seeded check settings or dependency: dbt_project.yml"
    )
