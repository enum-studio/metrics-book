"""Predict admission with the real scheduler, including its slot hold."""

import json
import subprocess
import sys
from pathlib import Path

import pytest
from apps.cli.scripts.simulate_full_run import simulate
from typer.testing import CliRunner

from metrics_book.checks.containers import CONTAINER_CPUS_ENV
from metrics_book.checks.registry import SUITE_WORKERS, Invocation
from metrics_book.cli import app


def test_simulation_keeps_slot_hold_and_image_dependency(tmp_path: Path) -> None:
    plan = [
        Invocation("test_images", "stack", ("test_images",)),
        Invocation("e2e main_duckdb", "stack", ("e2e main_duckdb",), weight=2),
        Invocation("heavy", "cli", ("heavy",), weight=4),
        Invocation(
            "reader", "cli", ("reader",), weight=2, after=frozenset({"test_images"})
        ),
        Invocation("tail", "cli", ("tail",)),
    ]
    seconds = {
        "test_images": 10,
        "e2e main_duckdb": 200,
        "heavy": 300,
        "reader": 150,
        "tail": 250,
    }
    cpus = {"e2e main_duckdb": 0.5}
    report = simulate(plan, seconds, cpus, 4, tmp_path)
    checks = {each.name: each for each in report.checks}
    assert {
        name: (each.start_seconds, each.end_seconds, each.cost_slots)
        for name, each in checks.items()
    } == {
        "test_images": (0, 10, 1),
        "heavy": (10, 310, 4),
        "tail": (310, 560, 1),
        "e2e main_duckdb": (310, 510, 1),
        "reader": (310, 460, 2),
    }
    # Three slots are free beside test_images, but the longest check holds them.
    assert checks["tail"].waited_on == ("slots",)
    assert checks["reader"].waited_on == ("after", "slots")
    assert report.total_seconds == 560
    assert report.critical_path == ("test_images", "heavy", "tail")
    assert simulate(plan, seconds, cpus, 4, tmp_path) == report


def test_resources_wait_without_consuming_all_slots(tmp_path: Path) -> None:
    plan = [
        Invocation("other", "cli", ("other",)),
        *[
            Invocation(name, "cli", (name,), resources=frozenset({"shared"}))
            for name in ("first", "second")
        ],
    ]
    report = simulate(plan, {"other": 5, "first": 5, "second": 7}, {}, 4, tmp_path)
    assert [(each.start_seconds, each.end_seconds) for each in report.checks] == [
        (0, 5),
        (0, 5),
        (5, 12),
    ]
    assert report.checks[2].waited_on == ("resource",)
    assert report.critical_path == ("first", "second")


def test_lower_budget_serializes_suites(tmp_path: Path) -> None:
    plan = [
        Invocation(name, "cli", (name,), weight=3) for name in ("longer", "shorter")
    ]
    seconds = {"longer": 200, "shorter": 150}
    parallel = simulate(plan, seconds, {}, 6, tmp_path)
    serial = simulate(plan, seconds, {}, 3, tmp_path)
    assert [(each.start_seconds, each.end_seconds) for each in parallel.checks] == [
        (0, 200),
        (0, 150),
    ]
    assert [(each.start_seconds, each.end_seconds) for each in serial.checks] == [
        (0, 200),
        (200, 350),
    ]
    assert serial.critical_path == ("longer", "shorter")


def test_stacks_over_the_container_budget_wait_while_light_checks_run(
    tmp_path: Path,
) -> None:
    plan = [
        Invocation("stack_a", "stack", ("stack_a",), container_cpus=9.5),
        Invocation("stack_b", "stack", ("stack_b",), container_cpus=9.5),
        Invocation("light", "cli", ("light",)),
    ]
    seconds = {"stack_a": 300, "stack_b": 200, "light": 100}
    report = simulate(plan, seconds, {}, 8, tmp_path, container_budget=12)
    checks = {each.name: each for each in report.checks}
    assert {
        name: (each.start_seconds, each.end_seconds) for name, each in checks.items()
    } == {"stack_a": (0, 300), "light": (0, 100), "stack_b": (300, 500)}
    assert checks["stack_b"].waited_on == ("containers",)
    assert report.container_budget == 12
    assert simulate(plan, seconds, {}, 8, tmp_path).total_seconds == 300


def test_dry_run_exports_scheduler_fields_and_saved_plan_runs(
    tmp_path: Path, repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The plan reads the machine: pin what a run may have set around this test.
    for suite in SUITE_WORKERS:
        monkeypatch.delenv(f"MB_TEST_WORKERS_{suite.upper()}", raising=False)
    monkeypatch.setenv(CONTAINER_CPUS_ENV, "32")
    result = CliRunner().invoke(
        app, ["check", "--all", "--e2e", "--dry-run", "--jobs", "8", "--json"]
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    entries = {each["name"]: each for each in document["planned"]}
    assert entries["pytest apps/cli: check"]["weight"] == 4
    assert entries["pytest apps/cli: check"]["after"] == ["test_images"]
    # A shard that runs one file at a time gets one worker.
    assert entries["vitest apps/web: stack_admin"]["weight"] == 1
    assert entries["vitest apps/web: stack_admin"]["most_workers"] == 1
    assert entries["dbt_rules"]["resources"] == ["dbt-packages"]
    assert entries["e2e main_duckdb"]["after"] == []
    # stack/e2e/e2e_selection.py GROUP_SECONDS, main's first part.
    assert entries["e2e main_duckdb"]["expected_seconds"] == 852
    # Its busy CPUs (STACK_BUSY_CPUS), under examples/ecommerce/compose.yml's
    # 9.5 CPUs of limits with the monitoring profile.
    assert entries["e2e main_duckdb"]["container_cpus"] == 3.0
    assert entries["dbt_rules"]["container_cpus"] == 0
    assert document["container_budget"] > 0
    saved = tmp_path / "plan.json"
    saved.write_text(result.output)
    command = [
        sys.executable,
        "apps/cli/scripts/simulate_full_run.py",
        "--plan",
        str(saved),
        "--seconds",
        "e2e main_duckdb=123",
        "--json",
    ]
    run = subprocess.run(
        command, cwd=repo_root, capture_output=True, text=True, check=False
    )
    assert run.returncode == 0, run.stderr
    report = json.loads(run.stdout)
    assert report["jobs"] == 8
    assert report["container_budget"] == document["container_budget"]
    e2e = next(each for each in report["checks"] if each["name"] == "e2e main_duckdb")
    assert e2e["end_seconds"] - e2e["start_seconds"] == 123
