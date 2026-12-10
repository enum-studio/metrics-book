"""A partial build on the lake (spec D3, D4, D12): the marts a build skips stay in
the lake and are served from the sealed inodes publish already holds, never from
what a step planted in the lake. A link, a FIFO or a foreign file a step planted
at the lake's catalog, its write-ahead log, a skipped mart's data file or the new
generation's name is refused or replaced, and nothing outside is followed. The
worker reads the step-written catalog only through the uid 1000 parser child. A
mart missing from the lake refuses with `partial_build_mart_unserved`. A state:
selector compares only against the served full build, when nothing was built
after it and its dbt_project.yml is unchanged."""

import json
import os
import stat
from pathlib import Path
from typing import Any

import duckdb
import pytest
from jobs_support import Runs, clear_serving, served_net_sales, served_run

from metrics_book.output.codes import PARTIAL_BUILD_MART_UNSERVED
from metrics_book_runner.artifacts import read_run_manifest, state_baseline
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.jobs import publish, rollback, transform
from metrics_book_runner.records import STOPPED_MID_RUN
from metrics_book_runner.warehouses import Warehouse, WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

pytestmark = [
    pytest.mark.usefixtures("built_runs"),
    pytest.mark.parametrize("job_project", ["duckdb"], indirect=True),
]

SKIP_ORDERS = {"exclude": "fct_orders"}


def lake_of(warehouse: Warehouse) -> DuckdbWarehouse:
    assert isinstance(warehouse, DuckdbWarehouse)
    return warehouse


def lake_files(warehouse: DuckdbWarehouse, run: str) -> list[Path]:
    """The lake data files of fct_orders the run's generation sealed, where a step
    can write: dbt-duckdb's table path, such as marts/fct_orders__dbt_tmp/."""
    record = json.loads((warehouse.marts / run / ".publication.json").read_text())
    return [
        warehouse.lake.data / item["path"] for item in record["files"]["fct_orders"]
    ]


def generation_files(warehouse: DuckdbWarehouse, run: str) -> list[Path]:
    return sorted((warehouse.marts / run / "fct_orders").glob("*.parquet"))


def partial_build(runs: Runs) -> JobContext:
    """A chain that builds everything but fct_orders, as a selected run does."""
    context = runs.start("chain")
    context.args = dict(SKIP_ORDERS)
    transform.run(context)
    return context


def publish_passed(context: JobContext) -> None:
    publish.run(context)
    context.connection.execute(
        "update run set status = 'passed', finished_at = now() where id = %s",
        (context.run_id,),
    )


def test_a_skipped_mart_stays_in_the_lake_and_is_served_from_its_sealed_inode(
    runs: Runs, warehouse: Warehouse
) -> None:
    lake = lake_of(warehouse)
    served = served_run(lake)
    before = served_net_sales(lake)
    (sealed,) = generation_files(lake, served)

    context = partial_build(runs)
    publish_passed(context)

    assert served_run(lake) == context.run_id
    assert served_net_sales(lake) == before
    (linked,) = generation_files(lake, context.run_id)
    # The skipped mart's file is the sealed inode, not a new copy of the lake's.
    assert linked.stat().st_ino == sealed.stat().st_ino
    assert stat.S_IMODE(linked.stat().st_mode) == 0o640


@pytest.mark.parametrize("plant", ["foreign", "symlink", "fifo"])
def test_a_partial_build_never_serves_what_a_step_planted_in_the_lake(
    runs: Runs, warehouse: Warehouse, plant: str, tmp_path: Path
) -> None:
    lake = lake_of(warehouse)
    served = served_run(lake)
    before = served_net_sales(lake)
    (sealed,) = generation_files(lake, served)
    sealed_bytes = sealed.read_bytes()
    (planted,) = lake_files(lake, served)
    size = planted.stat().st_size
    outside = tmp_path / "outside.parquet"
    outside.write_bytes(b"\0" * size)
    planted.unlink()
    if plant == "foreign":
        # Same size, other bytes: the step rewrote the lake file after its tests.
        planted.write_bytes(b"\0" * size)
    elif plant == "symlink":
        planted.symlink_to(outside)
    else:
        os.mkfifo(planted)

    if plant != "foreign":
        # A link or a FIFO in the lake is refused before anything is written
        # through it, as the run directory's was (D12); nothing is served.
        context = runs.start("chain")
        context.args = dict(SKIP_ORDERS)
        with pytest.raises(StepFailed):
            transform.run(context)
        assert outside.read_bytes() == b"\0" * size
        info = os.lstat(planted)
        assert stat.S_ISLNK(info.st_mode) == (plant == "symlink")
        assert stat.S_ISFIFO(info.st_mode) == (plant == "fifo")
        assert served_run(lake) == served
        assert served_net_sales(lake) == before
        return

    context = partial_build(runs)
    publish_passed(context)

    assert served_run(lake) == context.run_id
    assert served_net_sales(lake) == before
    (linked,) = generation_files(lake, context.run_id)
    assert linked.stat().st_ino == sealed.stat().st_ino
    assert linked.read_bytes() == sealed_bytes
    assert outside.read_bytes() == b"\0" * size


