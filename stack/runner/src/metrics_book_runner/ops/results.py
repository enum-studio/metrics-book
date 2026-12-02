import json
import time
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime

from metrics_book_runner.context import JobContext
from metrics_book_runner.ops.contracts import MAX_RESULT_BYTES, validate_result


def record_result(
    context: JobContext,
    items: Sequence[Mapping[str, object]],
    *,
    checks: Sequence[Mapping[str, object]] = (),
) -> None:
    context._confirm_locks("result")
    started_at, start = datetime.now(UTC), time.monotonic()
    validate_result(items, checks)
    report = {
        "as_of": started_at.isoformat(),
        "git_sha": context.git_sha,
        "items": sorted(
            (dict(item) for item in items),
            key=lambda item: (str(item["kind"]), str(item["name"])),
        ),
        "checks": sorted(
            (dict(check) for check in checks),
            key=lambda check: (str(check["code"]), str(check["field"])),
        ),
        "next_cursor": None,
    }

    # Redact strings before encoding: replacing an escaped JSON document can
    # miss secrets or turn quotes in a secret into invalid JSON.
    def clean(value: object) -> object:
        if isinstance(value, str):
            return context.redact(value)
        if isinstance(value, dict):
            return {
                context.redact(str(key)): clean(part) for key, part in value.items()
            }
        if isinstance(value, list):
            return [clean(part) for part in value]
        return value

    redacted = clean(report)
    encoded = json.dumps(
        redacted,
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    if len(encoded) > MAX_RESULT_BYTES:
        raise ValueError("ops result exceeds 1048576 serialized UTF-8 bytes")
    context.record_step(
        "result",
        "ops",
        started_at=started_at,
        wall_ms=round((time.monotonic() - start) * 1000),
        status="passed",
        detail={"result": redacted},
    )
