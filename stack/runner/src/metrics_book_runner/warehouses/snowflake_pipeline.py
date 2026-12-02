"""Account and cancel exact Snowflake submissions of one monitored invocation."""

import json
import math
from collections.abc import Callable, Mapping
from datetime import datetime
from functools import wraps
from inspect import signature
from time import monotonic, sleep
from typing import TYPE_CHECKING, Any
from uuid import UUID

import snowflake.connector
from snowflake.connector import SnowflakeConnection

from metrics_book_runner.warehouses.pipeline_child import ENGINE, IDENTITY
from metrics_book_runner.warehouses.pipeline_receipts import (
    ReceiptClient,
    Submission,
    read_submissions,
)
from metrics_book_runner.warehouses.resource_policy import (
    PipelineObservation,
    monitor_provider_child,
)

if TYPE_CHECKING:
    from metrics_book_runner.warehouses import WarehouseChildMonitor
    from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse

REQUEST_SECONDS = 5
TERMINAL = {"success", "failed_with_error", "failed_with_incident", "aborted"}
ACTIVE = {"running", "queued", "blocked", "resuming_warehouse", "aborting"}
PREFIX = "/*mb-pipeline:"
SCAN = """
with recent as (
    select query_id, execution_status, total_elapsed_time, start_time,
           iff(left(query_text,14)='/*mb-pipeline:' and substr(query_text,47,2)='*/',
               substr(query_text,15,32), null) as submission_key
    from table(information_schema.query_history_by_user(
        user_name => %s, end_time_range_start => to_timestamp_ltz(%s),
        result_limit => 10000, include_client_generated_statement => true
    ))
)
select query_id, submission_key, execution_status, total_elapsed_time,
       greatest(0, datediff('millisecond', start_time, current_timestamp()))
from recent
where query_id in (select value::varchar from table(flatten(input => parse_json(%s))))
   or submission_key in (
       select value::varchar from table(flatten(input => parse_json(%s)))
   )
"""


def tag(identity: UUID) -> str:
    return f"mb_pipeline_{identity.hex}"


def install_child(raw_identity: str) -> None:
    marker = tag(UUID(raw_identity))
    receipt = ReceiptClient()
    connect = snowflake.connector.connect
    command = SnowflakeConnection.cmd_query
    contract = signature(command)

    @wraps(connect)
    def tagged(*args: Any, **kwargs: Any) -> SnowflakeConnection:
        kwargs["session_parameters"] = {
            **(kwargs.get("session_parameters") or {}),
            "QUERY_TAG": marker,
            "ABORT_DETACHED_QUERY": True,
        }
        return connect(*args, **kwargs)

    @wraps(command)
    def submit(*args: Any, **kwargs: Any) -> dict[str, Any]:
        call = contract.bind(*args, **kwargs)
        identity = call.arguments["request_id"]
        if not isinstance(identity, UUID):
            raise RuntimeError("warehouse_pipeline_snowflake_request_id")
        # cmd_query owns the connector's wire request id and all of its retries.
        # Write the intent before submission so a missing response stays pending.
        receipt.record(identity.hex)
        call.arguments["sql"] = f"{PREFIX}{identity.hex}*/ {call.arguments['sql']}"
        result = command(*call.args, **call.kwargs)
        query_id = result.get("data", {}).get("queryId")
        if query_id is not None:
            receipt.record(identity.hex, query_id=str(UUID(query_id)))
        return result

    snowflake.connector.connect = tagged  # type: ignore[assignment]
    SnowflakeConnection.cmd_query = submit  # type: ignore[method-assign]


