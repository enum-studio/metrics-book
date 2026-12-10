"""The template builds with empty contracts and a project's invented adapter."""

import json
import subprocess
import sys
from decimal import Decimal
from pathlib import Path

import duckdb
import pytest
import testkit
from templates_support import (
    add_awkward_source,
    install,
    project_without_sample,
    run_templates,
)

from metrics_book import lake
from metrics_book.agent_evals.process import run_command
from metrics_book.dbt_rules.harness import dev_harness


def dbt_rules(*arguments: str) -> subprocess.CompletedProcess[str]:
    """Run a dbt_rules tool, which takes the project's package lock itself.

    A test runs it after its own harness has released that lock, or the tool
    waits for the lock until the check deadline. Its output is one stream, as
    from the harness.
    """
    project = Path(arguments[-1])
    completed = run_command([sys.executable, "-m", *arguments], project, timeout=900)
    completed.stdout += completed.stderr
    return completed


@pytest.mark.parametrize("filled", [False, True], ids=["empty", "awkward"])
def test_contracts_build_on_project_data(tmp_path: Path, filled: bool) -> None:
    root = project_without_sample(tmp_path / "project")
    fills = add_awkward_source(root) if filled else {}
    with dev_harness(root / "transform") as harness:
        # The chain's load job publishes every `publish: true` record type
        # before dbt runs (jobs/load.py through record_publish.record_source),
        # so raw_records.budget exists typed and empty before the first budget.
        # mb check makes the same tables from sources.yml (dbt_rules/modes.py).
        harness.dbt("parse")
        harness.create_empty_sources(
            json.loads((harness.target / "manifest.json").read_text())
        )
        built = harness.dbt(
            "build",
            "--select",
            "path:models",
            "--exclude",
            "package:dbt_project_evaluator",
            check=False,
        )
        assert built.returncode == 0, built.stdout
        manifest = json.loads((harness.target / "manifest.json").read_text())
        with duckdb.connect(
            str(harness.database), read_only=True, config=lake.config()
        ) as connection:
            # The marts are tables of the lake beside the build file.
            lake.attach(connection, harness.lake, read_only=True)
            if not filled:
                facts = [
                    node
                    for node in manifest["nodes"].values()
                    if node["resource_type"] == "model"
                    and node["name"].startswith("fct_")
                    and node["package_name"] == manifest["metadata"]["project_name"]
                ]
                assert facts
                for node in facts:
                    assert connection.execute(
                        "select count(*) from query_table(?)", [node["relation_name"]]
                    ).fetchone() == (0,), node["name"]
            else:
                # Two ordinary lines: (2 * 120 - 15) / 1.25 + 60 / 1.25.
                # Gift cards and cancelled orders are excluded from this total.
                assert connection.execute(
                    "select sum(net_sales_excl_vat_eur) "
                    "from lake.marts.fct_orders_base__order_lines "
                    "where not is_gift_card and not is_cancelled_order"
                ).fetchone() == (Decimal("228.0000"),)
                assert connection.execute(
                    "select platform, sum(marketing_spend_excl_vat_eur) "
                    "from lake.marts.fct_marketing_base__ad_spend "
                    "group by 1 order by 1"
                ).fetchall() == [
                    ("invented_one", Decimal("12.3400")),
                    ("invented_two", Decimal("56.7800")),
                ]
                assert connection.execute(
                    "select shipping_refunds_excl_vat_eur "
                    "from lake.marts.fct_orders_base__orders "
                    "where order_id = 'awkward:ord_1'"
                ).fetchone() == (Decimal("4.0000"),)
                assert connection.execute(
                    "select has_discount_code from lake.marts.fct_orders_base__orders "
                    "where order_id = 'awkward:ord_1'"
                ).fetchone() == (True,)
                assert connection.execute(
                    "select sum(attributed_orders), "
                    "sum(attributed_net_sales_excl_vat_eur) "
                    "from lake.marts.fct_ecommerce_high_level__daily_campaign_results"
                ).fetchone() == (1, Decimal("180.0000"))
                assert connection.execute(
                    "select order_id, channel from lake.marts.fct_orders_base__orders "
                    "order by order_id"
                ).fetchall() == [
                    ("awkward:ord_1", "paid_search"),
                    ("awkward:ord_2", "no_tracked_visit"),
                    ("awkward:ord_3", "other"),
                    ("awkward:ord_4", "direct"),
                ]
    checked = dbt_rules("metrics_book.dbt_rules.contracts", str(root / "transform"))
    assert checked.returncode == 0, checked.stdout
    notes = [json.loads(line) for line in checked.stdout.splitlines()]
    unfilled = {
        note["field"]: note
        for note in notes
        if note["code"] == "staging_contract.unfilled"
    }
    # Published budget records fill the budget contract without sample data.
    assert "stg_planning_base__budget" not in unfilled
    assert len(unfilled) == 18 - 1 - len(fills)
    assert not unfilled.keys() & fills.keys()
    if not filled:
        assert (
            "ecommerce_inventory.latest_total_stock_value_at_cost_excl_vat"
            in unfilled["stg_inventory_base__inventory_snapshots"]["value"]["metrics"]
        )
    if filled:
        for mode in ("--catalog", "--evaluator"):
            result = dbt_rules("metrics_book.dbt_rules", mode, str(root / "transform"))
            assert result.returncode == 0, result.stdout


