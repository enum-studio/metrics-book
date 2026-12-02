"""Reviewed core adapter contract. No adapter is approved or executed here.

Paths are fixed except for one percent-encoded scalar key segment. Encodings
preserve decimal precision, dates and timestamp offsets. Replay must repeat the
same effects, including downstream side effects, after partial acknowledgement.
Text is a JSON string encoded as UTF-8 without Unicode normalization. Null is
JSON null, except keys cannot be null. Integers use base-10 strings without a
plus or leading zeros; decimals use fixed-point strings preserving every digit
and scale, never exponent notation or binary floats. Dates use YYYY-MM-DD;
timestamps preserve fractional precision and an explicit RFC3339 offset.
Booleans use JSON true/false. Key segments percent-encode UTF-8 except RFC3986
unreserved bytes. Composite keys require a separately reviewed descriptor.
The formatter must acknowledge every row or raise a sanitized dlt exception.
"""

import re
from dataclasses import dataclass
from typing import ClassVar

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import ProjectError

# The secret suffixes a sync destination takes: the one credential an adapter's
# auth_header carries. The secrets allow list and the sync check read this alone.
SECRET_SUFFIXES = ("API_KEY", "TOKEN")


@dataclass(frozen=True)
class AdapterDescriptor:
    name: str
    revision: str
    method: str
    path: str
    auth_header: str
    scalar_encodings: tuple[tuple[str, str], ...]
    replay: str
    acknowledgement: str
    request_bytes: ClassVar[int] = 32768
    response_bytes: ClassVar[int] = 65536
    request_seconds: ClassVar[int] = 5
    concurrency: ClassVar[int] = 1
    key_columns: ClassVar[int] = 1
    encodings: ClassVar[dict[str, str]] = {
        "text": "utf8",
        "integer": "decimal_string",
        "decimal": "decimal_string",
        "boolean": "json_boolean",
        "date": "iso_date",
        "timestamp": "rfc3339_offset",
    }

    def __post_init__(self) -> None:
        if (
            not re.fullmatch(r"[a-z][a-z0-9_]*", self.name)
            or not re.fullmatch(r"[0-9a-f]{40}", self.revision)
            or self.method not in ("PUT", "PATCH")
            or not re.fullmatch(r"(?:/[a-z][a-z0-9_-]*)+/\{key\}", self.path)
            or self.auth_header not in ("Authorization", "X-API-Key")
            or self.replay != "idempotent"
            or self.acknowledgement != "all_rows_or_raise"
            or not self.scalar_encodings
            or len(dict(self.scalar_encodings)) != len(self.scalar_encodings)
            or any(
                self.encodings.get(kind) != encoding
                for kind, encoding in self.scalar_encodings
            )
        ):
            raise ProjectError(
                "syncs.yml: adapter requires a pinned, exact, replay-safe contract",
                field="destination.adapter",
                value="unsupported descriptor",
                suggestion="Use a pinned PUT/PATCH descriptor with exact replay.",
            )


ADAPTERS: tuple[AdapterDescriptor, ...] = ()


def registered_adapter(
    name: str, adapters: tuple[AdapterDescriptor, ...]
) -> AdapterDescriptor:
    for adapter in adapters:
        if adapter.name == name:
            return adapter
    raise refuse(
        codes.SYNC_ADAPTER_UNREGISTERED,
        f"The sync uses unregistered adapter '{name}'",
        field="destination.adapter",
        value=name,
        suggestion="Use a registered destination.adapter, or remove the sync from "
        "syncs.yml and its destination entries from secrets.yml.",
    )
