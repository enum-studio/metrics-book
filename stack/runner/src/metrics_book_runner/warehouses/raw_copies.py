"""What copy_raw finished in the build file, and what dlt would make there.

A leaf that the step that writes (raw_copy_child.py), the native child that reads and
the supervisor (raw_copy.py) share. It knows no cloud warehouse.
"""

import zlib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import duckdb
from psycopg.sql import SQL, Identifier

from metrics_book import duckdb_open
from metrics_book_runner.warehouses import native
from metrics_book_runner.warehouses.pruning import stored_schema

# The record is in the build file itself: a table and its record are committed
# together, so neither can be there without the other.
MAKE_RECORD_SCHEMA = "create schema if not exists mb_copy_raw"
MAKE_RECORDS = (
    "create table if not exists mb_copy_raw.copied (table_schema varchar, "
    "table_name varchar, source_modified varchar, row_count bigint, "
    "copied_at timestamp with time zone)"
)
FORGET_SCHEMA = "delete from mb_copy_raw.copied where table_schema = ?"
FORGET = "delete from mb_copy_raw.copied where table_schema = ? and table_name = ?"
# Built-in functions have their whole name wherever the build file is open: project code
# can leave a macro of the same name in it.
RECORD = "insert into mb_copy_raw.copied values (?, ?, ?, ?, system.main.now())"
RECORDED = (
    "select 1 from system.main.duckdb_tables() "
    "where database_name = system.main.current_database() "
    "and schema_name = 'mb_copy_raw' and table_name = 'copied'"
)
READ_RECORDS = (
    "select table_schema, table_name, source_modified, row_count, "
    "cast(copied_at as varchar) from mb_copy_raw.copied"
)
# Tables alone: reading a view would run SQL that project code wrote.
RELATIONS = (
    "select schema_name, table_name from system.main.duckdb_tables() "
    "where database_name = system.main.current_database() "
    "and system.main.list_contains(?, schema_name) order by all"
)
MADE_SCHEMA = "made"
MADE_COLUMNS = (
    "select table_name, column_name, data_type, is_nullable from duckdb_columns() "
    "where schema_name = ? order by table_name, column_index"
)

# The step that says what a cloud build started from, or why it could not start, the one
# copy_raw records before it writes, and the one that says what it did.
PREPARE_STEP = "start from served marts"
START_STEP = "start copy_raw"
RESULT_STEP = "copy_raw"
STEPS = {"prepared": PREPARE_STEP, "started": START_STEP, "copied": RESULT_STEP}
WHOLE_COPY = (
    "copied.name = %(copied)s and copied.kind = 'ops' and copied.status = 'passed' "
    "and copied.detail->>'plan' = 'false'"
)
# A row when the run was built in the cloud with no whole copy_raw since: whether the
# last copy did not finish. One that stopped, or was killed and says nothing, leaves the
# build file half replaced, also after a whole one. Both jobs hold the build lock, so
# the order of their steps is the order of their work.
OUTDATED = (
    "select exists (select 1 from run_step begun where begun.name = %(started)s "
    "and begun.kind = 'ops' and not exists (select 1 from run_step copied where "
    f"{WHOLE_COPY} and copied.id > begun.id)) "
    "from run_step built where built.run_id = %(served)s and built.name = %(prepared)s "
    "and built.kind = 'ops' and built.status = 'passed' and not exists ("
    f"select 1 from run_step copied where {WHOLE_COPY} "
    "and copied.id > built.id and not exists ("
    "select 1 from run_step begun where begun.name = %(started)s "
    "and begun.kind = 'ops' and begun.id > copied.id))"
)

type Relation = tuple[str, str]


@dataclass(frozen=True)
class Copied:
    """One table as copy_raw left it: the time the cloud warehouse last changed it
    before that, as text, and its rows."""

    modified: str
    rows: int
    at: str


@dataclass(frozen=True)
class Held:
    # The rows of each table that is there now, by schema and name.
    tables: Mapping[Relation, int]
    copied: Mapping[Relation, Copied]


@dataclass(frozen=True)
class MadeColumn:
    name: str
    kind: str
    nullable: bool


def held_in(connection: duckdb.DuckDBPyConnection, schemas: Sequence[str]) -> object:
    """The native child's answer, which read_held takes."""
    tables = []
    for relation in connection.execute(RELATIONS, [list(schemas)]).fetchall():
        query = SQL("select system.main.count(*) from {}").format(Identifier(*relation))
        counted = connection.execute(query.as_string()).fetchone()
        assert counted is not None
        tables.append([*relation, counted[0]])
    recorded = connection.execute(RECORDED).fetchone() is not None
    records = connection.execute(READ_RECORDS).fetchall() if recorded else []
    return [tables, [list(row) for row in records]]


def read_held(value: Any) -> Held:
    if not isinstance(value, list) or len(value) != 2:
        raise native.malformed(value)
    tables = {
        (schema, name): rows for schema, name, rows in rows_of(value[0], str, str, int)
    }
    copied = {
        (schema, name): Copied(modified, rows, at)
        for schema, name, modified, rows, at in rows_of(
            value[1], str, str, str, int, str
        )
    }
    return Held(tables, copied)


def made_by_dlt(schemas: Sequence[str]) -> object:
    """The native child's answer, which read_made takes. dlt makes the tables of its
    stored schemas in a database in memory, as its next load would make them in the
    build file, and DuckDB says what they are. None when it cannot."""
    from metrics_book.dlt_json import dlt

    # isort: split
    from dlt.common.exceptions import DltException

    with duckdb_open.connect(config={"enable_external_access": False}) as connection:
        # dlt's own destination: ours sets up each connection it opens, and this one
        # is open already.
        destination = dlt.destinations.duckdb(credentials=connection)
        try:
            for text in schemas:
                schema = dlt.Schema.from_dict(stored_schema(text))
                settings = destination.spec()._bind_dataset_name(MADE_SCHEMA)
                with destination.client(schema, settings) as client:
                    client.initialize_storage()
                    client.update_stored_schema()
        except (
            DltException,
            duckdb.Error,
            ImportError,
            LookupError,
            TypeError,
            ValueError,
            zlib.error,
        ):
            return None
        rows = connection.execute(MADE_COLUMNS, [MADE_SCHEMA]).fetchall()
    return [list(row) for row in rows]


def read_made(value: Any) -> dict[str, tuple[MadeColumn, ...]] | None:
    if value is None:
        return None
    made: dict[str, tuple[MadeColumn, ...]] = {}
    for table, name, kind, nullable in rows_of(value, str, str, str, bool):
        made[table] = (*made.get(table, ()), MadeColumn(name, kind, nullable))
    return made


def rows_of(value: Any, *kinds: type) -> list[list[Any]]:
    """The rows of a child's answer, each with these types, or a refusal."""
    if not isinstance(value, list) or any(
        not isinstance(row, list) or [type(item) for item in row] != list(kinds)
        for row in value
    ):
        raise native.malformed(value)
    return value
