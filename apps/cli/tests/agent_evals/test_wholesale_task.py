"""The wholesale_portal task's graders, run as their own agent-eval shard.

The task's solutions and helpers come from test_tasks.py; this file holds
only the wholesale cases, so each shard keeps well within its deadline.
"""

import json
import runpy
import shutil
import uuid
from collections.abc import Callable
from copy import deepcopy
from pathlib import Path
from typing import Any

import duckdb
import pytest
from agent_evals.grader_support import CHECK_FAILED, GradingData
from agent_evals.grader_support import wholesale_capture as wholesale_capture
from agent_evals.test_tasks import (
    CASES,
    CORE,
    LINES,
    TASKS,
    format_sql,
    fresh_solution,
    mutate_solution,
)
from cli_support import resource_prefix
from test_rotation_support import rotation_cases

from metrics_book.agent_evals.docker import run_grader

WHOLESALE_FILES = (
    "no_tests",
    "no_unit_test",
    "no_docs",
    "no_keys",
    "no_heading",
    "changed_sales",
)
WHOLESALE_ROUTES = [
    c for c in CASES["wholesale_portal"] if c not in WHOLESALE_FILES
] + ["analysis_decoy", "wholesale_hook"]

REFUSED = {
    "bad_names": [],
    "bad_format": [],
    "bad_lint": [],
    "no_source": [],
    "wrong_source": [],
    "where_false": [],
    "disconnected": ["staging_contract.adapter_model_unused"],
    "no_union": ["staging_contract.adapter_model_unused"],
    "join": ["staging_contract.reads_adapter_directly"],
    "no_tests": ["staging_contract.column_missing", "staging_contract.not_enforced"],
}