class SnowflakePipeline:
    def __init__(
        self,
        connect: Callable[[], SnowflakeConnection],
        owner: str,
        identity: UUID,
        started_at: datetime,
        submissions: Callable[[], list[Submission]],
    ) -> None:
        self.connect = connect
        self.owner = owner
        self.identity = identity
        self.started_at = started_at
        self.submissions = submissions
        self.elapsed: dict[str, int] = {}
        self.terminal: set[str] = set()

    @property
    def environment(self) -> Mapping[str, str]:
        return {ENGINE: "snowflake", IDENTITY: str(self.identity)}

    def _scan(
        self, connection: SnowflakeConnection, items: list[Submission]
    ) -> list[tuple[Any, ...]]:
        exact = [item.query_id for item in items if item.query_id]
        unresolved = [item.key for item in items if not item.query_id]
        with connection.cursor() as cursor:
            cursor.execute(
                SCAN,
                (
                    self.owner,
                    self.started_at.isoformat(),
                    json.dumps(exact),
                    json.dumps(unresolved),
                ),
                timeout=REQUEST_SECONDS,
            )
            return list(cursor.fetchall())

    def preflight(self) -> None:
        with self.connect() as connection:
            with connection.cursor() as cursor:
                cursor.execute("select current_user()", timeout=REQUEST_SECONDS)
                user = cursor.fetchone()
            if not user or str(user[0]).casefold() != self.owner.casefold():
                raise RuntimeError("warehouse_pipeline_snowflake_owner_mismatch")
            self._scan(connection, [])

    def _pending(self) -> list[Submission]:
        return [item for item in self.submissions() if item.key not in self.terminal]

    def _sample(
        self, connection: SnowflakeConnection, candidates: list[Submission]
    ) -> tuple[PipelineObservation, list[str]]:
        pending = []
        sources = self._scan(connection, candidates) if candidates else []
        by_query = {str(UUID(row[0])): row for row in sources}
        by_marker: dict[str, list[tuple[Any, ...]]] = {}
        for row in sources:
            if row[1] is not None:
                by_marker.setdefault(row[1], []).append(row)
        complete = True
        for item in candidates:
            if item.query_id:
                matched = by_query.get(item.query_id)
            else:
                matching = by_marker.get(item.key, [])
                if len(matching) > 1:
                    raise RuntimeError("warehouse_pipeline_snowflake_ambiguous_receipt")
                matched = matching[0] if matching else None
            if matched is None:
                complete = False
                continue
            query_id, marker, execution_status, elapsed, age = matched
            if marker != item.key:
                raise RuntimeError("warehouse_pipeline_snowflake_unverified_receipt")
            state = execution_status.casefold()
            if state in ACTIVE:
                pending.append(str(UUID(query_id)))
                complete = False
                duration = age
            elif state in TERMINAL:
                duration = elapsed
            else:
                raise RuntimeError("warehouse_pipeline_snowflake_unknown_query_state")
            if type(duration) is not int or duration < 0:
                raise RuntimeError("warehouse_pipeline_snowflake_missing_time")
            self.elapsed[item.key] = max(self.elapsed.get(item.key, 0), duration)
            if state in TERMINAL:
                self.terminal.add(item.key)
        seconds = (sum(self.elapsed.values()) + 999) // 1000
        return PipelineObservation(seconds, complete), pending

    def observe(self, *, final: bool) -> PipelineObservation:
        candidates = self._pending()
        if not candidates:
            return PipelineObservation((sum(self.elapsed.values()) + 999) // 1000, True)
        with self.connect() as connection:
            deadline = monotonic() + REQUEST_SECONDS if final else 0
            while True:
                observation, _ = self._sample(connection, candidates)
                if observation.settled or monotonic() >= deadline:
                    return observation
                sleep(0.25)
                candidates = self._pending()

    def cancel(self) -> None:
        candidates = self._pending()
        if not candidates:
            return
        with self.connect() as connection, connection.cursor() as cursor:
            _, pending = self._sample(connection, candidates)
            deadline = monotonic() + REQUEST_SECONDS
            for query in pending:
                seconds = deadline - monotonic()
                if seconds <= 0:
                    raise RuntimeError("warehouse_pipeline_snowflake_cancel_timeout")
                cursor.execute(
                    "select system$cancel_query(%s)",
                    (query,),
                    timeout=math.ceil(seconds),
                )


def monitor_snowflake_child(
    warehouse: "SnowflakeWarehouse", kind: str
) -> "WarehouseChildMonitor | None":
    from metrics_book_runner.warehouses.snowflake import (
        OWNER_VARIABLE,
        PLATFORM_DETECTION,
        private_key,
        refuse_shared_keys,
    )

    def connect() -> SnowflakeConnection:
        import os

        os.environ[PLATFORM_DETECTION] = "true"
        refuse_shared_keys()
        return snowflake.connector.connect(
            account=warehouse.account,
            user=warehouse.owner_user,
            role=warehouse.owner_role,
            database=warehouse.database,
            private_key=private_key(OWNER_VARIABLE),
            login_timeout=REQUEST_SECONDS,
            network_timeout=REQUEST_SECONDS,
            session_parameters={
                "STATEMENT_TIMEOUT_IN_SECONDS": REQUEST_SECONDS,
                "QUERY_TAG": "metrics_book_observer",
            },
        )

    app = warehouse._run_connection

    def telemetry(identity: UUID, started: datetime) -> SnowflakePipeline:
        assert app is not None
        return SnowflakePipeline(
            connect,
            warehouse.owner_user,
            identity,
            started,
            lambda: read_submissions(app, warehouse.type, identity),
        )

    return monitor_provider_child(
        app, warehouse.type, warehouse._run_id, telemetry, poll_seconds=3.0
    )
