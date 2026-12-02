import json
import math
from collections.abc import Mapping, Sequence
from typing import Protocol

from metrics_book_runner.context import JobContext

MAX_RESULT_BYTES = 1_048_576
MAX_ITEMS = 100
MAX_SAFE_INTEGER = 9_007_199_254_740_991


class ResultRecorder(Protocol):
    def __call__(
        self,
        context: JobContext,
        items: Sequence[Mapping[str, object]],
        *,
        checks: Sequence[Mapping[str, object]] = (),
    ) -> None: ...


def _scalar(value: object) -> bool:
    if value is None or isinstance(value, str | bool):
        return True
    if isinstance(value, int):
        return abs(value) <= MAX_SAFE_INTEGER
    return (
        isinstance(value, float)
        and math.isfinite(value)
        and abs(value) <= MAX_SAFE_INTEGER
    )


def validate_result(
    items: Sequence[Mapping[str, object]], checks: Sequence[Mapping[str, object]]
) -> None:
    """Refuse invalid scalar tables before recording, without echoing their data.

    The writer also bounds the final UTC/SHA report envelope after redaction.
    """
    if len(items) > MAX_ITEMS:
        raise ValueError("ops result allows at most 100 items")
    tables: list[dict[str, object]] = []
    for item in items:
        if set(item) != {"kind", "name", "values"} or not all(
            isinstance(item[key], str) for key in ("kind", "name")
        ):
            raise ValueError("ops item needs kind, name and scalar values")
        values = item["values"]
        if not isinstance(values, Mapping) or not all(
            isinstance(key, str) and _scalar(value) for key, value in values.items()
        ):
            raise ValueError("ops values must be named JSON scalars with safe numbers")
        tables.append({**item, "values": dict(values)})
    for check in checks:
        if set(check) != {
            "code",
            "field",
            "value",
            "rule",
            "passed",
            "suggestion",
            "evidence",
        } or not all(
            isinstance(check[key], str)
            for key in ("code", "field", "rule", "suggestion", "evidence")
        ):
            raise ValueError("ops check needs all seven contract fields")
        evidence = check["evidence"]
        if not _scalar(check["value"]) or not isinstance(check["passed"], bool):
            raise ValueError("ops check needs a scalar value and boolean passed")
        if evidence not in ("measured", "no_evidence", "missing", "stale", "failed"):
            raise ValueError("ops check has unknown evidence")
        if evidence == "no_evidence" and (
            check["value"] is not None or check["passed"] is not True
        ):
            raise ValueError("empty query evidence must pass with a null value")
        if evidence in ("missing", "stale", "failed") and check["passed"] is not False:
            raise ValueError("required missing, stale or failed evidence must fail")
    payload = {"items": tables, "checks": [dict(check) for check in checks]}
    encoded = json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    )
    if len(encoded.encode("utf-8")) > MAX_RESULT_BYTES:
        raise ValueError("ops result exceeds 1048576 serialized UTF-8 bytes")
