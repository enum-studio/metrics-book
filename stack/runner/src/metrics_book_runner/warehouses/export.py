"""Bounded input from an authorized sealed publication, without delivery state."""

import hashlib
import json
import os
import time
from collections.abc import Callable, Collection, Iterator, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime
from datetime import time as clock_time
from decimal import Decimal
from typing import TYPE_CHECKING, Any

import psycopg

from metrics_book.output.codes import SYNC_DELIVERY_REFUSALS, SYNC_WAREHOUSE_UNSUPPORTED
from metrics_book_runner.warehouses import (
    WarehouseError,
    manifest_marts,
    require_export_models,
)
from metrics_book_runner.warehouses.publish_copy import ShortReadError, hash_file

if TYPE_CHECKING:
    from metrics_book_runner.records import Connection

Scalar = str | int | bool | Decimal | date | datetime | clock_time | None
SYNC_UNSUPPORTED = SYNC_DELIVERY_REFUSALS[SYNC_WAREHOUSE_UNSUPPORTED]
NEW_PUBLICATION = "Build and publish a new run, then run the sync again."
CAPTURED_MARTS_RULE = (
    "A sync reads only marts captured when the run was "
    "published with that sync configured."
)


@dataclass(frozen=True)
class PublishedInput:
    run_id: str
    git_sha: str
    model_id: str
    columns: tuple[str, ...]
    primary_key: tuple[str, ...]
    # Exact saved build bundle, authenticated by the API grant's digest.
    evidence: bytes = field(repr=False)


@dataclass(frozen=True)
class PublishedBatch:
    columns: tuple[str, ...]
    rows: tuple[tuple[Scalar, ...], ...]


def busy_origin(error: psycopg.Error) -> str:
    context = error.diag.context or ""
    if error.sqlstate == "55P03" and error.diag.message_primary == "Sync busy":
        if "PL/pgSQL function public.sync_lock() line " in context:
            return "coordination_lock"
        if "PL/pgSQL function public.sync_consume(uuid) line " in context:
            return "active_quota"
    return "other_lock"


