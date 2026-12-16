import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
from collections.abc import Collection, Iterator, Mapping, Sequence
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import dlt
from dlt.common.data_types import TDataType
from dlt.common.schema.typing import TTableSchemaColumns
from dlt.extract import DltSource

from metrics_book.project.writes import read_writes


class RecordPublishInvariantError(ValueError):
    code = "records.publish_invariant"

    def __init__(self, field: str) -> None:
        self.field = field
        super().__init__(
            f"{self.code}: database record validator must enforce "
            f"{field}'s decimal precision"
        )


def published_types(root: Path) -> dict[str, list[dict[str, Any]]]:
    return {
        definition.name: definition.document["fields"]
        for definition in read_writes(root, "records")
        if definition.document.get("publish", False)
    }


def published_period_types(root: Path) -> frozenset[str]:
    return frozenset(
        definition.name
        for definition in read_writes(root, "records")
        if definition.document.get("publish", False)
        and definition.document.get("attach", {}).get("date") == "period"
    )


def record_columns(
    fields: Sequence[Mapping[str, Any]], *, period: bool = False
) -> TTableSchemaColumns:
    columns: TTableSchemaColumns = {
        "_record_id": {"data_type": "text", "primary_key": True},
        "_entity_key": {"data_type": "text"},
        "_author": {"data_type": "text"},
        "_created_at": {"data_type": "timestamp"},
        "_updated_at": {"data_type": "timestamp"},
    }
    if period:
        columns.update(
            {
                "_attach_metric": {"data_type": "text"},
                "_period_start": {"data_type": "date"},
                "_period_end": {"data_type": "date"},
                "_grain": {"data_type": "text"},
                "_split_dimension": {"data_type": "text"},
                "_split_value": {"data_type": "text"},
            }
        )
    kinds: dict[str, TDataType] = {"number": "decimal", "date": "date", "bool": "bool"}
    for field in fields:
        columns[field["name"]] = {"data_type": kinds.get(field["type"], "text")}
        if field["type"] == "number":
            columns[field["name"]].update({"precision": 38, "scale": field["scale"]})
    return columns


def record_row(
    row: Mapping[str, Any], fields: Sequence[Mapping[str, Any]], *, period: bool = False
) -> dict[str, Any]:
    result = {
        "_record_id": str(row["id"]),
        "_entity_key": row["entity_key"],
        "_author": row["author"],
        "_created_at": datetime.fromisoformat(str(row["created_at"])),
        "_updated_at": datetime.fromisoformat(str(row["updated_at"])),
    }
    if period:
        result.update(
            {
                "_attach_metric": row["attach_metric"],
                "_period_start": date.fromisoformat(str(row["period_start"])),
                "_period_end": date.fromisoformat(str(row["period_end"])),
                "_grain": row["grain"],
                "_split_dimension": row["split_dimension"],
                "_split_value": row["split_value"],
            }
        )
    for field in fields:
        value = row["fields"].get(field["name"])
        if value is not None:
            if field["type"] == "number":
                value = Decimal(str(value))
                exponent = value.as_tuple().exponent
                scale = field["scale"]
                if not (
                    isinstance(exponent, int)
                    and (value.is_zero() or value.adjusted() < 38 - scale)
                    and (
                        exponent >= -scale
                        or not any(value.as_tuple().digits[exponent + scale :])
                    )
                ):
                    raise RecordPublishInvariantError(field["name"])
            elif field["type"] == "date":
                value = date.fromisoformat(value)
        result[field["name"]] = value
    return result


def record_source(
    root: Path,
    definitions: Mapping[str, list[dict[str, Any]]],
    *,
    period_types: Collection[str] = (),
) -> DltSource:
    def rows(name: str, fields: list[dict[str, Any]]) -> Iterator[Any]:
        empty = True
        with (root / f"{name}.jsonl").open() as stream:
            for line in stream:
                empty = False
                yield record_row(
                    json.loads(line, parse_float=Decimal),
                    fields,
                    period=name in period_types,
                )
        if empty:
            # dlt materializes a new empty type too, so dbt can always join it.
            # An empty JSONL file has no columns, and a warehouse that reads it
            # gets one named json. Extraction hints override pipeline.run's
            # format, as in the template's sample_ecommerce pipeline.
            yield dlt.mark.with_hints(
                dlt.mark.materialize_table_schema(),
                dlt.mark.make_hints(file_format="insert_values"),
            )

    resources = [
        dlt.resource(
            rows(name, fields),
            name=name,
            write_disposition="replace",
            # Empty JSONL has no field names for a destination to infer. A
            # preferred writer keeps the declared schema even with no rows.
            file_format="preferred",
            columns=record_columns(fields, period=name in period_types),
        )
        for name, fields in definitions.items()
    ]
    return dlt.source(lambda: resources, name="records")()
