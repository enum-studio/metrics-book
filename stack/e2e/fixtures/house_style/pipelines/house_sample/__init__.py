from collections.abc import Iterator
from datetime import UTC, datetime

import dlt
from dlt.sources import DltResource


@dlt.resource(
    primary_key="order_id",
    write_disposition="merge",
    columns={"created_at": {"data_type": "timestamp", "timezone": True}},
)
def orders() -> Iterator[dict[str, object]]:
    for number, is_test in enumerate((False, True)):
        yield {
            "order_id": number,
            "is_test": is_test,
            "created_at": datetime(2026, 10, 1, tzinfo=UTC),
        }


@dlt.source(name="house_sample")
def source() -> Iterator[DltResource]:
    yield orders()
