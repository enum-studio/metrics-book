"""The rows a row preview or a column profile is made from, out of BigQuery without
a query, so without a bill.

A stored table gives its first rows through `tabledata.list`, which is free. A view has
no rows of its own, and BigQuery would have to run it: it gives no sample.

DuckDB makes the preview and the profile from these rows (`DuckdbWarehouse`).
"""

import base64
import json
import time
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from datetime import time as clock_time
from decimal import Decimal
from typing import TYPE_CHECKING

from google.api_core.exceptions import GoogleAPIError
from google.auth.exceptions import GoogleAuthError
from google.cloud import bigquery

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.model_preview import (
    CELL,
    SAMPLE_BYTES,
    ModelPreviewRelation,
    Sample,
)

if TYPE_CHECKING:
    from metrics_book_runner.warehouses.bigquery import BigQueryDriver

# What one request of a sample may take. The driver's own deadline allows a slow model.
REQUEST_SECONDS = 30
# How long the samples of a project may take together, while the build lock is held.
SAMPLES_SECONDS = 120
AT_ONCE = 8
FAILURES = (
    GoogleAPIError,
    GoogleAuthError,
    WarehouseError,
    OSError,
    ValueError,
)


def text(value: object) -> str | None:
    """A value as text that both BigQuery and DuckDB cast back to it."""
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, (datetime, date, clock_time)):
        return value.isoformat()
    if isinstance(value, bytes):
        return base64.b64encode(value).decode()
    if isinstance(value, (dict, list)):
        return json.dumps(value, default=text)
    return str(value)


def as_text(value: object, field: bigquery.SchemaField) -> str | None:
    """The client parses JSON, so a JSON value is written again, a string included."""
    if value is not None and field.field_type == "JSON" and field.mode != "REPEATED":
        return json.dumps(value)
    return text(value)


def fitting(
    rows: Iterable[Sequence[object]], fields: Sequence[bigquery.SchemaField], most: int
) -> tuple[list[list[str | None]], bool]:
    """The first `most` rows as text, as many as SAMPLE_BYTES holds, and whether
    there are more. It stops reading where it is full."""
    result: list[list[str | None]] = []
    size = 0
    for row in rows:
        record = [
            as_text(value, field) for value, field in zip(row, fields, strict=True)
        ]
        size += len(json.dumps(record)) + 2
        if len(result) == most or size > SAMPLE_BYTES:
            return result, True
        result.append(record)
    return result, False


def duckdb_type(field: bigquery.SchemaField) -> str:
    """What the column is in DuckDB, as the copy of a mart has it. A type DuckDB
    cannot read is text."""
    from metrics_book_runner.warehouses.bigquery import kept_column

    if field.mode == "REPEATED":
        return "VARCHAR"
    return kept_column("", field).lake or "VARCHAR"


def is_open(field: bigquery.SchemaField) -> bool:
    """Whether the column may be shown once the catalog approved it. The fields of a
    STRUCT can be hidden or tagged one by one, and the whole value holds them. A column
    that BigQuery itself guards is not for everyone who reads the catalog."""
    return (
        field.field_type not in ("RECORD", "STRUCT")
        and field.policy_tags is None
        and "dataPolicies" not in field.to_api_repr()
    )


def read_sample(
    driver: "BigQueryDriver", relation: ModelPreviewRelation, rows: int
) -> Sample | None:
    """The first rows of the approved columns of a stored table. None where it has no
    sample: an error's message can quote a value, so none is passed on."""
    try:
        found = driver.table(relation.schema, relation.alias)
        if found is None:
            return None
        by_name = {field.name: field for field in found.schema}
        if any(name not in by_name for name in relation.columns):
            return None
        fields = [by_name[name] for name in relation.columns]
        if not all(map(is_open, fields)):
            return None
        values = driver.first_rows(found, relation.columns, rows + 1)
        records, more = fitting(values, fields, rows)
        if more and not records:
            # One row is larger than a sample may be. The table is not empty.
            return None
        return Sample(tuple(map(duckdb_type, fields)), records, more)
    except FAILURES:
        return None


def shown(sample: Sample) -> Sample:
    """The sample with no more text of a cell than a preview shows."""
    rows = [
        [
            cell[:CELL] if cell is not None and kind == "VARCHAR" else cell
            for cell, kind in zip(row, sample.types, strict=True)
        ]
        for row in sample.rows
    ]
    return Sample(sample.types, rows, sample.more)


def read_samples(
    driver: "BigQueryDriver",
    relations: Mapping[str, ModelPreviewRelation],
    rows: int,
    milliseconds: dict[str, int],
) -> dict[str, Sample]:
    """The samples of the relations that gave one within SAMPLES_SECONDS."""
    ends = time.monotonic() + SAMPLES_SECONDS

    def read(item: tuple[str, ModelPreviewRelation]) -> tuple[str, Sample | None]:
        key, relation = item
        started = time.monotonic()
        if started >= ends:
            return key, None
        sample = read_sample(driver, relation, rows)
        milliseconds[key] = round((time.monotonic() - started) * 1000)
        return key, None if sample is None else shown(sample)

    with ThreadPoolExecutor(AT_ONCE) as threads:
        return {
            key: sample
            for key, sample in threads.map(read, relations.items())
            if sample is not None
        }
