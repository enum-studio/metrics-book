"""The rows a row preview or a column profile is made from, out of BigQuery without
a scan that BigQuery bills.

A stored table gives its first rows through `tabledata.list`, which is free. A view
has no rows of its own. One that reads a single stored table runs over that table's
first rows, in a small table that is gone after it: loading is free, and the query bills
BigQuery's least amount. The rows never go into a query's text or parameters, which
Google keeps in its job history. Any other view is read whole, and only where the
project allows an amount for it.

DuckDB makes the preview and the profile from these rows (`DuckdbWarehouse`).
"""

import base64
import json
import re
import time
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from dataclasses import dataclass
from datetime import date, datetime
from datetime import time as clock_time
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from google.api_core.exceptions import GoogleAPIError
from google.auth.exceptions import GoogleAuthError
from google.cloud import bigquery
from sqlglot import exp, parse
from sqlglot.errors import SqlglotError

from metrics_book.project.cloud_types import ALIASES, LAKE_TYPES
from metrics_book_runner.warehouses import WarehouseError, cloud_sql
from metrics_book_runner.warehouses.model_preview import (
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
# The rows of a view's source that a preview of 50 rows runs the view over.
PREVIEW_SOURCE_ROWS = 1_000
COLUMN = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,299}")
SQL_TYPES = {*LAKE_TYPES, "BIGNUMERIC"}
FAILURES = (
    GoogleAPIError,
    GoogleAuthError,
    SqlglotError,
    WarehouseError,
    OSError,
    ValueError,
)


@dataclass(frozen=True)
class Home:
    """The dataset of the core's own that a sample's short-lived table is made in."""

    dataset: str
    location: str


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


def sql_type(field: bigquery.SchemaField) -> str | None:
    """The column's type without its sizes, or None for one no parameter carries."""
    name = ALIASES.get(field.field_type, field.field_type)
    known = name in SQL_TYPES and field.mode != "REPEATED"
    return name if known and COLUMN.fullmatch(field.name) else None


def duckdb_type(field: bigquery.SchemaField) -> str:
    """What the column is in DuckDB, as the copy of a mart has it. A type DuckDB
    cannot read is text."""
    from metrics_book_runner.warehouses.bigquery import kept_column

    if field.mode == "REPEATED":
        return "VARCHAR"
    return kept_column("", field).lake or "VARCHAR"


def only_source(query: exp.Query, project: str) -> exp.Table | None:
    """The one stored relation a query names, which it names once. None for a query of
    several, or of one in another project."""
    named = [
        table
        for table in query.find_all(exp.Table)
        # A name with no dataset is one of the query's own `with` parts.
        if table.db or not isinstance(table.this, exp.Identifier)
    ]
    if len(named) != 1:
        return None
    (table,) = named
    plain = {"this", "db", "catalog", "alias"}
    if (
        not isinstance(table.this, exp.Identifier)
        or table.catalog != project
        or any(value for key, value in table.args.items() if key not in plain)
    ):
        return None
    return table


def right_on_a_part(query: exp.Query) -> bool:
    """Whether the query's rows over a part of its table are rows it can have. A sum or
    a count over a part is a wrong number; the first row of each key is still a row."""
    return not any(
        isinstance(part, (exp.AggFunc, exp.Group, exp.Anonymous, exp.AnonymousAggFunc))
        or (isinstance(part, exp.Window) and not isinstance(part.this, exp.RowNumber))
        for part in query.walk()
    )


def source_columns(
    query: exp.Query, fields: Sequence[bigquery.SchemaField]
) -> tuple[bigquery.SchemaField, ...]:
    """The columns of the source that the query can name, of the types a parameter
    carries. A query of one it lacks is refused by BigQuery."""
    every = query.find(exp.Star) is not None
    names = {part.name.casefold() for part in query.find_all(exp.Identifier)}
    return tuple(
        field
        for field in fields
        if sql_type(field) is not None and (every or field.name.casefold() in names)
    )


def typed_rows(relation: str, fields: Sequence[bigquery.SchemaField]) -> exp.Query:
    """The rows of a table of text columns c0, c1 and on, as the columns they were."""
    columns = []
    for index, field in enumerate(fields):
        value = f"c{index}"
        kind = sql_type(field)
        if kind == "JSON":
            value = f"parse_json({value})"
        elif kind == "BYTES":
            value = f"from_base64({value})"
        elif kind != "STRING":
            value = f"cast({value} as {kind})"
        columns.append(f"{value} as `{field.name}`")
    (query,) = parse(f"select {', '.join(columns)} from {relation}", dialect="bigquery")
    assert isinstance(query, exp.Query)
    return query


