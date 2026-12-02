"""One prune transaction can outlive the short reader budget."""

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import PrunePlan, native
from metrics_book_runner.warehouses.duckdb import PRUNE_TIMEOUT_SECONDS, DuckdbWarehouse


def test_apply_prune_uses_the_long_transaction_budget(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = 100.0
    native_clock = SimpleNamespace(monotonic=lambda: clock)
    monkeypatch.setattr(native, "time", native_clock)
    sessions: list[native.NativeSession] = []
    budgets: list[float] = []
    session = native.session

    @contextmanager
    def observed_session(
        configuration: list[str], *, timeout: float = 30
    ) -> Iterator[native.NativeSession]:
        with session(configuration, timeout=timeout) as child:
            assert child.deadline - native_clock.monotonic() > 30
            sessions.append(child)
            budgets.append(timeout)
            yield child

    monkeypatch.setattr(native, "session", observed_session)

    class SlowPrune(DuckdbWarehouse):
        def prune_lock(self, connection: Any, plan: PrunePlan) -> None:
            nonlocal clock
            super().prune_lock(connection, plan)
            clock += 31

    warehouse = SlowPrune(build_path=tmp_path / "build", marts=tmp_path / "marts")
    warehouse.bind_run(context.connection, context.run_id)
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.retired as select 42 as id")
    plan = warehouse.plan_prune(
        DropEntry("20261107_drop", "reviewed", (), (("staging", "retired"),)),
        {"nodes": {}, "sources": {}, "macros": {}},
        frozenset(),
    )
    assert plan.statements and not plan.exclusions
    sessions.clear()
    budgets.clear()
    started = native_clock.monotonic()
    warehouse.apply_prune(plan)
    assert native_clock.monotonic() - started == 31
    assert PRUNE_TIMEOUT_SECONDS > 30
    assert len(sessions) == 1
    assert budgets == [PRUNE_TIMEOUT_SECONDS]
    with warehouse.prune_session(write=False) as connection:
        assert ("staging", "retired") not in warehouse.prune_catalog(
            connection
        ).relations
