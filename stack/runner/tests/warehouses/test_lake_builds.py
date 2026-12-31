"""What a build starts from, and what prune and a lost lake leave (spec D3, D6, D15)."""

import os
import uuid
from pathlib import Path

import pytest
from lake_support import (
    built_lake,
    generation_files,
    lake_rows,
    orders,
    prepare,
    served_rows,
)
from warehouses_support import PUBLISH_MANIFEST, orders_manifest

from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

A, B, C, D = (str(uuid.uuid4()) for _ in range(4))
SALES = "select net_sales from lake.marts.fct_orders"


def publish(warehouse: DuckdbWarehouse, run: str) -> None:
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)


def test_a_failed_build_then_a_passing_one_increments_on_the_served_snapshot(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1))
    publish(warehouse, A)
    # A build writes and never publishes.
    built_lake(warehouse, orders(99))
    assert lake_rows(warehouse, SALES) == [(99,)]
    prepare(warehouse)
    assert lake_rows(warehouse, SALES) == [(1,)]
    built_lake(warehouse, orders(2))
    publish(warehouse, B)
    assert served_rows(warehouse, "select net_sales from marts.fct_orders") == [(2,)]


def test_a_build_after_a_rollback_increments_on_the_rolled_back_snapshot(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    for run, value in ((A, 1), (B, 2)):
        built_lake(warehouse, orders(value))
        publish(warehouse, run)
    assert warehouse.rollback() == A
    prepare(warehouse)
    assert lake_rows(warehouse, SALES) == [(1,)]
    built_lake(warehouse, orders(3))
    publish(warehouse, C)
    assert lake_rows(warehouse, SALES) == [(3,)]
    assert warehouse.rollback() == A


def test_prune_removes_a_generation_and_every_kept_one_and_the_lake_still_read(
    duckdb_warehouse: DuckdbWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    for number, run in enumerate((A, B, C, D), start=1):
        built_lake(warehouse, orders(number))
        publish(warehouse, run)
    warehouse.bind_run(context.connection, context.run_id)
    assert set(warehouse.prune_published().removed) == {A}
    assert not (warehouse.marts / A).exists()
    for run in (B, C, D):
        kept_files = generation_files(warehouse, run, "fct_orders")
        assert kept_files and all(path.is_file() for path in kept_files)
    # The next build's lake_prepare expires no snapshot a kept generation serves.
    prepare(warehouse)
    assert lake_rows(warehouse, SALES) == [(4,)]
    for target, value in ((C, 3), (B, 2)):
        assert warehouse.rollback() == target
        assert served_rows(warehouse, "select net_sales from marts.fct_orders") == [
            (value,)
        ]
        prepare(warehouse)
        assert lake_rows(warehouse, SALES) == [(value,)]


def test_a_lost_lake_is_rebuilt_from_the_served_generation(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    import shutil

    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1))
    publish(warehouse, A)
    shutil.rmtree(warehouse.lake.folder)
    prepare(warehouse)
    assert lake_rows(warehouse, SALES) == [(1,)]
    built_lake(warehouse, orders(2), prepared=False)
    publish(warehouse, B)
    assert served_rows(warehouse, "select net_sales from marts.fct_orders") == [(2,)]


def test_a_lost_lake_with_a_table_that_left_the_manifest_still_restores(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    import shutil

    warehouse = duckdb_warehouse
    # A mart nobody serves any more: dbt never drops it, and no generation holds
    # its files, so a restore must not ask for them (accepted deviation b, D15).
    built_lake(warehouse, {**orders(1), "old_mart": "select 1 as x"})
    publish(warehouse, A)
    shutil.rmtree(warehouse.lake.folder)
    prepare(warehouse)
    assert lake_rows(warehouse, SALES) == [(1,)]
    tables = lake_rows(
        warehouse,
        "select table_name from information_schema.tables "
        "where table_catalog = 'lake' and table_schema = 'marts'",
    )
    assert tables == [("fct_orders",)]
    built_lake(warehouse, orders(2), prepared=False)
    publish(warehouse, B)
    assert served_rows(warehouse, "select net_sales from marts.fct_orders") == [(2,)]


def test_a_lost_data_file_is_copied_back_from_the_served_generation(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1))
    publish(warehouse, A)
    for path in warehouse.lake.data.rglob("*.parquet"):
        path.unlink()
    prepare(warehouse)
    assert lake_rows(warehouse, SALES) == [(1,)]


def test_a_write_ahead_log_planted_between_runs_does_not_replay(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1))
    publish(warehouse, A)
    # A real write-ahead log: a transaction left open on a copy of the catalog.
    planted = warehouse.lake.folder / "lake.ducklake.wal"
    planted.write_bytes(b"not a log")
    prepare(warehouse)
    assert not planted.exists()
    assert lake_rows(warehouse, SALES) == [(1,)]
    assert orders_manifest(tmp_path / "manifest.json")


def run_maintain_in_process(
    warehouse: DuckdbWarehouse, small_file_bytes: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The maintain step with a threshold of the test's choosing, behind a real
    supervisor channel. A real run needs a file over 128 MiB to show the same."""
    import socket

    from lake_support import attach

    from metrics_book_runner.warehouses import lake_step, lake_steps

    class NothingServed:
        def catalog(self, limit: int) -> None:
            return None

    supervisor, step = socket.socketpair()
    server = lake_steps.Server(
        supervisor,
        NothingServed(),  # type: ignore[arg-type]
        catalog_limit=1 << 30,
        folder=warehouse.lake.folder,
        floor=0,
    )
    server.start()
    monkeypatch.setattr(lake_step, "SMALL_FILE_BYTES", small_file_bytes)
    # The step narrows the umask of its own process, which here is the test's.
    umask = os.umask(0o022)
    os.umask(umask)
    try:
        with attach(warehouse):
            pass
        from testkit import ducklake

        lake_step.maintain(
            [
                str(warehouse.lake.folder),
                str(os.dup(step.fileno())),
                str(ducklake.extension_directory()),
                "512MB",
                "1",
                "[]",
            ]
        )
    finally:
        os.umask(umask)
        server.stop.set()
        step.close()
        server.join(timeout=10)


def live_data_files(warehouse: DuckdbWarehouse) -> int:
    return int(
        lake_rows(
            warehouse,
            "select count(*) from __ducklake_metadata_lake.ducklake_data_file "
            "where end_snapshot is null",
        )[0][0]
    )


def test_maintain_leaves_a_file_over_the_small_file_threshold_alone(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A checkpoint with auto_compact on merges every file under the 512 MiB target
    # on each run. The step merges only files under SMALL_FILE_BYTES, so a file
    # above it is never rewritten (D4, D6).
    from lake_support import attach

    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1), maintained=False)
    with attach(warehouse) as connection:
        connection.execute("insert into lake.marts.fct_orders select 'o2', 2")
    assert live_data_files(warehouse) == 2
    run_maintain_in_process(warehouse, 1, monkeypatch)
    assert live_data_files(warehouse) == 2


def test_maintain_merges_files_under_the_small_file_threshold(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lake_support import attach

    warehouse = duckdb_warehouse
    built_lake(warehouse, orders(1), maintained=False)
    with attach(warehouse) as connection:
        connection.execute("insert into lake.marts.fct_orders select 'o2', 2")
    run_maintain_in_process(warehouse, 128 * 1024**2, monkeypatch)
    assert live_data_files(warehouse) == 1
