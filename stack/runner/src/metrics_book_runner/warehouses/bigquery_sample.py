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
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from copy import copy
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
class Allowance:
    """The most one preview or profile may bill, and what takes it from the day's
    limit, or refuses."""

    bytes: int
    take: Callable[[int], None]


NOTHING_ALLOWED = Allowance(0, lambda amount: None)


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
    """The client parses JSON, so a JSON value is written again, a string included.
    A STRUCT where the column is none is a whole row, with columns nobody approved."""
    parts = value if isinstance(value, list) else [value]
    if field.field_type != "JSON" and any(isinstance(part, dict) for part in parts):
        raise ValueError("unexpected STRUCT")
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


def is_one(clause: exp.Expression | None, number: exp.Expression | str) -> bool:
    """Whether a filter asks that a row number is 1, and nothing else."""
    test = clause.this.unnest() if clause is not None else None
    if not isinstance(test, exp.EQ):
        return False
    for value, other in ((test.this, test.expression), (test.expression, test.this)):
        if isinstance(other, exp.Literal) and not other.is_string and other.name == "1":
            if isinstance(number, str):
                return isinstance(value, exp.Column) and (
                    value.name.casefold() == number and not value.table
                )
            return value is number
    return False


def steps(query: exp.Query) -> list[exp.Select]:
    """The selects of a query that reads one table, the outermost first."""
    parts = {part.alias.casefold(): part.this for part in query.find_all(exp.CTE)}
    found: list[exp.Select] = []
    step: object = query
    while isinstance(step, exp.Select) and step not in found:
        found.append(step)
        source = step.find(exp.From)
        inner = source.this if source is not None else None
        if isinstance(inner, exp.Table) and not inner.db:
            step = parts.get(inner.name.casefold())
        else:
            step = inner.this if isinstance(inner, exp.Subquery) else None
    return found


def keeps_the_first(query: exp.Query, number: exp.Window) -> bool:
    """Whether a row number only keeps the first row of each key, and no filter comes
    after it: a key whose newest row is a deleted one has no row in the whole view, and
    a part of the table can hold an older row of it that passes."""
    chain = steps(query)
    at = next((n for n, step in enumerate(chain) if step is number.parent_select), None)
    # With no key it is the first row of all, a top one.
    keys = number.args.get("partition_by") or ()
    if at is None or not any(key.find(exp.Column) for key in keys):
        return False
    filters = [
        step.args[kind]
        for step in chain[:at]
        for kind in ("where", "qualify")
        if step.args.get(kind) is not None
    ]
    if (own := chain[at].args.get("qualify")) is not None:
        filters.append(own)
    if len(filters) != 1:
        return False
    if is_one(filters[0], number):
        return True
    if (
        not isinstance(number.parent, exp.Alias)
        or number.parent.parent is not chain[at]
    ):
        return False
    name = number.parent.alias.casefold()
    # Nothing else in the query may have the number's name: a column of the table or a
    # field of a STRUCT would be the one that is asked to be 1.
    return is_one(filters[0], name) and all(
        part.parent is number.parent
        or (isinstance(part.parent, exp.Column) and not part.parent.table)
        for part in query.find_all(exp.Identifier)
        if part.name.casefold() == name
    )


def right_on_a_part(query: exp.Query) -> bool:
    """Whether each row the query gives over a part of its table is one it could give
    over the whole. It says yes to what staging models do, and to nothing else: pick,
    rename and change columns, filter by a row's own values, and as the last filter
    keep the first row of each key, which can be an older one than the whole table has.
    A sum, a rank, a top ten or a look for another row is wrong on a part."""
    seen: set[str] = set()
    numbers: list[exp.Window] = []
    for part in query.walk():
        if isinstance(
            part,
            (
                exp.AggFunc,
                exp.Anonymous,
                exp.AnonymousAggFunc,
                exp.Fetch,
                exp.Group,
                exp.Join,
                exp.Lateral,
                exp.Limit,
                exp.Offset,
                # It drops the rows that are NULL, as a filter does.
                exp.Pivot,
                exp.SetOperation,
            ),
        ):
            return False
        if (
            isinstance(part, exp.Select)
            and part is not query
            and not isinstance(part.parent, exp.CTE)
            and not (
                isinstance(part.parent, exp.Subquery)
                and isinstance(part.parent.parent, exp.From)
            )
        ):
            return False
        # A `with` part that is read twice is joined to itself or looked up in. One
        # named after the stored table, which has a dataset, is no second read of it.
        if isinstance(part, exp.Table) and not part.db:
            name = part.name.casefold()
            if name in seen:
                return False
            seen.add(name)
        if isinstance(part, exp.Window):
            if not isinstance(part.this, exp.RowNumber):
                return False
            numbers.append(part)
    return not numbers or (len(numbers) == 1 and keeps_the_first(query, numbers[0]))


def names_a_whole_row(query: exp.Query, columns: Iterable[str]) -> bool:
    """Whether a table's name stands as a value, as in `to_json_string(orders)`: the
    sample does not have every column of the row. A column of that name goes first,
    where the select reads one."""
    names = {
        part.alias_or_name.casefold()
        for part in query.find_all(exp.Table, exp.CTE, exp.Subquery)
    }
    reads: dict[int, set[str]] = {}
    known = {column.casefold() for column in columns}
    for step in reversed(steps(query)):
        reads[id(step)] = known
        known = passed_on(step, known)
    return query.find(exp.TableColumn) is not None or any(
        not column.table
        and (name := column.name.casefold()) in names
        and name not in reads.get(id(column.parent_select), ())
        for column in query.find_all(exp.Column)
    )


