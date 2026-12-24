"""The paid test's whole scenario without an account, and its models compiled for
BigQuery. Free, and with no Docker:

    uv run --frozen pytest -q -n 0 stack/e2e_real/test_stand_in.py"""

import json
import os
import subprocess
import sys
from collections.abc import Iterator
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import e2e_project
import pytest
import sqlglot
from preflight import CREDENTIAL, SETTINGS, program_environment

from metrics_book.dbt_profile import DEV_TARGET, write_profile
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.project.bigquery_types import lake_type
from metrics_book_runner.warehouses.duckdb import read_marts

RUN = Path(__file__).with_name("e2e_run.py")
BY_PARTITIONS = {
    "fct_e2e__merged",
    "fct_e2e__granted",
    "fct_e2e__expiring",
    "fct_e2e__overwritten",
    "fct_e2e__overwritten_by_copy",
    "fct_e2e__microbatched",
    "fct_e2e__day_deleted",
}


def test_every_step_passes_on_the_stand_in(tmp_path: Path) -> None:
    evidence = tmp_path / "evidence.json"
    environ = {k: v for k, v in os.environ.items() if k not in (CREDENTIAL, SETTINGS)}
    completed = subprocess.run(
        [sys.executable, str(RUN), "--stand-in", f"--evidence={evidence}"],
        env=program_environment(environ),
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, (
        completed.stdout[-6000:] + completed.stderr[-6000:]
    )
    found: dict[str, Any] = json.loads(evidence.read_text())
    steps = found["steps"]
    assert len(steps) == 10
    assert {step["status"] for step in steps.values()} == {"passed"}
    # DuckDB builds both here, so a mart that is not equal to the last digit is wrong.
    assert steps["first_run"]["equal_but_for_rounding"]["marts"] == {}
    assert len(steps["first_run"]["equal_to_duckdb"]) == len(found["reference_rows"])
    read = steps["changed_run"]["read"]
    assert {n for n in read if read[n]["read"] == "partitions"} == BY_PARTITIONS
    assert all(read[name]["partitions"] for name in BY_PARTITIONS)


@pytest.fixture(scope="module")
def compiled(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, Any]]:
    """The test's own models as dbt sends them to BigQuery on a later run, by name."""
    root = tmp_path_factory.mktemp("compiled").resolve() / "project"
    settings = {"project": "stand-in", "location": "EU"}
    settings |= {"max_bytes_billed_per_query": 1, "max_chain_runs_per_day": 1}
    today = datetime.now(UTC).date()
    e2e_project.make_project(root, "bigquery", settings, today=today)
    transform = root / "transform"
    for path in e2e_project.LATER.rglob("*.sql"):
        (root / path.relative_to(e2e_project.LATER)).write_text(path.read_text())
    # dbt asks the warehouse whether the table is there, and here is none to ask.
    (transform / "macros/always_incremental.sql").write_text(
        "{% macro is_incremental() %}{{ return(true) }}{% endmacro %}"
    )
    with dev_harness(transform) as original:
        target = {"type": "bigquery", "method": "oauth-secrets", "token": "stand-in"}
        target |= {"project": "stand-in", "dataset": "stand-in", "location": "EU"}
        write_profile(original.state, {**target, "threads": 1}, DEV_TARGET)
        run_id = "00000000-0000-0000-0000-000000000042"
        offline = {"HTTPS_PROXY": "http://127.0.0.1:9", "MB_RUN_ID": run_id}
        harness = replace(original, env={**original.env, **offline})
        harness.dbt(
            "compile",
            *("--select", "path:models/e2e", "path:snapshots", "path:functions"),
            *("--no-populate-cache", "--no-introspect"),
        )
        manifest = json.loads((harness.target / "manifest.json").read_text())
    nodes = [*manifest["nodes"].values(), *manifest["functions"].values()]
    yield {node["name"]: node for node in nodes}


def test_the_models_are_bigquerys_sql(compiled: dict[str, Any]) -> None:
    for name in e2e_project.own_models() - {"e2e_marts"}:
        sql = compiled[name]["compiled_code"]
        # A function is an expression in parentheses.
        assert sqlglot.parse_one(sql, read="bigquery"), name


def test_each_mart_says_its_types_as_a_stack_needs_to_start(
    compiled: dict[str, Any], tmp_path: Path
) -> None:
    """serve_init makes each mart empty before the first run, so it needs them."""
    manifest = tmp_path / "manifest.json"
    marts = {name for name in compiled if name.startswith(("fct_e2e", "dim_e2e"))}
    package = compiled["fct_e2e__merged"]["package_name"]
    manifest.write_text(
        json.dumps(
            {
                "metadata": {"project_name": package},
                "nodes": {name: compiled[name] for name in marts},
            }
        )
    )
    types = read_marts(manifest, lake_type)
    assert types.keys() == marts
    for name, columns in types.items():
        built = sqlglot.parse_one(compiled[name]["compiled_code"], read="bigquery")
        assert [column for column, _ in columns] == built.named_selects, name


def test_each_case_of_the_spec_has_a_model(compiled: dict[str, Any]) -> None:
    config = {name: node["config"] for name, node in compiled.items()}
    strategies = {
        name: each["incremental_strategy"]
        for name, each in config.items()
        if each.get("materialized") == "incremental"
    }
    assert strategies == {
        "fct_e2e__merged": "merge",
        "fct_e2e__granted": "merge",
        "fct_e2e__expiring": "merge",
        "fct_e2e__day_deleted": "merge",
        "fct_e2e__overwritten": "insert_overwrite",
        "fct_e2e__overwritten_by_copy": "insert_overwrite",
        "fct_e2e__microbatched": "microbatch",
    }
    for name in strategies:
        partition = config[name]["partition_by"]
        assert (partition["field"], partition["granularity"]) == ("happened_on", "day")
        copied = name == "fct_e2e__overwritten_by_copy"
        assert partition["copy_partitions"] is copied
    assert config["fct_e2e__expiring"]["partition_expiration_days"] > 0
    assert config["stg_e2e__events_kept"]["materialized"] == "materialized_view"
    assert config["int_e2e__merged_by_shop"]["materialized"] == "view"


def test_the_events_change_as_the_scenario_says() -> None:
    today = datetime(2026, 12, 23, tzinfo=UTC).date()
    first = e2e_project.first_events(today)
    after = {e.event_id: e for e in e2e_project.changed_events(first, today)}
    before = {event.event_id: event for event in first}
    kept = before.keys() & after.keys()
    assert after.keys() - before.keys() == {9101, 9102, 9103}
    assert len(before.keys() - after.keys()) == 1 + e2e_project.EVENTS_A_DAY
    changed = [id for id in kept if after[id] != before[id]]
    assert len(changed) == 3
    # Each is later than all there was, which is how the models find it.
    newest = max(event.updated_at for event in first)
    for id in (*changed, 9101, 9102, 9103):
        assert after[id].updated_at > newest
    assert sum(after[id].happened_on != before[id].happened_on for id in kept) == 1
