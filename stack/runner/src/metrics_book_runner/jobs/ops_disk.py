from datetime import UTC, datetime

from metrics_book_runner.context import JobContext
from metrics_book_runner.ops.contracts import MAX_SAFE_INTEGER
from metrics_book_runner.ops.results import record_result


class StorageError(Exception):
    pass


def run(context: JobContext) -> None:
    try:
        context._confirm_locks("storage")
        storage = context.warehouse.storage()
        observed_at = datetime.now(UTC).isoformat()
        record_result(
            context,
            [
                {
                    "kind": "storage",
                    "name": part.name,
                    "values": {
                        "storage_scope": "warehouse",
                        "part_kind": part.kind,
                        "bytes": part.bytes
                        if part.bytes <= MAX_SAFE_INTEGER
                        else str(part.bytes),
                        "observed_at": observed_at,
                    },
                }
                for part in sorted(
                    storage.parts, key=lambda part: (part.name, part.kind)
                )
            ],
        )
    except Exception:
        raise StorageError("storage_failed") from None
