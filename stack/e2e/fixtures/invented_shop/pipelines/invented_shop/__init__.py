"""Invented orders with no network or credentials."""

from collections.abc import Iterator
from datetime import UTC, datetime
from decimal import Decimal

import dlt
from dlt.common.schema.typing import TColumnSchema
from dlt.sources import DltResource

MONEY: TColumnSchema = {"data_type": "decimal", "precision": 18, "scale": 4}
TIMESTAMP: TColumnSchema = {"data_type": "timestamp", "timezone": True}
ROWS = [
    {
        "id": "ord_1",
        "total": Decimal("12.3456"),
        "channel": "direct",
        "created_at": datetime(2026, 10, 1, 12, tzinfo=UTC),
        "currency": "EUR",
    },
    {
        "id": "ord_2",
        "total": Decimal("23.4567"),
        "channel": "direct",
        "created_at": datetime(2026, 10, 1, 12, tzinfo=UTC),
        "currency": "EUR",
    },
]


@dlt.resource(
    primary_key="id",
    write_disposition="merge",
    columns={"total": MONEY, "created_at": TIMESTAMP},
)
def orders() -> Iterator[dict[str, object]]:
    yield from ROWS


@dlt.source(name="invented_shop")
def source() -> Iterator[DltResource]:
    yield orders()
