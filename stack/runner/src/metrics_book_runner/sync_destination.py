"""Bounded dlt delivery. Call under the trusted worker's per-sync lock."""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import asyncio
import fcntl
import hashlib
import json
import logging
import os
import shutil
import tempfile
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import dlt
from dlt.common.destination.exceptions import (
    DestinationTerminalException,
    DestinationTransientException,
)
from dlt.common.exceptions import DltException
from dlt.common.schema import TTableSchema
from dlt.common.storages import FileStorage
from dlt.common.storages.load_package import LoadPackageInfo, PackageStorage
from dlt.common.typing import TDataItems
from dlt.common.versioned_state import decompress_state
from dlt.destinations.file_batching import JsonlFileBatchIterator
from dlt.extract import DltResource
from dlt.pipeline.pipeline import Pipeline

from metrics_book.output.codes import SYNC_WAREHOUSE_UNSUPPORTED
from metrics_book.project.sync_adapters import ADAPTERS
from metrics_book_runner.protection import private_sync_state
from metrics_book_runner.sync_control import (
    RunFact,
    SyncControl,
    possible_ambiguity,
    require_packages,
)
from metrics_book_runner.sync_masking import mask_batches
from metrics_book_runner.sync_preview import (
    MAX_DEPLOYMENT_STORAGE_BYTES,
    FormattedRecord,
    PreviewResult,
    SelectionPlan,
    SyncRefusedError,
    format_batches,
    measure_normalized,
    storage_size,
)
from metrics_book_runner.sync_sender import SyncSender
from metrics_book_runner.warehouses import (
    Warehouse,
    WarehouseError,
    WarehouseRefusal,
    require_sync_supported,
)
from metrics_book_runner.warehouses.export import PublishedReader, selected_model


@dataclass(frozen=True)
class Observation:
    pending: bool
    load_ids: tuple[str, ...]
    bytes: int
    possible_ambiguity: bool
    loaded_packages: int
    aborted_packages: int


@dataclass(frozen=True)
class DiscardPreview:
    failed_run_id: str
    packages: int
    files: int
    bytes: int

    def __post_init__(self) -> None:
        for field, value, maximum in (
            ("packages", self.packages, 4096),
            ("files", self.files, 4096),
            ("bytes", self.bytes, 67108864),
        ):
            if not 0 <= value <= maximum:
                raise SyncRefusedError(
                    "sync.limit_exceeded",
                    field="discard_preview." + field,
                    value=value,
                    rule=f"Between 0 and {maximum}",
                    suggestion="Ask the operator to inspect bounded retained work.",
                )


@dataclass(frozen=True)
class DeliveryResult:
    rows: int
    bytes: int
    requests: int
    callback_requests: int
    reserve: int
    load_ids: tuple[str, ...]
    attempted_requests: int
    attempted_bytes: int
    acknowledged_rows: int


def _stage_refusal(error: WarehouseError | DltException) -> SyncRefusedError:
    if isinstance(error, WarehouseRefusal) and error.code == SYNC_WAREHOUSE_UNSUPPORTED:
        return SyncRefusedError(
            error.code,
            value=error.value if isinstance(error.value, str) else None,
        )
    code = (
        "sync.limit_exceeded"
        if isinstance(error, WarehouseError) and str(error) == "export_bounds"
        else "sync.unavailable"
    )
    if isinstance(error, WarehouseError) and isinstance(error.value, str | int | float):
        return SyncRefusedError(
            code, field=error.field, value=error.value, suggestion=error.suggestion
        )
    return SyncRefusedError(
        code,
        field=error.field if isinstance(error, WarehouseError) else None,
        value="read or dlt stage refused",
        suggestion=error.suggestion if isinstance(error, WarehouseError) else None,
    )


def _record(item: Any) -> FormattedRecord:
    if not isinstance(item, dict) or set(item) != {"key", "body"}:
        raise SyncRefusedError(
            "sync.contract",
            field="normalization.fields",
            value=len(item) if isinstance(item, dict) else type(item).__name__,
        )
    key, body = item["key"], item["body"]
    if not isinstance(key, str) or not isinstance(body, str):
        raise SyncRefusedError(
            "sync.contract",
            field="normalization.types",
            value=f"key={type(key).__name__}; body={type(body).__name__}",
        )
    return FormattedRecord(key, body.encode("utf-8"))