@pytest.mark.parametrize("name", ["catalog", "wal"])
@pytest.mark.parametrize("plant", ["symlink", "fifo", "hardlink"])
def test_a_partial_build_refuses_a_link_or_fifo_at_the_lake_catalog(
    runs: Runs, warehouse: Warehouse, name: str, plant: str, tmp_path: Path
) -> None:
    lake = lake_of(warehouse)
    served = served_run(lake)
    catalog = lake.lake.catalog
    target = catalog if name == "catalog" else catalog.with_name(catalog.name + ".wal")
    outside = tmp_path / "outside"
    outside.write_bytes(b"outside")
    if target.exists():
        target.unlink()
    if plant == "symlink":
        target.symlink_to(outside)
    elif plant == "fifo":
        os.mkfifo(target)
    else:
        os.link(outside, target)

    context = runs.start("chain")
    context.args = dict(SKIP_ORDERS)
    with pytest.raises(StepFailed):
        transform.run(context)

    # Refused before anything was written through the planted name.
    assert outside.read_bytes() == b"outside"
    info = os.lstat(target)
    if plant == "symlink":
        assert stat.S_ISLNK(info.st_mode)
    elif plant == "fifo":
        assert stat.S_ISFIFO(info.st_mode)
    else:
        assert info.st_ino == outside.stat().st_ino
    assert served_run(lake) == served


def test_a_planted_write_ahead_log_is_removed_before_the_catalog_is_restored(
    runs: Runs, warehouse: Warehouse
) -> None:
    lake = lake_of(warehouse)
    before = served_net_sales(lake)
    catalog = lake.lake.catalog
    wal = catalog.with_name(catalog.name + ".wal")
    wal.write_bytes(b"planted write-ahead log")

    context = partial_build(runs)
    publish_passed(context)

    assert not wal.exists()
    assert served_net_sales(lake) == before


@pytest.mark.parametrize("plant", ["file", "folder", "symlink", "fifo"])
def test_publish_never_follows_a_name_planted_at_the_new_generation(
    runs: Runs, warehouse: Warehouse, plant: str, tmp_path: Path
) -> None:
    lake = lake_of(warehouse)
    served = served_run(lake)
    context = runs.start("chain")
    context.args = dict(SKIP_ORDERS)
    transform.run(context)
    planted = lake.marts / context.run_id
    outside = tmp_path / "outside"
    outside.mkdir()
    if plant == "file":
        planted.write_bytes(b"planted")
    elif plant == "folder":
        planted.mkdir()
        (planted / "fct_orders").mkdir()
    elif plant == "symlink":
        planted.symlink_to(outside)
    else:
        os.mkfifo(planted)

    # A planted link reads as no marts, anything else as a changed publication.
    with pytest.raises(WarehouseError, match=r"publish_no_marts|export_changed"):
        publish.run(context)

    assert served_run(lake) == served
    assert list(outside.iterdir()) == []
    if plant == "file":
        assert planted.read_bytes() == b"planted"


def test_the_worker_reads_the_catalog_of_a_partial_build_only_through_the_parser(
    runs: Runs, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    lake = lake_of(warehouse)
    served = served_run(lake)
    manifest = read_run_manifest(runs.start("chain"), served)

    def in_the_worker(*arguments: Any, **named: Any) -> None:
        raise AssertionError("the worker opened DuckDB on the step-written catalog")

    # The parser is its own process, so this patch reaches the worker only.
    monkeypatch.setattr(duckdb, "connect", in_the_worker)
    lake.refuse_unbuilt_marts(manifest)


def test_a_mart_missing_from_the_lake_refuses_with_partial_build_mart_unserved(
    runs: Runs, warehouse: Warehouse
) -> None:
    lake = lake_of(warehouse)
    # Nothing served: lake_prepare starts from an empty catalog, so a build that
    # skips fct_orders leaves no fct_orders in the lake.
    clear_serving(lake)
    context = runs.start("chain")
    context.args = dict(SKIP_ORDERS)
    with pytest.raises(WarehouseRefusal) as caught:
        transform.run(context)
    assert caught.value.code == PARTIAL_BUILD_MART_UNSERVED
    assert caught.value.value == ["fct_orders"]
    assert caught.value.suggestion


def baseline(context: JobContext) -> str | None:
    return state_baseline(context, transform.project_digest(context))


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

    # A partial build served what it skipped from the lake, so it is no
    # baseline, nor is what a rollback serves after it.
    partial = partial_build(runs)
    publish_passed(partial)
    assert served_run(warehouse) == partial.run_id
    assert baseline(context) is None
    rollback.run(runs.start("rollback"))
    assert served_run(warehouse) == later.run_id
    assert baseline(context) is None
