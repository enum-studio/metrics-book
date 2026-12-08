"""A partial build's carry-over: the worker copies a served mart into a run's
step-writable directory and never follows what a step planted there, and the
step-written build file is opened only by the step-identity child. A state:
selector compares only against the served full build, when nothing was built
after it and its dbt_project.yml is unchanged."""

import os
from pathlib import Path

import pytest
from jobs_support import Runs, served_run

from metrics_book_runner.artifacts import (
    ArtifactError,
    read_run_manifest,
    state_baseline,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import publish, rollback, transform
from metrics_book_runner.records import STOPPED_MID_RUN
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


def baseline(context: JobContext) -> str | None:
    return state_baseline(context, transform.project_digest(context))


def publish_passed(context: JobContext) -> None:
    publish.run(context)
    context.connection.execute(
        "update run set status = 'passed', finished_at = now() where id = %s",
        (context.run_id,),
    )


def test_a_state_baseline_is_only_the_served_full_build_nothing_built_after(
    runs: Runs, warehouse: Warehouse
) -> None:
    first = served_run(warehouse)
    context = runs.start("chain")
    assert baseline(context) == first

    # dbt's state comparison does not see a changed var.
    project_file = runs.project.root / "transform" / "dbt_project.yml"
    original = project_file.read_text()
    project_file.write_text(original + "\n# changed\n")
    assert baseline(context) is None
    project_file.write_text(original)
    assert baseline(context) == first

    # A runner that died mid-build recorded no build step, but dbt may have
    # rewritten the build file.
    stopped = runs.start("chain")
    stopped.connection.execute(
        "update run set status = 'failed', error = %s, finished_at = now() "
        "where id = %s",
        (STOPPED_MID_RUN, stopped.run_id),
    )
    assert baseline(context) is None

    # A build that was never published left other code in the build file.
    later = runs.start("chain")
    transform.run(later)
    assert baseline(context) is None
    publish_passed(later)
    assert baseline(context) == later.run_id

    # A partial build carried what it skipped, so it is no baseline, nor is
    # what a rollback serves after it.
    partial = runs.start("chain")
    partial.args = {"exclude": "fct_orders"}
    transform.run(partial)
    publish_passed(partial)
    assert served_run(warehouse) == partial.run_id
    assert baseline(context) is None
    rollback.run(runs.start("rollback"))
    assert served_run(warehouse) == later.run_id
    assert baseline(context) is None