def _acknowledge(body: bytes) -> None:
    try:
        response = json.loads(body)
        if (
            not isinstance(response, dict)
            or set(response) != {"acknowledged_rows"}
            or type(response["acknowledged_rows"]) is not int
            or response["acknowledged_rows"] != 1
        ):
            raise ValueError
    except (ValueError, UnicodeError):
        raise DestinationTerminalException("sync.contract") from None


MASKS = "masks"


def _without_masks(binding: dict[str, Any]) -> dict[str, Any]:
    return {name: value for name, value in binding.items() if name != MASKS}


def _delete_package(info: LoadPackageInfo) -> None:
    try:
        PackageStorage(
            FileStorage(str(Path(info.package_path).parent)), info.state
        ).delete_package(info.load_id)
    except OSError as error:
        raise SyncRefusedError(
            "sync.state_insecure", field="state.errno", value=error.errno
        ) from None


def _erase_aborted(pipeline: Pipeline, ids: Sequence[str]) -> None:
    for load_id in set(pipeline.list_completed_load_packages()).intersection(ids):
        info = pipeline.get_load_package_info(load_id)
        if info.state == "aborted":
            _delete_package(info)


def delivery_destination(
    deliver: Callable[[TDataItems, TTableSchema], None], batch_size: int
) -> dlt.destinations.destination:
    """The delivery destination, as dlt records it in the pipeline's state.

    dlt resolves that record again when another process attaches. Its own
    factory class imports in every process, so the jobs-host observer can
    attach; a factory made by @dlt.destination inside a session exists only in
    that session's process. The observer gets dlt's dummy callable and loads
    nothing.
    """
    return dlt.destinations.destination(
        destination_callable=deliver,
        destination_name="sync_delivery",
        batch_size=batch_size,
        loader_file_format="typed-jsonl",
        max_table_nesting=0,
        skip_dlt_columns_and_tables=True,
    )


