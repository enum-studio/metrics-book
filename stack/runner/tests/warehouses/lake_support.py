"""A real DuckLake for the warehouse tests: the steps that build it, run as the
current user the way the jobs lane runs them as uid 1000, and marts written the
way dbt-duckdb writes them. Nothing here fakes the lake or its catalog.

A test builds a lake with `built_lake(warehouse, {...})`, which runs
`lake_prepare`, writes each mart as a table of the `marts` schema and runs
`lake_maintain`, then publishes it with `warehouse.publish(...)`.
"""

import subprocess
import time
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

import duckdb
from testkit import ducklake

from metrics_book_runner.context import StepFailed
from metrics_book_runner.warehouses import lake, raw_copies
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

ORDERS = "select 'o1' as order_id, cast({net_sales} as decimal(18, 4)) as net_sales"
STEP_SECONDS = 120


class Step:
    """A job context's `run_watched_step`, for a step that runs here as a child of
    this process. The channel's descriptor stays open in the child."""

    def __init__(
        self, last_copy: datetime | None = None, last_try: datetime | None = None
    ) -> None:
        self.steps: list[str] = []
        self.last_copy = last_copy
        self.last_try = last_try or last_copy
        self.asked_outdated = False

    @property
    def connection(self) -> "Step":
        """The app database, for the two questions a build asks it: when the raw
        lake was last copied and tried, and whether a cloud warehouse built the
        served run after copy_raw. tests/jobs/test_raw_lake_copy_due.py and
        tests/warehouses/test_raw_copy.py ask them in full."""
        return self

    def execute(self, sql: str, parameters: Sequence[object]) -> "Step":
        self.asked_outdated = sql == raw_copies.OUTDATED
        assert self.asked_outdated or parameters == ("lake_raw_copy",)
        return self

    def fetchone(self) -> tuple[datetime | None, datetime | None] | None:
        return None if self.asked_outdated else (self.last_copy, self.last_try)

    def run_watched_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        *,
        timeout_seconds: float | None = None,
        watch: Callable[[], None] | None = None,
        secrets: Sequence[str] = (),
        pass_fds: Sequence[int] = (),
    ) -> None:
        self.steps.append(name)
        process = subprocess.Popen(
            list(argv),
            env=dict(env or {}) | {"PATH": "/usr/bin:/bin"},
            pass_fds=tuple(pass_fds),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + (timeout_seconds or STEP_SECONDS)
        try:
            while process.poll() is None:
                if watch is not None:
                    watch()
                if time.monotonic() > deadline:
                    raise TimeoutError(name)
                time.sleep(0.02)
        finally:
            if process.poll() is None:
                process.kill()
        assert process.stdout is not None
        output = process.stdout.read().decode()
        process.stdout.close()
        if process.returncode:
            raise StepFailedError(f"{name} exited {process.returncode}: {output}")

    run_step = run_watched_step


class StepFailedError(StepFailed):
    def __init__(self, message: str) -> None:
        Exception.__init__(self, message)


def attach(warehouse: DuckdbWarehouse, *, read_only: bool = False) -> Any:
    """The lake, attached the way a dbt build attaches it."""
    connection = duckdb.connect(
        config={
            "extension_directory": str(ducklake.extension_directory()),
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
        }
    )
    connection.load_extension("ducklake")
    options = f"data_path '{warehouse.lake.data_path}'" + (
        ", read_only" if read_only else ""
    )
    connection.execute(
        f"attach 'ducklake:{warehouse.lake.catalog}' as {lake.ALIAS} ({options})"
    )
    return connection


def prepare(warehouse: DuckdbWarehouse, context: Step | None = None) -> Step:
    context = context or Step()
    warehouse.prepare_lake(context)  # type: ignore[arg-type]
    return context


def maintain(warehouse: DuckdbWarehouse) -> Step:
    context = Step()
    warehouse.maintain_lake(context)  # type: ignore[arg-type]
    return context


def built_lake(
    warehouse: DuckdbWarehouse,
    marts: Mapping[str, str],
    *,
    prepared: bool = True,
    maintained: bool = True,
) -> None:
    """One build: the lake restored from what is served, each mart replaced by its
    query, then compacted."""
    if prepared:
        prepare(warehouse)
    with attach(warehouse) as connection:
        for name, query in marts.items():
            connection.execute(
                f"create or replace table {lake.ALIAS}.marts.{name} as {query}"
            )
    if maintained:
        maintain(warehouse)


def orders(net_sales: int) -> dict[str, str]:
    return {"fct_orders": ORDERS.format(net_sales=net_sales)}


def served_rows(warehouse: DuckdbWarehouse, sql: str) -> list[tuple[Any, ...]]:
    """Rows through the serving file, as anfra reads them."""
    from warehouses_support import served_path

    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        return connection.execute(sql).fetchall()


def lake_rows(warehouse: DuckdbWarehouse, sql: str) -> list[tuple[Any, ...]]:
    with attach(warehouse, read_only=True) as connection:
        return connection.execute(sql).fetchall()


def generation_files(warehouse: DuckdbWarehouse, run: str, mart: str) -> list[Path]:
    return sorted((warehouse.marts / run / mart).glob("*.parquet"))