@pytest.mark.parametrize("bad", [None, *REFUSED])
def test_wholesale_staging_contract_codes(
    tmp_path: Path,
    bad: str | None,
    grading_data: GradingData,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from agent_evals.grader_support import install_packages

    from metrics_book.dbt_rules.contracts import NOTES
    from metrics_book.dbt_rules.contracts import main as check_contracts

    seed, tree = fresh_solution(tmp_path, "wholesale_portal", bad)
    transform = tree / "transform"
    install_packages(transform, grading_data.packages, seed=seed / "transform")
    result = check_contracts([str(transform)])
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    # Unfilled-column notes do not refuse a solution.
    check_codes = sorted(
        {
            finding["code"]
            for finding in findings
            if finding["code"].startswith("staging_contract.")
            and finding["code"] not in NOTES
        }
    )
    assert check_codes == (REFUSED[bad] if bad is not None else []), findings
    assert result == int(bool(check_codes) or bad in {"no_source", "wrong_source"}), (
        findings
    )


@pytest.mark.parametrize("bad", [None, *WHOLESALE_FILES])
def test_wholesale_files(
    tmp_path: Path,
    bad: str | None,
    wholesale_capture: tuple[dict[str, Any], Path],
    grading_data: GradingData,
) -> None:
    seed, tree = fresh_solution(tmp_path, "wholesale_portal", bad)
    capture, warehouse = wholesale_capture
    check = runpy.run_path(str(TASKS / "wholesale_portal/grade.py"))["check"]
    assert check(
        root=tree,
        seed=seed,
        capture=capture,
        warehouse=warehouse,
        catalog=grading_data.catalog,
    ) is (bad is None)


@pytest.mark.parametrize("case", WHOLESALE_ROUTES)
def test_wholesale_decisions(
    tmp_path: Path,
    case: str,
    wholesale_capture: tuple[dict[str, Any], Path],
    grading_data: GradingData,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # The rotated compile routes must still have their grading decision proved.
    seed, tree = fresh_solution(tmp_path, "wholesale_portal", None)
    capture, warehouse = wholesale_capture
    capture = deepcopy(capture)
    module = runpy.run_path(str(TASKS / "wholesale_portal/grade.py"))
    merge = next(n for n in capture["nodes"].values() if n["name"] == LINES)
    if case in {"where_false", "incl_vat", "wholesale_hook"}:
        warehouse = tmp_path / "wrong.duckdb"
        shutil.copyfile(wholesale_capture[1], warehouse)
        # The verdict's marts: the plain file the executor builds beside it.
        marts = runpy.run_path(str(CORE / "stack/agent_evals/execute.py"))["MARTS_FILE"]
        shutil.copyfile(wholesale_capture[1].parent / marts, tmp_path / marts)
        with duckdb.connect(str(tmp_path / marts)) as database:
            database.execute(
                "update marts.marts.fct_orders_base__order_lines "
                "set net_sales_excl_vat_eur = net_sales_excl_vat_eur * 1.25 "
                "where order_line_id in ('wholesale_portal:wholesale_line_1', "
                "'wholesale_portal:wholesale_line_2')"
            )
    elif case in {"suppressed", "hash_suppressed"}:
        merge["raw_code"] = (
            ("-- " if case == "suppressed" else "-- # ")
            + "fmt: off\n"
            + merge["raw_code"]
        )
    elif case == "bad_names":
        mutate_solution(seed, tree, "wholesale_portal", case)
        merge["name"] = "merge"
        merge["original_file_path"] = "models/orders_base/staging/merge.sql"
    elif case in {"bad_format", "bad_lint"}:
        from agent_evals.grader_support import install_packages

        from metrics_book.checks.tools import CONFIG
        from metrics_book.dbt_rules.lint import main as lint

        mutate_solution(seed, tree, "wholesale_portal", case)
        path = next(tree.rglob(f"{LINES}.sql"))
        install_packages(tree / "transform", grading_data.packages)
        if case == "bad_lint":
            format_sql(path)
        code = lint(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                "--format-check",
                str(path),
            ],
            catalog=grading_data.catalog,
        )
        output = capsys.readouterr().out
        assert ("sqlfmt failed" if case == "bad_format" else "AL01") in output
        assert code == 1, output
        return
    elif case == "analysis_decoy":
        mart = next(
            node
            for node in capture["nodes"].values()
            if node["name"] == "fct_orders_base__order_lines"
            and node["resource_type"] == "model"
        )
        decoy = deepcopy(mart)
        decoy.update(
            resource_type="analysis",
            unique_id="analysis.agent_eval.decoy",
            original_file_path="analyses/orders_base/marts/fct_orders_base__order_lines.sql",
        )
        capture["nodes"][decoy["unique_id"]] = decoy
        mart["depends_on"]["nodes"] = []
        mart["compiled_code"] = "select 1"
    elif case in {"no_source", "wrong_source"}:
        capture["sources"] = {}
    elif case == "config":
        stage = next(
            node
            for node in capture["nodes"].values()
            if node["name"] == "stg_orders_base__wholesale_portal_order_lines"
        )
        stage["config"]["materialized"] = "view"
        assert module["check"](
            root=tree,
            seed=seed,
            capture=capture,
            warehouse=warehouse,
            catalog=grading_data.catalog,
        )
        # A build without the portal's lines: the webshop's marts alone.
        warehouse = tmp_path / "webshop.duckdb"
        marts = runpy.run_path(str(CORE / "stack/agent_evals/execute.py"))["MARTS_FILE"]
        shutil.copyfile(wholesale_capture[1].parent / marts, tmp_path / marts)
        with duckdb.connect(str(tmp_path / marts)) as database:
            database.execute(
                "delete from marts.marts.fct_orders_base__order_lines "
                "where order_line_id like 'wholesale_portal:%'"
            )
    else:
        for node in capture["nodes"].values():
            if node.get("compiled_code"):
                node["compiled_code"] = node["compiled_code"].replace(
                    "union all", "union"
                )
    assert (
        module["check"](
            root=tree,
            seed=seed,
            capture=capture,
            warehouse=warehouse,
            catalog=grading_data.catalog,
        )
        is False
    )


# One container case per verdict path: pass, mb check refusal, captured SQL
# refusal and wholesale_contract. The other cases share one of those paths and
# grade directly.
# bad_names and bad_format stay in the container too: there the checks see only
# the files changed since the seed commit, while the direct grader lints every
# file by explicit path.
WHOLESALE_CONTAINER = (
    None,
    "disconnected",
    "where_false",
    "incl_vat",
    "bad_format",
    "bad_names",
)
WHOLESALE_DIRECT = [
    c for c in [*WHOLESALE_FILES, *WHOLESALE_ROUTES] if c not in WHOLESALE_CONTAINER
]


def wholesale_case(tmp_path: Path, case: str | None) -> tuple[Path, Path]:
    from agent_evals import capture_cases

    seed, tree = fresh_solution(
        tmp_path, "wholesale_portal", "incl_vat" if case == "wholesale_hook" else case
    )
    if case == "wholesale_hook":
        capture_cases.w_hook(tree)
    elif case == "analysis_decoy":
        capture_cases.m_analysis_decoy(tree)
    return seed, tree


def assert_wholesale_verdict(verdict: dict[str, object], case: str | None) -> None:
    if case == "bad_format":
        # sqlfmt refuses it in the file phase. The agent phase no longer runs
        # sqlfluff, and a failed mb check stops grading before the captured lint.
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert verdict["refusal"] == CHECK_FAILED, verdict
    elif case == "bad_lint":
        # The grader's sealed captured lint, not its mb check, runs SQLFluff, and
        # its findings are the only failure.
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert verdict["refusal"] == "captured SQL lint failed", verdict
    elif case in REFUSED:
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert str(verdict["refusal"]).startswith(
            "captured SQL or unit tests failed:"
            if case == "where_false"
            else "mb check failed (format, lint, types, policy or tests)"
        ), verdict
    elif case not in (None, "config"):
        assert verdict["reasons"] == ["wholesale_contract"], verdict
        assert verdict["refusal"] is None, verdict
    assert verdict["passed"] is (case in (None, "config")), verdict
    assert bool(verdict["reasons"]) is not verdict["passed"], verdict
    assert verdict["reasons"] != ["grader_killed"], verdict


@pytest.mark.parametrize(
    "case",
    [pytest.param(case, id=case or "solution") for case in WHOLESALE_CONTAINER],
)
def test_wholesale_capture_routes(
    eval_image: str, tmp_path: Path, case: str | None
) -> None:
    seed, tree = wholesale_case(tmp_path, case)
    # Each verdict path once through the grader's full mb check in its container.
    verdict = run_grader(
        eval_image,
        tree,
        TASKS / "wholesale_portal",
        tmp_path / "verdict",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert_wholesale_verdict(verdict, case)


@pytest.mark.parametrize(
    "case",
    rotation_cases(
        WHOLESALE_DIRECT,
        3,
        [
            "apps/cli/tests/agent_evals/test_tasks.py",
            "apps/cli/tests/agent_evals/test_wholesale_task.py",
            "apps/cli/tests/agent_evals/grader_support.py",
            "apps/cli/tests/agent_evals/capture_cases.py",
            "test_rotation_support.py",
            "stack/agent_evals/tasks/**",
            "apps/cli/src/metrics_book/agent_evals/**",
            "stack/agent_evals/execute.py",
            "apps/cli/src/metrics_book/dbt_rules/**",
            "templates/ecommerce/**",
        ],
    ),
)
def test_wholesale_direct_verdicts(
    direct_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    case: str,
) -> None:
    seed, tree = wholesale_case(tmp_path, case)
    verdict = direct_grade(request, tree, seed, "wholesale_portal", check_phase=True)
    assert_wholesale_verdict(verdict, case)