class _Session:
    """Component entry after 06 validates the private root and sync identity.

    Only open_sync is a runtime entry. Component tests use a real protected
    directory with their own uid before Linux runtime activation. Facts must
    be freshly read from existing run/run_step records by the supervisor.
    """

    def __init__(
        self,
        root: Path,
        control: SyncControl,
        credential: str,
        *,
        owner_uid: int = 1003,
        owner_gid: int = 1003,
    ) -> None:
        self.root, self.control, self._credential = root, control, credential
        self.definition = control.definition
        self.directory = root / self.definition.name
        self._owner_uid, self._owner_gid = owner_uid, owner_gid
        self._ready = False
        self._pipeline: Pipeline | None = None
        self._started = time.monotonic()
        self._failure: SyncRefusedError | None = None
        self._attempted_requests = self._attempted_bytes = self._acknowledged_rows = 0
        self._outcomes: set[str] = set()
        storage_size(
            root,
            name=self.definition.name,
            owner_uid=owner_uid,
            owner_gid=owner_gid,
            max_entries=None,
        )
        for path in root.iterdir():
            if path.name.startswith(self.definition.name + ".preview."):
                if not path.is_dir():
                    raise SyncRefusedError(
                        "sync.state_insecure", field="state.type", value="file"
                    )
                try:
                    shutil.rmtree(path)
                except OSError as error:
                    raise SyncRefusedError(
                        "sync.state_insecure", field="state.errno", value=error.errno
                    ) from None
        self._check_storage()
        matches = [
            item
            for item in ADAPTERS
            if item.name == self.definition.destination.adapter
        ]
        if len(matches) != 1:
            raise SyncRefusedError(
                "sync.non_idempotent", value=self.definition.destination.adapter
            )
        self.descriptor = matches[0]
        self.sender = SyncSender(self.descriptor, self.definition.destination.origin)

    def _binding(self) -> dict[str, object]:
        source = self.control.source
        return dict(
            sync=self.definition.name,
            source=source.run_id,
            sha=source.git_sha,
            definition=self.control.definition_digest,
            principal=self.definition.principal,
            origin=self.definition.destination.origin,
            adapter=self.descriptor.revision,
            manifest=hashlib.sha256(source.evidence).hexdigest(),
            columns=dict(self.definition.columns),
            key=list(self.definition.primary_key),
            masks=self._mask_binding(),
        )

    def _mask_binding(self) -> dict[str, dict[str, object]]:
        """The masks of the grant this package was masked under. A retained
        package resumes only under equal masks, and one retained before
        masking, which holds none, never resumes unmasked."""
        return {
            column: {"mask": mask.mask, "round_step": mask.round_step}
            for column, mask in sorted(self.control.masks.items())
        }

    def _create(self, root: Path) -> Pipeline:
        # These are process-local settings in the isolated core child, not TOML.
        dlt.config["load.delete_completed_jobs"] = True
        dlt.config["enable_runtime_trace"] = False
        dlt.config["runtime.dlthub_telemetry"] = False
        # Direct extract/normalize/load never restores a remote cursor. This
        # setting also makes dlt include the binding in each package's metadata.
        dlt.config["restore_from_destination"] = True
        dlt.config["load.auto_abort_on_terminal_error"] = False
        dlt.config["load.raise_on_max_retries"] = 5
        dlt.config["load.parallelism_strategy"] = "sequential"
        logging.getLogger("dlt").disabled = True

        def deliver(items: TDataItems, table: TTableSchema) -> None:
            try:
                if (
                    not self._ready
                    or table["name"] != "records"
                    or not isinstance(items, list)
                ):
                    raise SyncRefusedError(
                        "sync.contract", value="callback shape mismatch"
                    )
                for item in items:
                    record = _record(item)
                    if (
                        time.monotonic()
                        >= self._started + self.definition.limits.timeout_seconds
                    ):
                        raise SyncRefusedError(
                            "sync.deadline",
                            value=round(time.monotonic() - self._started, 3),
                        )
                    grant = self.control.authorize("send", 1, record.wire_bytes, 1, 1)
                    self.control.consume(grant)
                    result = asyncio.run(
                        self.sender.send(
                            record.key,
                            record.body,
                            self._credential,
                            acknowledge=_acknowledge,
                        )
                    )
                    # Preflight excludes local format/size refusals. Those
                    # transport reasons can also mean a bad response after send.
                    refused = result.reason == "address" or (
                        result.status is not None
                        and 400 <= result.status < 500
                        and result.status != 429
                    )
                    sent = result.reason != "address"
                    self._attempted_requests += int(sent)
                    self._attempted_bytes += record.wire_bytes if sent else 0
                    outcome = (
                        "ok"
                        if result.reason == "ok"
                        else "refused"
                        if refused
                        else "ambiguous"
                    )
                    self._acknowledged_rows += int(result.reason == "ok")
                    self.control.result(
                        grant,
                        outcome,
                        int(result.reason == "ok"),
                        record.wire_bytes if sent else 0,
                        result.elapsed_ms,
                    )
                    self._outcomes.add(outcome)
                    if result.reason != "ok":
                        if result.reason in {"network", "timeout"} or (
                            result.reason == "http"
                            and result.status in {429, 500, 502, 503, 504}
                        ):
                            raise DestinationTransientException(
                                "sync.delivery_ambiguous"
                            )
                        raise SyncRefusedError(
                            "sync.destination_address"
                            if result.reason == "address"
                            else "sync.contract",
                            field="destination.status"
                            if result.status is not None
                            else "destination.reason",
                            value=result.status
                            if result.status is not None
                            else result.reason,
                        )
            except SyncRefusedError as error:
                self._failure = error
                raise DestinationTerminalException(str(error)) from None

        return dlt.pipeline(
            pipeline_name=self.definition.name,
            pipelines_dir=str(root),
            destination=delivery_destination(
                deliver, self.definition.limits.callback_rows
            ),
        )

    @property
    def pipeline(self) -> Pipeline:
        if self._pipeline is None:
            self._pipeline = self._create(self.root)
        return self._pipeline

    def _reconcile(self, facts: Sequence[RunFact]) -> None:
        ids = (
            set()
            if not self.directory.exists()
            else {
                *self.pipeline.list_extracted_load_packages(),
                *self.pipeline.list_normalized_load_packages(),
                *self.pipeline.list_completed_load_packages(),
            }
        )
        resolved = require_packages(facts, ids)
        discarded = {
            f.failed_run_id
            for f in facts
            if f.status == "passed" and f.mode == "discard"
        }
        if (resolved or discarded) and self.directory.exists():
            for load_id in self.pipeline.list_completed_load_packages():
                info = self.pipeline.get_load_package_info(load_id)
                if info.state == "aborted" and (
                    load_id in resolved
                    or self._package_source(self.pipeline, load_id)["invocation"]
                    in discarded
                ):
                    _delete_package(info)

    def _package_source(self, pipeline: Pipeline, load_id: str) -> dict[str, Any]:
        try:
            expected = self._binding()
            info = pipeline.get_load_package_info(load_id)
            storage = PackageStorage(
                FileStorage(str(Path(info.package_path).parent)), info.state
            )
            source = decompress_state(
                storage.get_load_package_state(load_id)["pipeline_state"]["state"]
            )["sources"]["published"]
            if (
                not isinstance(source, dict)
                or not isinstance(source["binding"], dict)
                # A package retained before masking holds no masks; it can be
                # discarded, never resumed (_pending).
                or set(source["binding"])
                not in (set(expected), set(expected) - {MASKS})
                or any(
                    type(source["binding"][name]) is not type(value)
                    for name, value in expected.items()
                    if name in source["binding"]
                )
                or not all(
                    isinstance(name, str) and isinstance(value, str)
                    for name, value in source["binding"]["columns"].items()
                )
                or not all(isinstance(key, str) for key in source["binding"]["key"])
                or not isinstance(source["invocation"], str)
                or set(source["selection"]) != {"rows", "bytes"}
            ):
                raise ValueError
            return source
        except (OSError, EOFError, DltException, KeyError, ValueError, TypeError):
            raise SyncRefusedError("sync.state_lost", value=load_id) from None

    def status(self, facts: Sequence[RunFact]) -> Observation:
        self._reconcile(facts)
        size = self._storage_size()
        if not self.directory.exists():
            return Observation(False, (), size, False, 0, 0)
        pipeline = self.pipeline
        pending = pipeline.has_pending_data
        ids = tuple(
            (
                *pipeline.list_extracted_load_packages(),
                *pipeline.list_normalized_load_packages(),
            )
        )
        completed = [
            pipeline.get_load_package_info(i)
            for i in pipeline.list_completed_load_packages()
        ]
        return Observation(
            pending,
            ids,
            size,
            possible_ambiguity(facts, pending),
            sum(p.state == "loaded" for p in completed),
            sum(p.state == "aborted" for p in completed),
        )

    def _pending(
        self,
        pipeline: Pipeline,
        failed: str,
        facts: Sequence[RunFact],
        *,
        strict: bool = True,
    ) -> None:
        fact = next(
            (f for f in facts if f.run_id == failed and f.status == "failed"), None
        )
        ids = (
            *pipeline.list_extracted_load_packages(),
            *pipeline.list_normalized_load_packages(),
        )
        if not strict and fact is not None and not pipeline.has_pending_data:
            ids = tuple(
                i
                for i in pipeline.list_completed_load_packages()
                if pipeline.get_load_package_info(i).state == "aborted"
                and (
                    i in fact.load_ids
                    or self._package_source(pipeline, i)["invocation"] == failed
                )
            )
        if fact is None or not ids:
            raise SyncRefusedError("sync.pending_load", value=len(ids))
        for load_id in ids:
            source = self._package_source(pipeline, load_id)
            binding, owner = source["binding"], source["invocation"]
            if owner != failed and load_id not in fact.load_ids:
                raise SyncRefusedError("sync.pending_load", value=len(ids))
            if binding["sync"] != self.definition.name or (
                strict and _without_masks(binding) != _without_masks(self._binding())
            ):
                raise SyncRefusedError(
                    "sync.definition_changed", value="retained binding mismatch"
                )
            if strict and MASKS not in binding:
                raise SyncRefusedError(
                    "sync.definition_changed", value="retained before masking"
                )

    def _same_masks(self, pipeline: Pipeline) -> None:
        """After the read grant gave this run's masks: every retained package
        was masked under exactly these, or it is not resumed."""
        for load_id in (
            *pipeline.list_extracted_load_packages(),
            *pipeline.list_normalized_load_packages(),
        ):
            if self._package_source(pipeline, load_id)["binding"].get(MASKS) != (
                self._mask_binding()
            ):
                raise SyncRefusedError(
                    "sync.definition_changed", value="retained masks mismatch"
                )

    def _extract(self, pipeline: Pipeline, plan: SelectionPlan) -> None:
        @dlt.source(name="published")
        def published() -> Iterator[DltResource]:
            @dlt.resource(
                name="records",
                write_disposition="append",
                primary_key="key",
                columns={
                    "key": {"data_type": "text", "nullable": False},
                    "body": {"data_type": "text", "nullable": False},
                },
            )
            def records() -> Iterator[dict[str, str]]:
                dlt.current.source_state()["binding"] = self._binding()
                dlt.current.source_state()["invocation"] = (
                    self.control.invocation_run_id
                )
                dlt.current.source_state()["selection"] = {
                    "rows": plan.rows,
                    "bytes": plan.bytes,
                }
                for record in plan.records:
                    yield {"key": record.key, "body": record.body.decode("utf-8")}

            yield records()

        pipeline.extract(published())
        pipeline.normalize(workers=1)

    def _measure(self, pipeline: Pipeline) -> tuple[SelectionPlan, tuple[int, ...]]:
        records: list[FormattedRecord] = []
        callbacks: list[int] = []
        try:
            for load_id in pipeline.list_normalized_load_packages():
                info = pipeline.get_load_package_info(load_id)
                state = pipeline.get_load_package_state(load_id)
                expected = self._package_source(pipeline, load_id)["selection"]
                offsets = state.get("destination_state", {})
                full: list[FormattedRecord] = []
                for jobs in info.jobs.values():
                    for job in jobs:
                        if job.job_file_info.table_name != "records":
                            continue
                        all_records = [
                            _record(item)
                            for batch in JsonlFileBatchIterator(
                                job.file_path, 100, 0, ("key", "body")
                            )
                            for item in batch
                        ]
                        full.extend(all_records)
                        offset = offsets.get("records." + job.job_file_info.file_id, 0)
                        if type(offset) is not int or not 0 <= offset <= len(
                            all_records
                        ):
                            raise SyncRefusedError(
                                "sync.state_lost",
                                field="normalization.offset",
                                value=offset
                                if type(offset) is int
                                else type(offset).__name__,
                            )
                        if job.state != "completed_jobs":
                            for batch in JsonlFileBatchIterator(
                                job.file_path,
                                self.definition.limits.callback_rows,
                                offset,
                                ("key", "body"),
                            ):
                                callbacks.append(len(batch))
                                records.extend(_record(item) for item in batch)
                if expected != {
                    "rows": len(full),
                    "bytes": sum(r.wire_bytes for r in full),
                }:
                    raise SyncRefusedError(
                        "sync.state_lost", field="normalization.rows", value=len(full)
                    )
        except (OSError, EOFError, ValueError, KeyError, TypeError, DltException):
            raise SyncRefusedError(
                "sync.state_lost", value="unreadable package"
            ) from None
        return measure_normalized(records, callbacks, self.definition.limits), tuple(
            callbacks
        )

    def _admit_storage(self) -> None:
        self._check_storage(self.definition.limits.max_bytes * 4 + 1048576)

    def _storage_size(self) -> int:
        return storage_size(
            self.root,
            name=self.definition.name,
            owner_uid=self._owner_uid,
            owner_gid=self._owner_gid,
        )

    def _check_storage(self, extra: int = 0) -> None:
        size = self._storage_size() + extra
        maximum = self.definition.limits.storage_bytes
        if size > maximum:
            raise SyncRefusedError(
                "sync.storage_exceeded",
                field="storage.bytes",
                value=size,
                rule=f"At most {maximum} bytes, including scratch reserve",
                suggestion="Resolve retained work or review the bounded storage limit.",
            )
        # All syncs share this private deployment root and the one sync lock.
        total = (
            storage_size(
                self.root,
                owner_uid=self._owner_uid,
                owner_gid=self._owner_gid,
                max_entries=None,
            )
            + extra
        )
        if total > MAX_DEPLOYMENT_STORAGE_BYTES:
            raise SyncRefusedError(
                "sync.storage_exceeded",
                field="storage.deployment_bytes",
                value=total,
                rule=(
                    f"At most {MAX_DEPLOYMENT_STORAGE_BYTES} bytes per deployment, "
                    "with scratch reserve"
                ),
                suggestion="Resolve retained work across syncs through dlt.",
            )

    def _credential_check(self) -> None:
        if (
            not self._credential
            or len(self._credential) > 8192
            or any(ord(c) < 32 or ord(c) > 126 for c in self._credential)
        ):
            raise SyncRefusedError(
                "sync.invalid",
                field="destination.credential",
                value=len(self._credential)
                if not self._credential or len(self._credential) > 8192
                else "non-ASCII credential",
                suggestion=(
                    "Supply a nonempty ASCII credential of at most 8192 characters."
                ),
            )

    def _retire_loaded(self, facts: Sequence[RunFact]) -> None:
        passed = [
            f
            for f in sorted(facts, key=lambda fact: fact.started_at)
            if f.status == "passed" and f.mode in {"run", "resume"} and f.load_ids
        ]
        if not passed:
            return
        boundary = min(passed[-1].load_ids)
        loaded = [
            self.pipeline.get_load_package_info(load_id)
            for load_id in sorted(self.pipeline.list_completed_load_packages())
        ]
        loaded = [info for info in loaded if info.state in {"loaded", "aborted"}]
        for info in loaded[:-8]:
            if (
                info.load_id < boundary
                and not info.jobs["started_jobs"]
                and (
                    info.state == "aborted"
                    or (not info.jobs["failed_jobs"] and not info.jobs["new_jobs"])
                )
            ):
                _delete_package(info)

    def _load(self, plan: SelectionPlan, facts: Sequence[RunFact]) -> DeliveryResult:
        self._check_storage()
        self._ready = True
        self._failure = None
        ids = tuple(self.pipeline.list_normalized_load_packages())
        try:
            self.pipeline.load(workers=1, raise_on_failed_jobs=True)
            if self.pipeline.has_pending_data:
                raise SyncRefusedError(
                    "sync.uncertain",
                    field="load_ids",
                    value=len(self.pipeline.list_normalized_load_packages())
                    + len(self.pipeline.list_extracted_load_packages()),
                    rule="Successful delivery requires no pending dlt packages",
                    suggestion=(
                        "Inspect pending packages and run facts before explicit resume."
                    ),
                )
        except (DltException, SyncRefusedError) as failure:
            error = (
                failure if isinstance(failure, SyncRefusedError) else self._failure
            ) or SyncRefusedError(
                "sync.delivery_ambiguous",
                field="delivery.attempted_requests",
                value=self._attempted_requests,
            )
            error.load_ids = tuple(self.pipeline.list_normalized_load_packages())
            error.attempted_requests = self._attempted_requests
            error.attempted_bytes = self._attempted_bytes
            error.acknowledged_rows = self._acknowledged_rows
            error.outcome = (
                "ambiguous"
                if "ambiguous" in self._outcomes or error.code == "sync.result_failed"
                else "refused"
                if "refused" in self._outcomes
                else None
            )
            raise error from None
        finally:
            self._ready = False
        self._retire_loaded(facts)
        return DeliveryResult(
            plan.rows,
            plan.bytes,
            plan.requests,
            plan.callback_requests,
            plan.reserve,
            ids,
            self._attempted_requests,
            self._attempted_bytes,
            self._acknowledged_rows,
        )

    def _require_supported(self, warehouse: Warehouse) -> None:
        try:
            require_sync_supported(warehouse)
        except WarehouseRefusal as error:
            raise _stage_refusal(error) from None

    def _read(
        self, warehouse: Warehouse, operation: Literal["read", "preview"]
    ) -> AbstractContextManager[PublishedReader]:
        return warehouse.read_published(
            self.control.source,
            self.control.lease(operation),
            preflight_seconds=self.definition.limits.preflight_seconds,
        )

    def run(self, warehouse: Warehouse, facts: Sequence[RunFact]) -> DeliveryResult:
        self._require_supported(warehouse)
        self._credential_check()
        self._reconcile(facts)
        if self.pipeline.has_pending_data:
            raise SyncRefusedError(
                "sync.pending_load",
                value=len(self.pipeline.list_extracted_load_packages())
                + len(self.pipeline.list_normalized_load_packages()),
            )
        self._admit_storage()
        try:
            with self._read(warehouse, "read") as reader:
                plan, _ = self.prepare(reader, self.pipeline)
        except (WarehouseError, DltException) as error:
            raise _stage_refusal(error) from None
        return self._load(plan, facts)

    def prepare(
        self, reader: PublishedReader, pipeline: Pipeline
    ) -> tuple[SelectionPlan, tuple[int, ...]]:
        # Every masked column is masked before a row is formatted, kept by
        # dlt or sent: the grant's masks, which the API decided.
        plan = format_batches(
            mask_batches(
                reader.batches(), self.control.masks, self.control.masking_key
            ),
            self.definition.columns,
            self.definition.primary_key,
            self.descriptor,
            self.definition.limits,
        )
        try:
            self._extract(pipeline, plan)
            normalized, callbacks = self._measure(pipeline)
            if sorted(normalized.records, key=lambda r: r.key) != sorted(
                plan.records, key=lambda r: r.key
            ):
                raise SyncRefusedError(
                    "sync.contract", field="normalization.rows", value=normalized.rows
                )
            self._check_storage()
            return reader.handoff(normalized), callbacks
        except (WarehouseError, DltException, SyncRefusedError):
            if pipeline.has_pending_data:
                ids = (
                    *pipeline.list_extracted_load_packages(),
                    *pipeline.list_normalized_load_packages(),
                )
                pipeline.abort_packages()
                _erase_aborted(pipeline, ids)
            raise

    def resume(
        self, warehouse: Warehouse, failed: str, facts: Sequence[RunFact]
    ) -> DeliveryResult:
        self._require_supported(warehouse)
        self._credential_check()
        self._reconcile(facts)
        self._pending(self.pipeline, failed, facts)
        try:
            lease = self.control.lease("read")
            self._same_masks(self.pipeline)
            lease.start(self.control.source, self.definition.limits.preflight_seconds)
            if self.pipeline.list_extracted_load_packages():
                self.pipeline.normalize(workers=1)
            plan, _ = self._measure(self.pipeline)
            lease.handoff_retained(self.control.source)
        except (WarehouseError, DltException) as error:
            raise _stage_refusal(error) from None
        for load_id in self.pipeline.list_normalized_load_packages():
            for job in self.pipeline.list_failed_jobs_in_package(load_id):
                self.pipeline.retry_failed_job(load_id, job.job_file_info.file_name())
        return self._load(plan, facts)

    def discard(
        self, failed: str, facts: Sequence[RunFact], *, dry_run: bool = False
    ) -> DiscardPreview | None:
        if not dry_run:
            self._reconcile(facts)
        if not self.directory.exists():
            raise SyncRefusedError("sync.pending_load", value=0)
        self._pending(self.pipeline, failed, facts, strict=False)
        grant = self.control.authorize("discard")
        if dry_run:
            self._check_storage()
            plan = self.pipeline.abort_packages(dry_run=True)
            if plan is None:
                raise SyncRefusedError("sync.pending_load")
            ids = [*plan["packages_to_delete"], *plan["extracted_packages_to_delete"]]
            if plan["package_to_abort"] is not None:
                ids.append(plan["package_to_abort"]["load_id"])
            jobs = [
                job
                for package in ids
                for group in self.pipeline.get_load_package_info(package).jobs.values()
                for job in group
            ]
            return DiscardPreview(
                failed, len(ids), len(jobs), sum(job.file_size for job in jobs)
            )
        self.control.consume(grant)
        try:
            self.pipeline.abort_packages()
        except SyncRefusedError:
            self.control.result(grant, "failed", 0, 0, 0)
            raise
        except DltException:
            self.control.result(grant, "failed", 0, 0, 0)
            raise SyncRefusedError(
                "sync.state_lost", value="unreadable package"
            ) from None
        self.control.result(grant, "ok", 0, 0, 0)
        return None

    def preview(
        self,
        warehouse: Warehouse,
        facts: Sequence[RunFact],
        *,
        failed: str | None = None,
        preview_rows: int = 0,
        local: bool = False,
    ) -> PreviewResult:
        self._require_supported(warehouse)
        if preview_rows < 0 or preview_rows > 20 or (preview_rows and not local):
            raise SyncRefusedError("sync.preview_local_only", value=preview_rows)
        self._reconcile(facts)
        self._admit_storage()
        with tempfile.TemporaryDirectory(
            dir=self.root, prefix=self.definition.name + ".preview."
        ) as scratch:
            if failed is not None:
                if not self.directory.exists():
                    raise SyncRefusedError("sync.pending_load", value=0)
                self._check_storage(
                    storage_size(
                        self.directory,
                        owner_uid=self._owner_uid,
                        owner_gid=self._owner_gid,
                    )
                    * 2
                )
                lease = self.control.lease("preview")
                try:
                    lease.start(
                        self.control.source, self.definition.limits.preflight_seconds
                    )
                    shutil.copytree(
                        self.directory, Path(scratch) / self.definition.name
                    )
                    pipeline = self._create(Path(scratch))
                    self._pending(pipeline, failed, facts)
                    # As resume: a package masked under other masks is never
                    # previewed, so a preview never shows what the grant masks.
                    self._same_masks(pipeline)
                    if pipeline.list_extracted_load_packages():
                        pipeline.normalize(workers=1)
                    plan, callbacks = self._measure(pipeline)
                    self._check_storage()
                    lease.handoff_retained(self.control.source)
                except (DltException, WarehouseError) as error:
                    raise _stage_refusal(error) from None
            else:
                if self.directory.exists() and self.pipeline.has_pending_data:
                    raise SyncRefusedError("sync.pending_load", value=0)
                try:
                    with self._read(warehouse, "preview") as reader:
                        pipeline = self._create(Path(scratch))
                        plan, callbacks = self.prepare(reader, pipeline)
                except (DltException, WarehouseError) as error:
                    raise _stage_refusal(error) from None
        local_rows: list[bytes] = []
        size = 0
        for record in plan.records[:preview_rows]:
            if size + len(record.body) > 16384:
                break
            size += len(record.body)
            local_rows.append(record.body)
        columns = selected_model(self.control.source)["columns"]
        return PreviewResult(
            plan.rows,
            plan.bytes,
            plan.requests,
            plan.callback_requests,
            plan.reserve,
            tuple(self.definition.columns.items()),
            callbacks,
            plan.rows - len(local_rows),
            bool(preview_rows and len(local_rows) < plan.rows),
            tuple(
                (name, str(columns[name]["data_type"]))
                for name in self.definition.columns
            ),
        ).with_rows(tuple(local_rows))


