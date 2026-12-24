"""The rows the real-account test changes between runs, from events.json beside this."""

import json
from collections.abc import Iterator
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import dlt
from dlt.extract.resource import DltResource

COLUMNS: dict[str, Any] = {
    "event_id": {"data_type": "bigint", "nullable": False},
    "shop": {"data_type": "text"},
    "happened_on": {"data_type": "date"},
    "happened_at": {"data_type": "timestamp", "timezone": True},
    "updated_at": {"data_type": "timestamp", "timezone": True},
    "amount": {"data_type": "decimal", "precision": 18, "scale": 4},
    "note": {"data_type": "text"},
}


def rows() -> Iterator[dict[str, Any]]:
    for row in json.loads(Path(__file__).with_name("events.json").read_text()):
        yield {
            **row,
            "happened_on": row["happened_on"]
            and date.fromisoformat(row["happened_on"]),
            "happened_at": datetime.fromisoformat(row["happened_at"]),
            "updated_at": datetime.fromisoformat(row["updated_at"]),
            "amount": row["amount"] and Decimal(row["amount"]),
        }


@dlt.source(name="e2e_events", max_table_nesting=0)
def source() -> DltResource:
    return dlt.resource(
        rows(), name="events", write_disposition="replace", columns=COLUMNS
    )
