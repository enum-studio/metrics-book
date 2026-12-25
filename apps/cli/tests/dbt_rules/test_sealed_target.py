import json
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.checks.tools import CONFIG
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.dbt_rules.lint import main as lint
from metrics_book.output.refusal import RefusalError

SUGGESTION = (
    "A sealed run compiles only on the harness's own DuckDB catalog. "
    "Lint with a dialect that has no vendor function list, or run without "
    "the catalog."
)
MODEL = {"models/orders.sql": "select 1 as order_id\n"}


def test_sealed_harness_refuses_another_target(tmp_path: Path) -> None:
    project = write_project(tmp_path, MODEL)
    state = tmp_path / "state"
    state.mkdir()
    with (
        pytest.raises(RefusalError) as raised,
        dev_harness(project, {"type": "snowflake"}, state=state, sealed=True),
    ):
        pass
    [refusal] = raised.value.refusals
    assert refusal.code == "dbt_sealed_target"
    assert refusal.field == "target"
    assert refusal.value == "snowflake"
    assert "own DuckDB catalog" in refusal.rule
    assert refusal.suggestion == SUGGESTION
    assert not (state / "profiles.yml").exists()


def test_lint_reports_the_sealed_refusal_with_its_code(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(tmp_path, MODEL)
    catalog = tmp_path / "catalog.duckdb"
    catalog.write_bytes(b"")
    argv = ["--json", "--config", f"{CONFIG}/sqlfluff.cfg", "--dialect", "bigquery"]
    assert lint([*argv, str(project)], catalog=catalog) == 1
    refusals = json.loads(capsys.readouterr().out)["refusals"]
    assert [r["code"] for r in refusals] == ["dbt_sealed_target"]
    assert refusals[0]["suggestion"] == SUGGESTION