@contextmanager
def _sync_lock(root: Path, name: str) -> Iterator[None]:
    descriptor = os.open(
        root / (name + ".lock"),
        os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
        0o600,
    )
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SyncRefusedError("sync.busy", value=name) from None
        yield
    finally:
        os.close(descriptor)


@contextmanager
def open_sync(uri: str, control: SyncControl, credential: str) -> Iterator[_Session]:
    root = private_sync_state(uri)
    with _sync_lock(root, control.definition.name):
        yield _Session(root, control, credential)


def run(
    uri: str,
    control: SyncControl,
    credential: str,
    warehouse: Warehouse,
    facts: Sequence[RunFact],
) -> DeliveryResult:
    with open_sync(uri, control, credential) as session:
        return session.run(warehouse, facts)


def resume(
    uri: str,
    control: SyncControl,
    credential: str,
    warehouse: Warehouse,
    failed: str,
    facts: Sequence[RunFact],
) -> DeliveryResult:
    with open_sync(uri, control, credential) as session:
        return session.resume(warehouse, failed, facts)


def discard(
    uri: str,
    control: SyncControl,
    failed: str,
    facts: Sequence[RunFact],
    *,
    dry_run: bool = False,
) -> DiscardPreview | None:
    with open_sync(uri, control, "") as session:
        return session.discard(failed, facts, dry_run=dry_run)


def preview(
    uri: str,
    control: SyncControl,
    warehouse: Warehouse,
    facts: Sequence[RunFact],
    *,
    failed: str | None = None,
    preview_rows: int = 0,
    local: bool = False,
) -> PreviewResult:
    with open_sync(uri, control, "") as session:
        return session.preview(
            warehouse, facts, failed=failed, preview_rows=preview_rows, local=local
        )


def status(uri: str, control: SyncControl, facts: Sequence[RunFact]) -> Observation:
    with open_sync(uri, control, "") as session:
        return session.status(facts)
