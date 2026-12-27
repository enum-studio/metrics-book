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

from google.cloud import bigquery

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


def as_json(value: object) -> str:
    """JSON that keeps its letters. Half of a surrogate pair is no text, so it goes."""
    found = json.dumps(value, default=text, ensure_ascii=False)
    return found.encode("utf-8", "replace").decode()


def text(value: object) -> str | None:
    """A value as text that DuckDB casts back to it, or shows as it is where the
    column is text there."""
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
        return as_json(value)
    return str(value)


def as_text(value: object, field: bigquery.SchemaField) -> str | None:
    """The client parses JSON, so a JSON value is written again, a string included."""
    if value is not None and field.field_type == "JSON" and field.mode != "REPEATED":
        return as_json(value)
    return text(value)


def fitting(
    rows: Iterable[Sequence[object]],
    fields: Sequence[bigquery.SchemaField],
    most: int,
    longest: int | None = None,
) -> tuple[list[list[str | None]], bool]:
    """The first `most` rows as text, as many as SAMPLE_BYTES holds, and whether
    there are more. It stops reading where it is full. `longest` cuts what is text in
    DuckDB too, for a preview, which shows no more of it."""
    result: list[list[str | None]] = []
    size = 0
    cut = [longest if duckdb_type(field) == "VARCHAR" else None for field in fields]
    for row in rows:
        record = [
            None if (cell := as_text(value, field)) is None else cell[:end]
            for value, field, end in zip(row, fields, cut, strict=True)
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
    driver: "BigQueryDriver",
    relation: ModelPreviewRelation,
    rows: int,
    longest: int | None = None,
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
        records, more = fitting(values, fields, rows, longest)
        if more and not records:
            # One row is larger than a sample may be. The table is not empty.
            return None
        return Sample(tuple(map(duckdb_type, fields)), records, more)
    except Exception:
        # One odd table must not cost the others theirs, nor the catalog its update.
        return None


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
        sample = read_sample(driver, relation, rows, CELL)
        milliseconds[key] = round((time.monotonic() - started) * 1000)
        return key, sample

    with ThreadPoolExecutor(AT_ONCE) as threads:
        return {
            key: sample
            for key, sample in threads.map(read, relations.items())
            if sample is not None
        }
