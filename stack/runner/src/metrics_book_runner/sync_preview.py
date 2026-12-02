"""Exact formatting and replay headroom for the reviewed keyed upsert contract."""

from __future__ import annotations

import builtins
import json
import os
import stat
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import ClassVar, Literal, NoReturn, SupportsIndex
from urllib.parse import quote

from metrics_book.output.codes import SYNC_DELIVERY_REFUSALS as REFUSALS
from metrics_book.output.codes import SYNC_STARTUP_REFUSALS
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book.project.syncs import SyncLimits
from metrics_book_runner.warehouses.export import PublishedBatch

MAX_DEPLOYMENT_STORAGE_BYTES = 64 * 1024 * 1024


class SyncRefusedError(RefusalError):
    load_ids: tuple[str, ...] = ()
    outcome: str | None = None
    attempted_requests: int | None = None
    attempted_bytes: int | None = None
    acknowledged_rows: int | None = None

    def __init__(
        self,
        code: str,
        *,
        field: str | None = None,
        value: str | float | None = None,
        rule: str | None = None,
        suggestion: str | None = None,
        reason: Literal["definition_digest"] | None = None,
    ) -> None:
        self.reason = reason
        default_field, default_rule, default_suggestion = (
            SYNC_STARTUP_REFUSALS[code]
            if code in SYNC_STARTUP_REFUSALS
            else REFUSALS[code]
        )
        self.code, self.field, self.value = code, field or default_field, value
        self.rule, self.suggestion = (
            rule or default_rule,
            suggestion or default_suggestion,
        )
        super().__init__(
            [Refusal(code, self.field, self.value, self.rule, self.suggestion)], code
        )


def storage_size(
    root: Path,
    *,
    name: str | None = None,
    owner_uid: int = 1003,
    owner_gid: int = 1003,
    max_entries: int | None = 4096,
) -> int:
    count, size = (1 if name is None else 0), 0
    pending = [root]

    def scoped(path: Path) -> bool:
        if name is None or path == root:
            return True
        top = path.relative_to(root).parts[0]
        return top == name or top.startswith(name + ".preview.")

    def check(info: os.stat_result, *, root_directory: bool = False) -> None:
        for attribute, value, expected in (
            ("uid", info.st_uid, owner_uid),
            ("gid", info.st_gid, owner_gid),
        ):
            if value != expected:
                raise SyncRefusedError(
                    "sync.state_insecure",
                    field="state." + attribute,
                    value=value,
                    rule=f"State {attribute} must be {expected}",
                )
        mode = stat.S_IMODE(info.st_mode)
        if info.st_mode & 0o077 or (root_directory and mode != 0o700):
            raise SyncRefusedError(
                "sync.state_insecure", field="state.mode", value=oct(mode)
            )
        if not stat.S_ISDIR(info.st_mode) and not stat.S_ISREG(info.st_mode):
            raise SyncRefusedError(
                "sync.state_insecure",
                field="state.type",
                value=stat.S_IFMT(info.st_mode),
            )
        if stat.S_ISREG(info.st_mode) and info.st_nlink != 1:
            raise SyncRefusedError(
                "sync.state_insecure", field="state.links", value=info.st_nlink
            )

    try:
        info = root.lstat()
        if not stat.S_ISDIR(info.st_mode):
            raise SyncRefusedError(
                "sync.state_insecure",
                field="state.type",
                value=stat.S_IFMT(info.st_mode),
            )
        check(info, root_directory=True)
        while pending:
            directory = pending.pop()
            try:
                entries = os.scandir(directory)
            except FileNotFoundError:
                if scoped(directory):
                    raise
                continue
            with entries as scanned:
                for entry in scanned:
                    path = Path(entry.path)
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except FileNotFoundError:
                        if scoped(path):
                            raise
                        continue
                    check(info)
                    if scoped(path):
                        count += 1
                        if max_entries is not None and count > max_entries:
                            raise SyncRefusedError(
                                "sync.storage_exceeded",
                                field="storage.entries",
                                value=count,
                                rule=(
                                    f"At most {max_entries} entries per sync, "
                                    "including preview scratch"
                                ),
                                suggestion=(
                                    "Resolve retained work or retire old "
                                    "completed packages through dlt."
                                ),
                            )
                        if stat.S_ISREG(info.st_mode):
                            size += info.st_size
                    if stat.S_ISDIR(info.st_mode):
                        pending.append(path)
    except OSError as error:
        raise SyncRefusedError(
            "sync.state_insecure", field="state.errno", value=error.errno
        ) from None
    return size


