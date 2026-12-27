"""Read the workspace policy and reserve spend before submitting warehouse work."""

import json
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Protocol
from uuid import UUID, uuid4

from psycopg.pq import TransactionStatus

from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import WarehouseChildMonitor, WarehouseRefusal
from metrics_book_runner.warehouses.pipeline_receipts import Submission

_RESOURCE_METADATA_FILE = "resource_metadata.json"
_RESOURCE_METADATA: object = json.loads(
    Path(__file__).with_name(_RESOURCE_METADATA_FILE).read_text(encoding="utf-8")
)


def _resource_number(*fields: str) -> int:
    value = _RESOURCE_METADATA
    for field in fields:
        if not isinstance(value, dict) or field not in value:
            raise ValueError(
                f"Missing {_RESOURCE_METADATA_FILE} field {'.'.join(fields)}"
            )
        value = value[field]
    if type(value) is not int:
        raise ValueError(
            f"Expected an integer in {_RESOURCE_METADATA_FILE}: {'.'.join(fields)}"
        )
    return value


MAX_RESOURCE_UNITS = _resource_number("maximum_units")
_MEMORY_MIN = _resource_number("limits", "profile_memory_mib", "min")
_MEMORY_MAX = _resource_number("limits", "profile_memory_mib", "max")
_THREADS_MIN = _resource_number("limits", "profile_threads", "min")
_THREADS_MAX = _resource_number("limits", "profile_threads", "max")
_TIMEOUT_MIN = _resource_number("limits", "profile_timeout_seconds", "min")
_TIMEOUT_MAX = _resource_number("warehouses", "duckdb", "profile_timeout_max_seconds")


@dataclass(frozen=True)
class ProfileResources:
    memory_mib: int = _resource_number("defaults", "profile_memory_mib")
    timeout_seconds: int = _resource_number(
        "warehouses", "duckdb", "profile_timeout_default_seconds"
    )
    threads: int = _resource_number("defaults", "profile_threads")

    def __post_init__(self) -> None:
        if (
            type(self.memory_mib) is not int
            or type(self.timeout_seconds) is not int
            or type(self.threads) is not int
            or not _MEMORY_MIN <= self.memory_mib <= _MEMORY_MAX
            or not _TIMEOUT_MIN <= self.timeout_seconds <= _TIMEOUT_MAX
            or not _THREADS_MIN <= self.threads <= _THREADS_MAX
        ):
            raise ValueError("model_profile_resources")

    @classmethod
    def read(cls, connection: Connection | None) -> "ProfileResources":
        if connection is None:
            return cls()
        row = connection.execute(
            "select profile_memory_mib, profile_timeout_seconds, profile_threads "
            "from public.warehouse_resource_policy "
            "where warehouse='duckdb' and configured"
        ).fetchone()
        return cls(*row) if row is not None else cls()


def overall_limit(connection: Connection | None, warehouse: str) -> int | None:
    if connection is None:
        return None
    row = connection.execute(
        "select overall_daily_limit from public.warehouse_resource_policy "
        "where warehouse=%s and configured",
        (warehouse,),
    ).fetchone()
    return int(row[0]) if row is not None else None


def profile_bytes(connection: Connection, warehouse: str) -> int:
    """What one preview or profile may bill: nothing until an administrator saves it."""
    row = connection.execute(
        "select profile_max_bytes from public.warehouse_resource_policy "
        "where warehouse=%s and configured and profile_daily_limit>0",
        (warehouse,),
    ).fetchone()
    return int(row[0]) if row is not None else 0


def reserve(
    connection: Connection, warehouse: str, units: int, *, profile: bool = False
) -> None:
    # A warehouse job can land after a connection failure. The reservation
    # must already be durable, including when the caller would roll back.
    if (
        not connection.autocommit
        or connection.info.transaction_status != TransactionStatus.IDLE
    ):
        if not profile and overall_limit(connection, warehouse) is None:
            return
        raise WarehouseRefusal(
            "warehouse_budget_transaction",
            field="warehouse_resources.overall_daily_limit",
            value=warehouse,
            rule="Warehouse work needs a committed resource reservation.",
            suggestion="Retry the operation outside the app database transaction.",
        )
    if connection.execute(
        "select public.warehouse_resource_reserve(%s,true,%s,%s)"
        if profile
        else "select public.warehouse_resource_reserve(%s,false,%s,%s)",
        (warehouse, units, uuid4()),
    ).fetchone() != (True,):
        raise WarehouseRefusal(
            "warehouse_budget_exhausted",
            field="warehouse_resources.overall_daily_limit",
            value=units,
            rule="The operation exceeds the remaining daily warehouse allowance.",
            suggestion="Wait for the UTC reset or review the hard limit in Settings.",
        )


@dataclass(frozen=True)
class PipelineObservation:
    units: int
    settled: bool


class PipelineTelemetry(Protocol):
    @property
    def environment(self) -> Mapping[str, str]: ...

    def preflight(self) -> None: ...
    def observe(self, *, final: bool) -> PipelineObservation: ...
    def cancel(self) -> None: ...


def _pipeline_refusal(code: str, warehouse: str, rule: str) -> WarehouseRefusal:
    return WarehouseRefusal(
        code,
        field="warehouse_resources.overall_daily_limit",
        value=warehouse,
        rule=rule,
        suggestion="Check warehouse monitoring and the allowance in Settings.",
    )


def _pipeline_pending(
    connection: Connection, warehouse: str
) -> tuple[UUID, datetime, int] | None:
    row = connection.execute(
        "select invocation_id,started_at,observed_units "
        "from public.warehouse_resource_pipeline_pending(%s)",
        (warehouse,),
    ).fetchone()
    if row is None:
        return None
    invocation, started, observed = row
    assert isinstance(invocation, UUID) and isinstance(started, datetime)
    assert type(observed) is int
    return invocation, started, observed


