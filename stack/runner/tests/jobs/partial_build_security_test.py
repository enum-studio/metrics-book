"""A partial build's carry-over: the worker copies a served mart into a run's
step-writable directory and never follows what a step planted there, and the
step-written build file is opened only by the step-identity child. A state:
selector compares only against a build still in the served lineage."""

import os
from pathlib import Path

import pytest
from jobs_support import Runs, served_run

from metrics_book_runner.artifacts import (
    ArtifactError,
    read_run_manifest,
    state_baseline,
)
from metrics_book_runner.jobs import publish, rollback, transform
from metrics_book_runner.warehouses import Warehouse, WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

pytestmark = [
    pytest.mark.usefixtures("built_runs"),
    pytest.mark.parametrize("job_project", ["duckdb"], indirect=True),
]


def fresh_generation(runs: Runs, warehouse: Warehouse) -> tuple[str, Path]:
    """A new run's own, still empty, marts directory, as dbt starts it."""
    assert isinstance(warehouse, DuckdbWarehouse)
    context = runs.start("chain")
    warehouse.dbt_environment(context.run_id)
    return context.run_id, warehouse.marts / context.run_id


@pytest.mark.parametrize("plant", ["file", "symlink", "fifo"])
def test_carry_refuses_a_name_a_step_planted_in_the_run_directory(
    runs: Runs, warehouse: Warehouse, plant: str, tmp_path: Path
) -> None:
    served = served_run(warehouse)
    manifest = read_run_manifest(runs.start("chain"), served)
    run_id, generation = fresh_generation(runs, warehouse)
    planted = generation / "fct_orders.parquet"
    outside = tmp_path / "outside.parquet"
    if plant == "file":
        planted.write_bytes(b"planted")
    elif plant == "symlink":
        planted.symlink_to(outside)
    else:
        os.mkfifo(planted)

    with pytest.raises((ArtifactError, OSError)):
        warehouse.carry_marts(run_id, manifest, frozenset())
    assert not outside.exists()
    if plant == "file":
        assert planted.read_bytes() == b"planted"


def test_carry_refuses_a_served_mart_that_is_not_a_regular_file(
    runs: Runs, warehouse: Warehouse, tmp_path: Path
) -> None:
    assert isinstance(warehouse, DuckdbWarehouse)
    served = served_run(warehouse)
    manifest = read_run_manifest(runs.start("chain"), served)
    source = warehouse.marts / served / "fct_orders.parquet"
    moved = tmp_path / "fct_orders.parquet"
    source.rename(moved)
    source.symlink_to(moved)
    run_id, generation = fresh_generation(runs, warehouse)

    with pytest.raises((ArtifactError, OSError, WarehouseError)):
        warehouse.carry_marts(run_id, manifest, frozenset())
    assert not (generation / "fct_orders.parquet").exists()


def test_carry_opens_the_build_file_only_in_the_step_identity_child(
    runs: Runs, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    served = served_run(warehouse)
    manifest = read_run_manifest(runs.start("chain"), served)
    run_id, generation = fresh_generation(runs, warehouse)

    def in_the_worker(*arguments: object, **named: object) -> None:
        raise AssertionError("the worker opened the step-written build file")

    # The child is its own process, so this patch reaches the worker only.
    monkeypatch.setattr(DuckdbWarehouse, "_prune_session", in_the_worker)
    assert warehouse.carry_marts(run_id, manifest, frozenset()) == ("fct_orders",)
    assert (generation / "fct_orders.parquet").is_file()


def test_a_state_baseline_is_never_a_run_rolled_back_from(
    runs: Runs, warehouse: Warehouse
) -> None:
    first = served_run(warehouse)
    context = runs.start("chain")
    assert state_baseline(context) == first

    later = runs.start("chain")
    transform.run(later)
    publish.run(later)
    later.connection.execute(
        "update run set status = 'passed', finished_at = now() where id = %s",
        (later.run_id,),
    )
    assert state_baseline(context) == later.run_id

    rollback.run(runs.start("rollback"))
    assert served_run(warehouse) == first
    assert state_baseline(context) == first