def replay_reserve(limits: SyncLimits, largest: int) -> int:
    return max((limits.max_requests + 3) // 4, limits.retry_requests, largest)


@dataclass(frozen=True)
class FormattedRecord:
    key: str = field(repr=False)
    body: bytes = field(repr=False)

    @property
    def wire_bytes(self) -> int:
        return len(self.body) + len(quote(self.key, safe="").encode("ascii"))


@dataclass(frozen=True)
class SelectionPlan:
    records: tuple[FormattedRecord, ...] = field(repr=False)
    rows: int
    bytes: int
    requests: int
    callback_requests: int
    reserve: int


def _scalar(value: object, descriptor: AdapterDescriptor) -> str | bool | None:
    encoded: str | bool
    if value is None:
        return None
    if isinstance(value, bool):
        kind, encoded = "boolean", value
    elif isinstance(value, str):
        kind, encoded = "text", value
    elif isinstance(value, int):
        kind, encoded = "integer", str(value)
    elif isinstance(value, Decimal) and value.is_finite():
        kind, encoded = "decimal", format(value, "f")
    elif isinstance(value, datetime) and value.utcoffset() is not None:
        offset = value.utcoffset()
        if offset is None or offset.total_seconds() % 60:
            raise SyncRefusedError(
                "sync.contract", field="selection.scalar_type", value="datetime offset"
            )
        kind, encoded = "timestamp", value.isoformat()
    elif isinstance(value, date) and not isinstance(value, datetime):
        kind, encoded = "date", value.isoformat()
    else:
        raise SyncRefusedError(
            "sync.contract", field="selection.scalar_type", value=type(value).__name__
        )
    if kind not in dict(descriptor.scalar_encodings):
        raise SyncRefusedError(
            "sync.contract", field="selection.scalar_type", value=kind
        )
    return encoded


def format_batches(
    batches: Iterable[PublishedBatch],
    columns: Mapping[str, str],
    primary_key: tuple[str, ...],
    descriptor: AdapterDescriptor,
    limits: SyncLimits,
    *,
    check_requests: bool = True,
) -> SelectionPlan:
    """Format the whole bounded selection before any callback may send it.

    This descriptor fixes one remote path per scalar key, so every record is
    one request. Callback headroom assumes at most limits.callback_rows records;
    the delivery stage must measure actual normalized callbacks before sending.
    Payloads stay private; a remote preview must expose only the plan counters.
    """
    if (
        len(primary_key) != descriptor.key_columns
        or not set(primary_key) <= columns.keys()
        or not columns
        or len(set(columns.values())) != len(columns)
        or descriptor.replay != "idempotent"
        or descriptor.acknowledgement != "all_rows_or_raise"
    ):
        raise SyncRefusedError(
            "sync.contract",
            field="selection.schema",
            value=f"columns={len(columns)}; keys={len(primary_key)}",
        )
    records: list[FormattedRecord] = []
    keys: set[str] = set()
    size = 0
    for batch in batches:
        if batch.columns != tuple(columns):
            raise SyncRefusedError(
                "sync.contract", field="selection.columns", value=len(batch.columns)
            )
        for row in batch.rows:
            if len(row) != len(columns):
                raise SyncRefusedError(
                    "sync.contract", field="selection.columns", value=len(row)
                )
            payload = {
                target: _scalar(value, descriptor)
                for target, value in zip(columns.values(), row, strict=True)
            }
            key = payload[columns[primary_key[0]]]
            if not isinstance(key, str) or key in ("", ".", "..") or key in keys:
                raise SyncRefusedError(
                    "sync.contract",
                    field="selection.key",
                    value="duplicate"
                    if isinstance(key, str) and key in keys
                    else "invalid shape",
                )
            try:
                body = json.dumps(
                    payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False
                ).encode("utf-8")
                key_bytes = len(key.encode("utf-8"))
            except (ValueError, UnicodeError):
                raise SyncRefusedError(
                    "sync.contract", field="selection.encoding", value="invalid UTF-8"
                ) from None
            wire_bytes = FormattedRecord(key, body).wire_bytes
            size += wire_bytes
            for measured, maximum, name in (
                (key_bytes, 8192, "selection.key_bytes"),
                (wire_bytes, descriptor.request_bytes, "request.bytes"),
                (size, min(limits.max_bytes, 524288), "limits.max_bytes"),
                (len(records) + 1, min(limits.max_rows, 2000), "limits.max_rows"),
            ):
                bounded(measured, maximum, name)
            keys.add(key)
            records.append(FormattedRecord(key, body))
    count = len(records)
    largest = min(limits.callback_rows, count)
    reserve = replay_reserve(limits, largest)
    if check_requests:
        bounded(count + reserve, min(limits.max_requests, 32), "limits.max_requests")
    return SelectionPlan(tuple(records), count, size, count, largest, reserve)


def measure_normalized(
    records: Sequence[FormattedRecord],
    callbacks: Sequence[int],
    limits: SyncLimits,
) -> SelectionPlan:
    count, size = len(records), sum(record.wire_bytes for record in records)
    largest = max(callbacks, default=0)
    reserve = replay_reserve(limits, largest)
    for measured, maximum, name in (
        (largest, limits.callback_rows, "limits.callback_rows"),
        (count, min(limits.max_rows, 2000), "limits.max_rows"),
        (size, min(limits.max_bytes, 524288), "limits.max_bytes"),
        (count + reserve, min(limits.max_requests, 32), "limits.max_requests"),
        (max((r.wire_bytes for r in records), default=0), 32768, "request.bytes"),
    ):
        bounded(measured, maximum, name)
    if sum(callbacks) != count or len({record.key for record in records}) != count:
        raise SyncRefusedError(
            "sync.limit_exceeded",
            field="normalization.counts",
            value=(
                f"rows={count}; callback_rows={sum(callbacks)}; "
                f"unique_keys={len({r.key for r in records})}"
            ),
        )
    return SelectionPlan(tuple(records), count, size, count, largest, reserve)


def bounded(measured: int, maximum: int, name: str) -> None:
    if measured > maximum:
        raise SyncRefusedError(
            "sync.limit_exceeded",
            field=name,
            value=measured,
            rule=f"At most {maximum}",
            suggestion="Publish a smaller selection within this bound and preview it.",
        )


@dataclass(frozen=True)
class PreviewResult:
    rows: int
    bytes: int
    requests: int
    callback_requests: int
    reserve: int
    fields: tuple[tuple[str, str], ...]
    callback_sizes: tuple[int, ...]
    omitted_rows: int = 0
    truncated: bool = False
    types: tuple[tuple[str, str], ...] = ()

    _get_rows: ClassVar[staticmethod[[], tuple[builtins.bytes, ...]] | None] = None

    @property
    def local_rows(self) -> tuple[builtins.bytes, ...]:
        return self._get_rows() if self._get_rows is not None else ()

    def with_rows(self, rows: tuple[builtins.bytes, ...]) -> PreviewResult:
        # Rows live in a non-field closure: asdict emits metadata, pickle refuses.
        object.__setattr__(self, "_get_rows", staticmethod(lambda: rows))
        return self

    def __reduce_ex__(self, protocol: SupportsIndex) -> NoReturn:
        raise TypeError("Preview rows cannot be serialized")