class _PipelineMonitor:
    def __init__(
        self,
        connection: Connection,
        warehouse: str,
        invocation: UUID,
        meter: PipelineTelemetry,
        observed: int,
        poll_seconds: float,
    ) -> None:
        self.connection = connection
        self.warehouse = warehouse
        self.invocation = invocation
        self.meter = meter
        self.observed = observed
        self.poll_seconds = poll_seconds
        self.next_poll = time.monotonic()
        self.settled = False

    @property
    def environment(self) -> Mapping[str, str]:
        return self.meter.environment

    def record_submission(self, item: Submission) -> bool:
        return self.connection.execute(
            "select public.warehouse_resource_pipeline_submission(%s,%s,%s,%s,%s,%s)",
            (
                self.warehouse,
                self.invocation,
                item.key,
                item.project,
                item.location,
                item.query_id,
            ),
        ).fetchone() == (True,)

    def _observe(self, *, final: bool) -> bool:
        try:
            observation = self.meter.observe(final=final)
        except Exception as error:
            # The provider's own text may name an account, so only its kind is shown.
            print(
                f"mbr: warehouse monitoring failed ({type(error).__name__})",
                file=sys.stderr,
            )
            raise self._unavailable() from None
        if (
            type(observation.units) is not int
            or not 0 <= observation.units <= MAX_RESOURCE_UNITS
            or type(observation.settled) is not bool
        ):
            raise self._unavailable()
        complete = final and observation.settled
        if observation.units < self.observed and not complete:
            raise self._unavailable()
        # A running Snowflake duration is measured from start to observation.
        # A stale status can make it exceed final elapsed time. Once all exact
        # receipts are terminal, keep the conservative amount already charged.
        units = max(self.observed, observation.units)
        row = self.connection.execute(
            "select public.warehouse_resource_pipeline_observe(%s,%s,%s,%s)",
            (self.warehouse, self.invocation, units, complete),
        ).fetchone()
        self.observed = units
        if final:
            if not complete or _pipeline_pending(self.connection, self.warehouse):
                raise self._unavailable()
            self.settled = True
        return row == (True,)

    def _unavailable(self) -> WarehouseRefusal:
        return _pipeline_refusal(
            "warehouse_pipeline_monitor_unavailable",
            self.warehouse,
            "Provider monitoring could not confirm usage or settlement.",
        )

    def _budget_reached(self) -> WarehouseRefusal:
        return _pipeline_refusal(
            "warehouse_budget_exhausted",
            self.warehouse,
            "The daily warehouse allowance is exhausted or has reset.",
        )

    def poll(self) -> None:
        if time.monotonic() >= self.next_poll:
            if not self._observe(final=False):
                raise self._budget_reached()
            self.next_poll = time.monotonic() + self.poll_seconds

    def finish(self) -> None:
        if not self._observe(final=True):
            raise self._budget_reached()

    def cancel(self) -> None:
        if self.settled:
            return
        try:
            self.meter.cancel()
        except Exception:
            # Some providers refuse cancellation once a job has already ended.
            # Authoritative final observation can still settle that invocation.
            try:
                self._observe(final=True)
            except Exception:
                raise self._unavailable() from None
            return
        self._observe(final=True)


def monitor_provider_child(
    connection: Connection | None,
    warehouse: str,
    run_id: str,
    telemetry: Callable[[UUID, datetime], PipelineTelemetry],
    *,
    poll_seconds: float = 1.0,
) -> WarehouseChildMonitor | None:
    if connection is None:
        return None
    pending = _pipeline_pending(connection, warehouse)
    limit = overall_limit(connection, warehouse)
    if pending is None and limit is None:
        return None
    if (
        not connection.autocommit
        or connection.info.transaction_status != TransactionStatus.IDLE
        or not holds_run_locks(connection, run_id, build_only=True)
    ):
        raise _pipeline_refusal(
            "warehouse_pipeline_lock_required",
            warehouse,
            "Monitoring and recovery require the exclusive build and run locks.",
        )

    def probe(identity: UUID, started_at: datetime) -> PipelineTelemetry:
        try:
            meter = telemetry(identity, started_at)
            meter.preflight()
        except Exception:
            raise _pipeline_refusal(
                "warehouse_pipeline_monitor_unavailable",
                warehouse,
                "Provider monitoring and cancellation must be available.",
            ) from None
        return meter

    if pending is not None:
        identity, started_at, previous_units = pending
        previous = _PipelineMonitor(
            connection,
            warehouse,
            identity,
            probe(identity, started_at),
            previous_units,
            poll_seconds,
        )
        previous.cancel()
        limit = overall_limit(connection, warehouse)

    if limit is None:
        return None
    identity = uuid4()
    row = connection.execute("select clock_timestamp()").fetchone()
    assert row is not None and isinstance(row[0], datetime)
    if limit == 0:
        raise _pipeline_refusal(
            "warehouse_budget_exhausted", warehouse, "The daily allowance is zero."
        )
    meter = probe(identity, row[0])
    if connection.execute(
        "select public.warehouse_resource_pipeline_start(%s,%s)",
        (warehouse, identity),
    ).fetchone() != (True,):
        raise _pipeline_refusal(
            "warehouse_budget_exhausted",
            warehouse,
            "The warehouse allowance cannot admit another pipeline.",
        )
    accepted = _pipeline_pending(connection, warehouse)
    if accepted is None:
        return None
    if accepted[0] != identity:
        raise _pipeline_refusal(
            "warehouse_pipeline_monitor_unavailable",
            warehouse,
            "The active invocation could not be matched to the monitored child.",
        )
    return _PipelineMonitor(connection, warehouse, identity, meter, 0, poll_seconds)