def view_over_rows(
    view: str,
    project: str,
    driver: "BigQueryDriver",
    selected: str,
    rows: int,
    source_rows: int,
    home: Home,
) -> tuple[list[tuple[Any, ...]], bool] | None:
    """The view's rows over the first rows of the one table it reads, and whether the
    table has more. None where that cannot answer for the view."""
    statements = parse(view, dialect="bigquery")
    if len(statements) != 1 or not isinstance(query := statements[0], exp.Query):
        return None
    if (table := only_source(query, project)) is None:
        return None
    source = driver.relation(table.db, table.name)
    if source is None or source.table_type != "TABLE":
        return None
    fields = source_columns(query, source.schema)
    if not fields:
        return None
    names = [field.name for field in fields]
    records, more = fitting(
        driver.first_rows(source, names, source_rows + 1), fields, source_rows
    )
    if more and not right_on_a_part(query):
        return None
    alias = exp.to_identifier(table.alias or table.name, quoted=True)
    with driver.text_table(home.dataset, home.location, len(fields), records) as name:
        rows_of = typed_rows(cloud_sql.bigquery_relation(home.dataset, name), fields)
        table.replace(exp.Subquery(this=rows_of, alias=exp.TableAlias(this=alias)))
        sql = query.sql(dialect="bigquery", comments=False)
        return driver.query(
            f"select {selected} from ({sql}) limit {rows + 1}",
            # BigQuery refuses the query if it would read another table after all.
            most_bytes=cloud_sql.LEAST_BILLED_BYTES,
        ), more


def whole_relation(
    relation: str, driver: "BigQueryDriver", selected: str, rows: int, allowed: int
) -> list[tuple[Any, ...]] | None:
    """The rows of a view BigQuery has to read whole, if that bills what is allowed."""
    sql = f"select {selected} from {relation} limit {rows + 1}"
    # A dry run is free.
    read, tables = driver.dry_run(sql)
    bills = max(
        cloud_sql.billed_bytes(read),
        cloud_sql.LEAST_BILLED_BYTES * max(len(tables), 1),
    )
    return driver.query(sql, most_bytes=bills) if bills <= allowed else None


def read_sample(
    driver: "BigQueryDriver",
    project: str,
    relation: ModelPreviewRelation,
    rows: int,
    *,
    source_rows: int,
    allowed_bytes: int | None,
    home: Home | None,
) -> Sample | None:
    """The first rows of the relation's approved columns. None where it has no sample:
    an error's message can quote a value, so none is passed on."""
    try:
        found = driver.relation(relation.schema, relation.alias)
        if found is None:
            return None
        by_name = {field.name: field for field in found.schema}
        if any(name not in by_name for name in relation.columns):
            return None
        fields = [by_name[name] for name in relation.columns]
        selected = ", ".join(f"`{name}`" for name in relation.columns)
        part = False
        values: Iterable[Sequence[object]] | None = None
        if found.table_type == "TABLE":
            values = driver.first_rows(found, relation.columns, rows + 1)
        elif relation.raw or found.table_type not in ("VIEW", "MATERIALIZED_VIEW"):
            return None
        elif found.table_type == "VIEW" and found.view_query and home is not None:
            with suppress(*FAILURES):
                over = view_over_rows(
                    found.view_query,
                    project,
                    driver,
                    selected,
                    rows,
                    source_rows,
                    home,
                )
                if over is not None:
                    values, part = over
        if values is None and allowed_bytes is not None:
            name = cloud_sql.bigquery_relation(relation.schema, relation.alias)
            values = whole_relation(name, driver, selected, rows, allowed_bytes)
        if values is None:
            return None
        records, more = fitting(values, fields, rows)
        return Sample(tuple(map(duckdb_type, fields)), records, more or part)
    except FAILURES:
        return None


def read_samples(
    driver: "BigQueryDriver",
    project: str,
    relations: Mapping[str, ModelPreviewRelation],
    rows: int,
    *,
    allowed_bytes: int | None,
    home: Home | None,
    milliseconds: dict[str, int],
) -> dict[str, Sample]:
    """The samples of the relations that gave one within SAMPLES_SECONDS."""
    ends = time.monotonic() + SAMPLES_SECONDS

    def read(item: tuple[str, ModelPreviewRelation]) -> tuple[str, Sample | None]:
        key, relation = item
        started = time.monotonic()
        if started >= ends:
            return key, None
        sample = read_sample(
            driver,
            project,
            relation,
            rows,
            source_rows=PREVIEW_SOURCE_ROWS,
            allowed_bytes=allowed_bytes,
            home=home,
        )
        milliseconds[key] = round((time.monotonic() - started) * 1000)
        return key, sample

    with ThreadPoolExecutor(AT_ONCE) as threads:
        return {
            key: sample
            for key, sample in threads.map(read, relations.items())
            if sample is not None
        }