def test_unregistered_literal_root_remains_an_evaluator_finding(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project")
    installed = install(root)
    assert installed.exit_code == 0, installed.output
    removed = run_templates("remove", root, "--sample-only", "--keep-data")
    assert removed.exit_code == 0, removed.output
    staging = root / "transform/models/acme/staging"
    staging.mkdir(parents=True)
    (staging / "stg_acme__literal_rows.sql").write_text(
        "{{ config(materialized='view') }}\nselect 1 as row_id\n"
    )
    (staging / "staging.yml").write_text(
        "models:\n  - name: stg_acme__literal_rows\n"
        "    description: A literal root outside the fills file.\n"
        "    columns:\n      - name: row_id\n"
        "        description: The row's unique key.\n"
        "        data_tests: [unique, not_null]\n"
    )
    result = dbt_rules("metrics_book.dbt_rules", "--evaluator", str(root / "transform"))
    assert result.returncode == 1, result.stdout
    assert "fct_root_models" in result.stdout
    assert "child=stg_acme__literal_rows" in result.stdout


# Both invalid values share one project and one build; each test fails alone.
def test_invalid_project_values_fail_the_build(tmp_path: Path) -> None:
    root = project_without_sample(tmp_path / "project")
    add_awkward_source(root)
    models = root / "transform/models"
    path = models / "orders_base/staging/stg_orders_base__awkward_returns.sql"
    path.write_text(path.read_text().replace("'changed_mind'", "'SIZE_TOO_SMALL'"))
    path = (
        models
        / "marketing_base/staging/stg_marketing_base__invented_ads_two_ad_spend.sql"
    )
    path.write_text(path.read_text().replace("'campaign_2'", "'campaign_1'"))
    with dev_harness(root / "transform") as harness:
        result = harness.dbt(
            "build",
            "--select",
            "+fct_orders_base__returns +fct_marketing_base__ad_spend",
            "--indirect-selection",
            "buildable",
            check=False,
        )
    assert result.returncode == 1, result.stdout
    assert "ERROR=2 " in result.stdout, result.stdout
    lines = result.stdout.splitlines()
    for test_name in (
        "accepted_values_fct_orders_base__returns_return_reason",
        "assert_marketing_base__campaign_days_are_unique",
    ):
        at = [
            index
            for index, line in enumerate(lines)
            if line.rstrip().endswith(".yml)") and f"in test {test_name}" in line
        ]
        assert len(at) == 1, result.stdout
        assert "Got 1 result" in lines[at[0] + 1], result.stdout