class ReadLease:
    """Retain the core worker's admitted tuple; poll never chooses its source.

    The worker must pass its own successful admission's request id, source,
    SHA and fields, including on resume. The two-second consume result bounds
    authorization handoff, not the 90/150-second read/preflight lease.
    """

    def __init__(
        self,
        connection: "Connection",
        grant_id: str,
        source: PublishedInput,
        digest: str,
        deadline: float,
        max_rows: int,
        max_bytes: int,
        database_error: Callable[[psycopg.Error], Exception] | None = None,
        *,
        admission_deadline: float | None = None,
        masks: object = None,
    ) -> None:
        self._connection = connection
        # The API's per-column masks, as committed on the grant; the sync
        # worker parses and applies them. Jobs cannot change them.
        self.masks: object = {} if masks is None else masks
        self.grant_id = grant_id
        self.source = source
        self.preflight_deadline = deadline
        self.digest, self.deadline = digest, deadline
        self.max_rows, self.max_bytes = max_rows, max_bytes
        self._started = False
        self._released = False
        self._database_error = database_error
        self.admission_deadline = (
            deadline if admission_deadline is None else admission_deadline
        )

    @classmethod
    def poll(
        cls,
        connection: "Connection",
        request_id: str,
        source: PublishedInput,
        fields: tuple[str, ...],
        *,
        principal: str | None = None,
        origin: str | None = None,
        binding_error: Exception | None = None,
        database_error: Callable[[psycopg.Error], Exception] | None = None,
        admission_deadline: float | None = None,
    ) -> "ReadLease":
        if not connection.autocommit:
            raise WarehouseError("export_transaction")
        started = time.monotonic()
        try:
            row = connection.execute(
                "select id::text,request_id::text,fields,manifest_digest,"
                "extract(epoch from expires_at-clock_timestamp()),limits,"
                "principal,origin,masks "
                "from public.sync_poll(%s) where id is not null",
                (request_id,),
            ).fetchone()
        except psycopg.Error as error:
            if database_error is not None:
                raise database_error(error) from None
            raise WarehouseError("export_unavailable") from None
        if row is None:
            raise WarehouseError("export_unavailable")
        if (
            row[1] != request_id
            or tuple(row[2]) != fields
            or (principal is not None and row[6] != principal)
            or (origin is not None and row[7] != origin)
        ):
            if binding_error is not None:
                raise binding_error
            raise WarehouseError("export_unavailable")
        limits = row[5]
        return cls(
            connection,
            str(row[0]),
            source,
            str(row[3]),
            started + float(row[4]),
            int(limits["max_rows"]),
            int(limits["max_bytes"]),
            database_error,
            admission_deadline=admission_deadline,
            masks=row[8],
        )

    def check(self) -> None:
        if self._released or time.monotonic() >= self.deadline:
            raise WarehouseError("export_deadline")

    def _refusal(self, error: psycopg.Error) -> Exception:
        if self._database_error is not None:
            return self._database_error(error)
        return WarehouseError("export_unavailable", field=busy_origin(error))

    def start(self, source: PublishedInput, preflight_seconds: int = 60) -> None:
        self.check()
        if not 1 <= preflight_seconds <= 120:
            raise WarehouseError("export_bounds")
        if (
            self._started
            or source != self.source
            or hashlib.sha256(source.evidence).hexdigest() != self.digest
        ):
            raise WarehouseError("export_unavailable")
        self.preflight_deadline = min(
            self.preflight_deadline, time.monotonic() + preflight_seconds
        )
        try:
            configured = self._connection.execute(
                "select setting::integer from pg_settings "
                "where name='statement_timeout'"
            ).fetchone()
        except psycopg.Error as error:
            raise self._refusal(error) from None
        assert configured is not None
        timeout = int(configured[0])
        last_error: Exception | None = None
        primary: BaseException | None = None
        consume_deadline = min(self.preflight_deadline, self.admission_deadline)
        try:
            while True:
                remaining = consume_deadline - time.monotonic()
                if remaining <= 0:
                    raise last_error or WarehouseError("export_deadline")
                budget = min(timeout or 1500, 1500, max(1, int(remaining * 1000)))
                try:
                    self._connection.execute(
                        "select set_config('statement_timeout',%s,false)",
                        (str(budget),),
                    )
                except psycopg.Error as error:
                    raise self._refusal(error) from None
                started = time.monotonic()
                try:
                    row = self._connection.execute(
                        "select deadline,clock_timestamp() from "
                        "(select public.sync_consume(%s) as deadline) as consumed",
                        (self.grant_id,),
                    ).fetchone()
                    break
                except psycopg.Error as error:
                    if last_error is not None and time.monotonic() >= consume_deadline:
                        raise last_error from None
                    last_error = self._refusal(error)
                    remaining = consume_deadline - time.monotonic()
                    if busy_origin(error) != "coordination_lock" or remaining <= 0:
                        raise last_error from None
                    time.sleep(min(0.025, remaining))
        except BaseException as error:
            primary = error
            raise
        finally:
            if not self._connection.closed:
                try:
                    self._connection.execute(
                        "select set_config('statement_timeout',%s,false)",
                        (str(timeout),),
                    )
                except psycopg.Error as error:
                    self._connection.close()
                    if primary is None:
                        raise self._refusal(error) from None
                    primary.add_note(
                        f"statement_timeout_restore_failed ({error.sqlstate})"
                    )
        if time.monotonic() >= consume_deadline and last_error is not None:
            raise last_error
        if (
            row is None
            or time.monotonic() >= consume_deadline
            or time.monotonic() >= self.preflight_deadline
            or time.monotonic() >= started + (row[0] - row[1]).total_seconds()
        ):
            raise WarehouseError("export_deadline")
        self._started = True
        self.check()

    def handoff_retained(self, source: PublishedInput) -> None:
        """Consume and recheck a retained payload's generation without opening data."""
        if (
            source != self.source
            or hashlib.sha256(source.evidence).hexdigest() != self.digest
        ):
            raise WarehouseError("export_unavailable")
        if not self._started:
            self.start(source)
        if time.monotonic() >= self.preflight_deadline:
            raise WarehouseError("export_deadline")
        selected_model(source)
        self.release()
        if time.monotonic() >= self.preflight_deadline:
            raise WarehouseError("export_deadline")

    def release(self) -> None:
        self.check()
        if not self._started:
            raise WarehouseError("export_unavailable")
        try:
            self._connection.execute(
                "select public.sync_release_read(%s)", (self.grant_id,)
            )
        except psycopg.Error:
            # A failed or uncertain commit must never release input to dlt.
            raise WarehouseError("export_unavailable") from None
        self.check()
        self._released = True