def passed_on(step: exp.Select, known: set[str]) -> set[str]:
    """The names of the columns a select gives, of those it reads."""
    found: set[str] = set()
    source = step.find(exp.From)
    name = source.this.alias_or_name.casefold() if source is not None else ""
    for value in step.expressions:
        if value.is_star:
            if isinstance(value, exp.Column) and value.table.casefold() != name:
                # The fields of a STRUCT.
                continue
            star = value.find(exp.Star)
            dropped = {each.name.casefold() for each in star.args.get("except_") or ()}
            found |= known - dropped
        else:
            found.add(value.alias_or_name.casefold())
    return found


def source_columns(
    query: exp.Query, fields: Sequence[bigquery.SchemaField]
) -> tuple[bigquery.SchemaField, ...]:
    """The columns of the source that the query can name, of the types a parameter
    carries. A query of one it lacks is refused by BigQuery. One that BigQuery itself
    guards is left out: the guard would not go along to the copy."""
    every = query.find(exp.Star) is not None
    names = {part.name.casefold() for part in query.find_all(exp.Identifier)}
    return tuple(
        field
        for field in fields
        if sql_type(field) is not None
        and field.policy_tags is None
        and "dataPolicies" not in field.to_api_repr()
        and (every or field.name.casefold() in names)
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
    names = [field.name for field in fields]
    # Only the columns that are copied: over the copy, the name of one that is left out
    # stands for the row.
    if not fields or names_a_whole_row(query, names):
        return None
    records, more = fitting(
        driver.first_rows(source, names, source_rows + 1), fields, source_rows
    )
    if more and not (records and right_on_a_part(query)):
        return None
    alias = exp.to_identifier(table.alias or table.name, quoted=True)
    with driver.text_table(home.dataset, home.location, len(fields), records) as name:
        rows_of = typed_rows(cloud_sql.bigquery_relation(home.dataset, name), fields)
        table.replace(exp.Subquery(this=rows_of, alias=exp.TableAlias(this=alias)))
        sql = query.sql(dialect="bigquery", comments=False)
        found = driver.query(
            f"select {selected} from ({sql}) limit {rows + 1}",
            # BigQuery refuses the query if it would read another table after all.
            most_bytes=cloud_sql.LEAST_BILLED_BYTES,
        )
    # None of the first rows passed its filter, which says nothing of the others.
    return None if more and not found else (found, more)


def is_proven(found: bigquery.Table | None, digest: str | None) -> bool:
    """Whether BigQuery holds the view whose SQL the catalog proved."""
    return (
        found is not None
        and found.table_type == "VIEW"
        and bool(digest)
        and cloud_sql.definition_digest(found.view_query, "bigquery") == digest
    )


def views_are_proven(driver: "BigQueryDriver", relation: ModelPreviewRelation) -> bool:
    """The same of every view BigQuery runs to answer for this one. What the project
    now makes a table must be one, and not the view it was before."""
    for name, digest in relation.views.items():
        found = driver.relation(*name.split(".", 1))
        stored = found is not None and found.table_type == "TABLE"
        if not (is_proven(found, digest) if digest else stored):
            return False
    return True


def whole_view(
    relation: str,
    driver: "BigQueryDriver",
    selected: str,
    rows: int,
    allowance: Allowance,
) -> list[tuple[Any, ...]] | None:
    """The rows of a view BigQuery has to read whole, if that bills what is allowed."""
    sql = f"select {selected} from {relation} limit {rows + 1}"
    # A dry run is free. BigQuery bills each table for at least its least amount.
    read, tables = driver.dry_run(sql)
    bills = cloud_sql.billed_bytes(read) + cloud_sql.LEAST_BILLED_BYTES * max(
        len(tables), 1
    )
    if bills > allowance.bytes:
        return None
    allowance.take(bills)
    paid = copy(driver)
    # Taken from the day's profiling limit above, which counts to the day's too.
    paid.admit_query = None
    return paid.query(sql, most_bytes=bills)


def read_sample(
    driver: "BigQueryDriver",
    project: str,
    relation: ModelPreviewRelation,
    rows: int,
    *,
    source_rows: int,
    allowance: Allowance,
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
        # Its fields can be hidden or tagged one by one, and the whole value holds them.
        if any(field.field_type in ("RECORD", "STRUCT") for field in fields):
            return None
        selected = ", ".join(f"`{name}`" for name in relation.columns)
        part = False
        values: Iterable[Sequence[object]] | None = None
        if found.table_type == "TABLE":
            values = driver.first_rows(found, relation.columns, rows + 1)
        elif relation.raw or not is_proven(
            found, relation.views.get(f"{relation.schema}.{relation.alias}")
        ):
            return None
        elif home is not None:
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
        if values is None and allowance.bytes and views_are_proven(driver, relation):
            name = cloud_sql.bigquery_relation(relation.schema, relation.alias)
            values = whole_view(name, driver, selected, rows, allowance)
        if values is None:
            return None
        records, more = fitting(values, fields, rows)
        if more and not records:
            # One row is larger than a sample may be. The relation is not empty.
            return None
        return Sample(tuple(map(duckdb_type, fields)), records, more or part)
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
    project: str,
    relations: Mapping[str, ModelPreviewRelation],
    rows: int,
    *,
    allowance: Allowance,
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
            allowance=allowance,
            home=home,
        )
        milliseconds[key] = round((time.monotonic() - started) * 1000)
        return key, None if sample is None else shown(sample)

    with ThreadPoolExecutor(AT_ONCE) as threads:
        return {
            key: sample
            for key, sample in threads.map(read, relations.items())
            if sample is not None
        }