def refusal(
    code: str, field: str, value: int, rule: str, suggestion: str
) -> WarehouseError:
    """A refusal an agent can act on: stable code, measured value and a next step."""
    return WarehouseError(
        json.dumps(
            {
                "code": code,
                "field": field,
                "value": value,
                "rule": rule,
                "suggestion": suggestion,
            }
        ),
        field=field,
        value=value,
        suggestion=suggestion,
    )


def file_fingerprint(
    descriptor: int, deadline: float = float("inf")
) -> dict[str, str | int]:
    def check() -> None:
        if time.monotonic() >= deadline:
            raise WarehouseError("export_deadline")

    size = os.fstat(descriptor).st_size
    try:
        return {"size": size, "sha256": hash_file(descriptor, size, on_chunk=check)}
    except ShortReadError:
        raise WarehouseError("export_changed") from None


def publication(run_id: str, manifest: Mapping[str, object]) -> dict[str, str]:
    return {
        "run_id": run_id,
        "manifest_digest": hashlib.sha256(
            json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest(),
    }


def input_publication(source: PublishedInput) -> dict[str, str]:
    return publication(source.run_id, json.loads(source.evidence)["manifest"])


def selected_model(source: PublishedInput) -> Mapping[str, Any]:
    try:
        document = json.loads(source.evidence)
        manifest, results = document["manifest"], document["run_results"]
        nodes = manifest["nodes"]
        node = nodes[source.model_id]
        statuses = {
            result["unique_id"]: result["status"] for result in results["results"]
        }
        if (
            (document["run_id"], document["git_sha"], document["status"])
            != (source.run_id, source.git_sha, "passed")
            or manifest["metadata"]["invocation_id"]
            != results["metadata"]["invocation_id"]
            or node["unique_id"] != source.model_id
            or node["resource_type"] != "model"
            or node["alias"]
            not in manifest_marts({**manifest, "nodes": {source.model_id: node}})
            or node["config"]["materialized"] not in ("table", "external")
            or node["config"]["contract"].get("enforced") is not True
            or statuses.get(source.model_id) != "success"
            or not source.columns
            or len(set(source.columns)) != len(source.columns)
            or len(source.columns) > 128
            or not set(source.columns) <= node["columns"].keys()
            or not source.primary_key
            or not set(source.primary_key) <= set(source.columns)
        ):
            raise WarehouseError("export_unavailable")
        for column in source.primary_key:
            tests = {
                test.get("test_metadata", {}).get("name")
                for identifier, test in nodes.items()
                if test.get("resource_type") == "test"
                and source.model_id in test.get("depends_on", {}).get("nodes", [])
                and test.get("test_metadata", {}).get("kwargs", {}).get("column_name")
                == column
                and test.get("config", {}).get("enabled", True) is True
                and test.get("config", {}).get("severity", "ERROR").upper() == "ERROR"
                and not test.get("config", {}).get("where")
                and statuses.get(identifier) == "pass"
            }
            if not {"unique", "not_null"} <= tests:
                raise WarehouseError("export_unavailable")
        if not isinstance(node, Mapping):
            raise WarehouseError("export_unavailable")
        return node
    except (ValueError, KeyError, TypeError, AttributeError):
        raise WarehouseError("export_unavailable") from None


def eligible_marts(
    manifest: Mapping[str, object] | None,
    models: Collection[str],
) -> tuple[str, ...]:
    """Grant only contracted materialized marts with declared unfiltered key tests.

    models narrows the result to those unique ids, the ones a sync reads."""
    require_export_models(models)
    if manifest is None:
        return ()
    nodes = manifest.get("nodes")
    if not isinstance(nodes, Mapping):
        raise WarehouseError("publish_manifest_invalid")
    manifest_marts(manifest)
    result = []
    for model, node in nodes.items():
        if model not in models:
            continue
        if not isinstance(node, Mapping) or not manifest_marts(
            {**manifest, "nodes": {model: node}}
        ):
            continue
        config = node.get("config")
        if not isinstance(config, Mapping) or config.get("materialized") not in (
            "table",
            "external",
        ):
            continue
        contract = config.get("contract")
        if not isinstance(contract, Mapping) or contract.get("enforced") is not True:
            continue
        keys: dict[str, set[str]] = {}
        for test in nodes.values():
            if not isinstance(test, Mapping) or test.get("resource_type") != "test":
                continue
            metadata, dependencies, settings = (
                test.get("test_metadata"),
                test.get("depends_on"),
                test.get("config", {}),
            )
            if (
                not isinstance(metadata, Mapping)
                or not isinstance(dependencies, Mapping)
                or not isinstance(settings, Mapping)
            ):
                continue
            kwargs = metadata.get("kwargs")
            if not isinstance(kwargs, Mapping):
                continue
            column, kind = kwargs.get("column_name"), metadata.get("name")
            if (
                isinstance(column, str)
                and isinstance(kind, str)
                and model in dependencies.get("nodes", [])
                and settings.get("enabled", True) is True
                and str(settings.get("severity", "ERROR")).upper() == "ERROR"
                and not settings.get("where")
            ):
                keys.setdefault(column, set()).add(kind)
        if any({"unique", "not_null"} <= kinds for kinds in keys.values()):
            result.append(str(node["alias"]))
    return tuple(sorted(result))


class PublishedReader:
    def __init__(
        self,
        source: PublishedInput,
        lease: ReadLease,
        fetch: Callable[[int], list[tuple[Any, ...]]],
        confirm: Callable[[], None],
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> None:
        if not 1 <= preflight_seconds <= 120 or not 1 <= batch_rows <= 128:
            raise WarehouseError("export_bounds")
        self.source, self.lease, self._fetch, self._confirm = (
            source,
            lease,
            fetch,
            confirm,
        )
        self._deadline = lease.preflight_deadline
        self._batch_rows = batch_rows
        self._complete = False
        self._iterated = False
        self.closed = False

    def _check(self) -> None:
        if self.closed:
            raise WarehouseError("export_unavailable")
        self.lease.check()
        if time.monotonic() >= self._deadline:
            raise WarehouseError("export_deadline")

    def batches(self) -> Iterator[PublishedBatch]:
        if self._iterated:
            raise WarehouseError("export_unavailable")
        self._iterated = True
        rows_seen, bytes_seen = 0, 0
        while True:
            self._check()
            rows = self._fetch(
                min(self._batch_rows, self.lease.max_rows - rows_seen + 1)
            )
            self._check()
            if not rows:
                self._complete = True
                return
            for row in rows:
                if len(row) != len(self.source.columns) or any(
                    not isinstance(
                        value,
                        (
                            str,
                            int,
                            bool,
                            Decimal,
                            date,
                            datetime,
                            clock_time,
                            type(None),
                        ),
                    )
                    for value in row
                ):
                    raise WarehouseError("export_type")
                rows_seen += 1
                bytes_seen += len(
                    json.dumps(row, default=str, ensure_ascii=False).encode()
                )
                if rows_seen > self.lease.max_rows or bytes_seen > self.lease.max_bytes:
                    field, value = (
                        ("rows_seen", rows_seen)
                        if (rows_seen > self.lease.max_rows)
                        else ("bytes_seen", bytes_seen)
                    )
                    raise WarehouseError("export_bounds", field=field, value=value)
            yield PublishedBatch(self.source.columns, tuple(rows))

    def handoff[T](self, normalized: T) -> T:
        self._check()
        if not self._complete:
            raise WarehouseError("export_unavailable")
        self._confirm()
        self._check()
        self.lease.release()
        if time.monotonic() >= self._deadline:
            raise WarehouseError("export_deadline")
        return normalized
