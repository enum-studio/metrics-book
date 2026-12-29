"""A column counts as traced only when two readings of its SQL agree on where its value
comes from. The queries here run in DuckDB, so what an output really holds is known:
none of these that holds the email may be traced past it."""

from typing import Any

import duckdb
import pytest

from metrics_book import column_lineage
from metrics_book.column_lineage import (
    CompiledModel,
    ModelTrace,
    column_edges,
    trace_model,
)
from metrics_book.sql_words import CORE_RESERVED

C = "db.raw.customers"
# Orders whose note is an email too.
P2 = "(select id, note as email, place from db.raw.orders)"
P = "db.raw.orders"
N = "db.raw.notes"
EMAIL = "a@example.com"
SCHEMA = {
    C: {
        "id": "bigint",
        "email": "varchar",
        "s": "struct(id bigint)",
        "j": "json",
    },
    P: {"id": "bigint", "note": "varchar", "place": "varchar"},
}
BIGQUERY = {
    C: {"id": "int64", "email": "string", "s": "struct<id int64>", "j": "string"},
    P: {"id": "int64", "note": "string", "place": "string"},
}


@pytest.fixture(scope="module")
def warehouse() -> duckdb.DuckDBPyConnection:
    database = duckdb.connect()
    database.execute("attach ':memory:' as db; create schema db.raw")
    database.execute(
        f"create table {C} as select 1 as id, '{EMAIL}' as email,"
        " {'id': 1} as s, '{}'::json as j"
    )
    database.execute(f"create table {P} as select 1 as id, 'n' as note, 'p' as place")
    return database


def traced(sql: str, dialect: str = "duckdb", **known: Any) -> ModelTrace:
    schema = known.pop("schema", SCHEMA)
    return trace_model(CompiledModel("dim", "", sql, ["r"]), schema, dialect, **known)


def read_by_r(trace: ModelTrace) -> set[str] | None:
    """The columns r reads, or None when it is not traced."""
    if any(each.column == "r" for each in trace.unresolved):
        return None
    return {edge.parent_column for edge in trace.edges if edge.column == "r"}


# sqlglot names each of these id, and DuckDB does not.
UNNAMED = [
    "cast(id as varchar)",
    "'id'",
    "s['id']",
]
HOLDS_THE_EMAIL = [
    # An inner item without an alias has no name to read, so its query's is read.
    *(
        f"with id as (select email, {item} from {C}) select id as r from id"
        for item in UNNAMED
    ),
    # Nor does it hide the column that does have the name.
    f"select id as r from (select cast(id as varchar), email as id from {C})",
    f"select id as r from (select 'id', email as id from {C})",
    f"select k as r from (select id as i, i, email as k, k from {C})",
    f"select id as r from (select id as k, k, email as id from {C})",
    f"select (select max(id) from (select cast(id as varchar) from {C}) as a) as r"
    f" from (select email as id from {C}) as b",
    f"select email as r from (select 'x' as email) natural right join"
    f" (select ((email)) from {C}) as a",
    f"with _col_1 as (select email, max(id) from {C} group by 1)"
    " select _col_1 as r from _col_1",
    # A pivot makes columns, uses others up, and has two names to be read by.
    f"select id as r from (select id, email from {C}) as a"
    " pivot (max(email) for id in (1)) as id",
    f"select email as r from (select email, 'x' as k from {C})"
    " unpivot (email for n in (k))",
    f"select s.email as r from (select id, k, {{'email': email}} as s from"
    f" (select id, id as k, email from {C})) as a pivot (max(id) for k in (1)) as s",
    f"select (select max(k) from (select id, 'x' as k from {C}) as a"
    f" pivot (max(id) for k in ('x' as y)) as b) as r"
    f" from (select email as k from {C}) as d",
    # A * that changes a join's key, or stands beside an item of a name it brings.
    f"select id as r from (select * replace (a.email as id)"
    f" from (select id, email from {C}) as a"
    f" left join (select id from {C}) as b using (id))",
    f"select k as r from (select *, (select id from {C}) as k"
    f" from (select email as k, id as k from {C}))",
    # The new name of a renamed column is an alias a later item can read.
    f"select r from (select * rename (email as p), p as r from {C}) as a",
    # A subquery whose relation is called as one around it, and lacks the column.
    f"select (select email from (select 1 as k) as a) as r from {C} as a",
    f"with a as (select id as k from {C}) select (select email from a) as r"
    f" from {C} as a",
    # A query in from reads the relations written before it.
    f"select b.r from (select email as k from {C}) as a, (select k as r from {P}) as b",
    f"select b.r from {C} as a, (select a.email as r from {P}) as b",
    # An item such as s.k is no name a later item can read.
    f"select (select max(r) from (select s.k, k as r from"
    f" (select {{'k': 1}} as s))) as r from (select email as k from {C}) as a",
    # A struct column of the query itself comes before a relation around it.
    f"with s as (select id as email from {C}) select (select max(s.email) from"
    f" (select {{'email': email}} as s from {C}) as a) as r from s",
    # DuckDB calls the second id id_1, and the next one id_1_1.
    f"select id_1_1 as r from (select 1 as id, 2 as id, email as id_1, 3 as id_1_1"
    f" from {C})",
    f"select id_1 as r from (select id, email as id, id as id_1 from {C})",
    # A struct unnests into a column for each of its fields.
    f"select k as r from (select unnest({{'k': email}}) as q, id as k from {C})",
    f"select k as r from (select unnest([{{'k': email}}], recursive := true) as q,"
    f" id as k from {C})",
    # The third id is no part of the join that merges the first two.
    f"select id_1 as r from (select * from (select id, s from {C}) as a"
    f" join (select id, j as k from {C}) as b using (id)"
    f" join (select j as k, email as id, id as id_1 from {C}) as c using (k))",
    # A semi join of a table with itself takes its name away.
    f"select (select max(id) from {P} semi join {P} on true) as r"
    f" from (select email as id from {C}) as o",
    # The name DuckDB gives a query in from that has none.
    "select unnamed_subquery.b as r"
    f" from (select id as unnamed_subquery, email as b from {C})",
    # The second email is email_1 to every query further out, and only to those.
    *(
        f"with j as (select * from {P2} join {C} using (id)) {read}"
        for read in (
            "select place as email_1, email_1 as r from j",
            "select email_1 as r from (select * exclude (email), place as email_1"
            " from j)",
            "select email_1 as r from (select j.* rename (email as mail),"
            " place as email_1 from j)",
        )
    ),
    # A relation called as the clock is, and a column that keeps that name.
    f"select current_date as r from {C} as current_date",
    f"with s as (select id, email as current_date from {C}),"
    " x as (select id, current_date from s) select current_date as r from x",
    # An output whose name only the warehouse knows, beside an alias of that name.
    f"with x as (select id, #2 from {C}) select 'n' as email, email as r from x",
    f"with x as (select +id, email from {C}) select email as id, id as r from x",
    f"with s as (select array_agg(email order by all) as r, 1 as r_1 from {C})"
    " select r_1 as r from s",
    # The email comes in with the second round and is in x with the third.
    f"with recursive w as (select null::varchar as x, null::varchar as y, 1 as n"
    f" union all select w.y, c.email, n + 1 from w, {C} as c where n < 3)"
    " select max(x) as r from w",
]


@pytest.mark.parametrize(
    "sql",
    [
        *HOLDS_THE_EMAIL,
        # The same as the second half of a union, in a scalar subquery.
        *(
            f"select 'x' as r union all select (select max(r::varchar) from ({sql}))"
            for sql in HOLDS_THE_EMAIL[:4]
        ),
    ],
)
def test_a_column_that_holds_the_email_is_never_traced_past_it(
    sql: str, warehouse: duckdb.DuckDBPyConnection
) -> None:
    read = read_by_r(traced(sql))

    assert EMAIL in str(warehouse.execute(sql).fetchall())
    assert read is None or "email" in read


# Names sqlglot reads as a type, a function or the clock.
EMAILS = (
    f"(select id, email, {{'email': email}} as object, {{'list': [email]}} as emails,"
    f" to_json({{'email': email}}) as json, [email] as text, email as current_date"
    f" from {C}) as t"
)


@pytest.mark.parametrize(
    "item",
    [
        "json['email']",
        "lower(object['email'])",
        "text[1]",
        "emails.list[1]",
        "t.emails.list[1]",
        "current_date",
        "current_date || ''",
    ],
)
def test_a_column_the_parser_loses_leaves_the_query_untraced(
    item: str, warehouse: duckdb.DuckDBPyConnection
) -> None:
    sql = f"select {item} as r, id from {EMAILS}"

    assert EMAIL in str(warehouse.execute(sql).fetchall())
    assert read_by_r(traced(sql)) is None


@pytest.mark.parametrize(
    ("sql", "columns"),
    [
        (f"select current_date as r from {P}", None),
        (f"select current_date() as r from {P}", set()),
        (f"select place as r from {P} where current_date > '2026-01-01'", {"place"}),
    ],
)
def test_current_date_may_be_an_undeclared_column_only_for_who_reads_it(
    sql: str, columns: set[str] | None
) -> None:
    assert read_by_r(traced(sql, partial=[P])) == columns


def test_the_reserved_words_are_those_the_warehouse_never_reads_as_a_column(
    warehouse: duckdb.DuckDBPyConnection,
) -> None:
    listed = warehouse.execute(
        "select distinct lower(keyword_name) from duckdb_keywords()"
        " where keyword_category in ('reserved', 'type_function')"
    ).fetchall()

    def read(word: str) -> bool:
        try:
            held = warehouse.execute(f"select {word} from (select 'x' as \"{word}\")")
        except duckdb.Error:
            return False
        return held.fetchall() == [("x",)]

    assert {word for (word,) in listed if not read(word)} == CORE_RESERVED


@pytest.mark.parametrize(
    "item",
    [
        "id + interval 1 day",
        "id + interval (id) day",
        "id::timestamp with time zone",
        "id at time zone 'utc'",
        "cast(id as double precision)",
        "date '2026-01-01' + id",
        "extract(year from id)",
        "sum(id) over (order by id rows between unbounded preceding and current row)",
        "id not between 1 and 2",
        "max(id order by id desc nulls last)",
        "first_value(id ignore nulls) over w",
        "case when current_date > '2026-01-01' then id end",
        "string_agg(id, ',' order by id)",
        "id::bigint + 1 + -1",
    ],
)
def test_a_word_that_stands_where_no_column_can_is_no_doubt(item: str) -> None:
    sql = f"select {item} as r from {C} window w as (order by id)"

    assert read_by_r(traced(sql)) == {"id"}


@pytest.mark.parametrize(
    ("sql", "columns"),
    [
        (f"select date_add(id, interval -s.id day) as r from {C}", {"id", "s"}),
        (f"select date_trunc(id, month) as r from {C}", {"id"}),
        (f"select date_trunc(id, week(monday)) as r from {C}", {"id"}),
        (f"select id as r from {C.replace('db.raw', '`db.raw')}`", {"id"}),
        (f"select id as r, list[0] as x from {C}", None),
        # A unit is one only in its place.
        (f"select id as r, day[0] as x from {C}", {"id"}),
    ],
)
def test_bigquery_has_places_of_its_own(sql: str, columns: set[str] | None) -> None:
    schema = {C: {**BIGQUERY[C], "list": "array<string>", "day": "array<string>"}}

    assert read_by_r(traced(sql, "bigquery", schema=schema)) == columns


@pytest.mark.parametrize(
    "sql",
    [
        # A struct column, a relation further out, and DuckDB's name for the select.
        f"select o.id as r from {C} as c, {N} as o",
        f"select (select max(c.x) from {N} as c) as r from {C} as c",
        f"select email as x, alias.x as r from {C}, {N} as alias",
    ],
)
def test_a_column_a_source_does_not_declare_may_be_another_one(sql: str) -> None:
    schema = {**SCHEMA, C: {**SCHEMA[C], "o": "struct(id bigint)"}, N: {}}

    assert read_by_r(traced(sql, schema=schema, open_relations=[N])) is None


def test_a_union_does_not_trust_the_order_yaml_lists_columns_in(
    warehouse: duckdb.DuckDBPyConnection,
) -> None:
    """The table holds id, email. YAML lists email, id, and `*` goes by position."""
    listed = {**SCHEMA, C: {"email": "varchar", "id": "bigint"}}
    pair = f"(select id, email from {C})"
    sql = f"select note as r from (select id, note from {P} union all select * from X)"
    trace = traced(sql.replace("X", C), schema=listed)

    held = warehouse.execute(sql.replace("X", pair)).fetchall()
    assert EMAIL in str(held)
    assert read_by_r(trace) is None


@pytest.mark.parametrize(
    "sql",
    [
        # Nobody declared id here, and it may be the first of two columns of one name.
        f"select id as r from (select *, note as id from {P})",
        f"select id as r from (select * rename (note as id) from {P})",
        f"select k as r from (select a.note as id, id as k from {P} as a)",
        # An undeclared note pushes the second one to note_1.
        f"select note_1 as r from (select place as note, * from {N})",
        f"select array(select * from {P}) as r from {C}",
        f"select id as r from {P} as a join {C} as b using (id)",
        f"select id as r from (select note as id, 1 as n from {P}"
        f" union all select * from {P})",
    ],
)
def test_an_undeclared_column_that_may_carry_a_tag_is_a_doubt(sql: str) -> None:
    """A snapshot's or a package model's YAML may leave a tagged column out."""
    schema = {
        **SCHEMA,
        P: {"note": "varchar", "place": "varchar"},
        N: {"place": "varchar", "note_1": "varchar"},
    }

    assert read_by_r(traced(sql, schema=schema, partial=[P, N])) is None


@pytest.mark.parametrize(
    ("sql", "columns"),
    [
        (f"select id as r from (select *, note as id from {P})", {"note"}),
        (f"select r from (select *, note as r from {P}) as a", {"note"}),
        (f"select place as r from {P}", {"place"}),
        # The usual way to keep the newest row, and to leave dlt's columns out.
        (
            f"with s as (select * from {P}), n as (select *, row_number() over"
            " (partition by id order by note) as rn from s),"
            " o as (select * exclude (rn) from n where rn = 1)"
            " select note as r from o",
            {"note"},
        ),
        (f"select note as r from (select * exclude (id) from {P})", {"note"}),
    ],
)
@pytest.mark.parametrize("dialect", ["duckdb", "bigquery"])
def test_an_undeclared_column_of_a_source_is_no_doubt(
    sql: str, columns: set[str], dialect: str
) -> None:
    """It carries no tag, whoever reads it."""
    sql = sql.replace("exclude", "except") if dialect == "bigquery" else sql
    schema = {**SCHEMA, P: {"note": "varchar"}}
    trace = traced(sql, dialect, schema=schema, open_relations=[P])

    assert read_by_r(trace) == columns


@pytest.mark.parametrize("dropped", ["place", "rn"])
def test_an_undeclared_column_of_a_snapshot_is_not_left_out_unseen(
    dropped: str,
) -> None:
    """It may be tagged, or have the name of the column the select adds."""
    schema = {**SCHEMA, P: {"note": "varchar"}}
    sql = f"select * exclude ({dropped}) from (select *, note as rn from {P})"

    assert traced(sql, schema=schema, partial=[P]).columns is None


@pytest.mark.parametrize(
    ("sql", "columns"),
    [
        (
            f"with id as (select email, id from {C}) select id as r from id",
            {"id"},
        ),
        (
            f"select c.id as r from {C} as c left join {P} as o using (id)",
            {"id"},
        ),
        (f"select id as r from {C} full join {P} using (id)", {"id"}),
        (f"select id as r from {C} semi join {P} using (id)", {"id"}),
        (
            f"select o.note as r from {C} c asof join {P} o on c.id >= o.id",
            {"note"},
        ),
        (f"select * exclude (email) rename (id as r) from {C}", {"id"}),
        (f"select lower(note) as k, k || 'x' as r from {P}", {"note"}),
        (f"select s.id as r from {C}", {"s"}),
        (f"select c.s.id as r from {C} as c", {"s"}),
        (f"select unnest(string_split(note, ',')) as r from {P}", {"note"}),
        (
            f"select (select max(o.note) from {P} o where o.id = c.id) as r from {C} c",
            {"note"},
        ),
        (
            f"select note as r from {P} union all select place from {P}",
            {"note", "place"},
        ),
        # More than the value can come from, which is safe.
        (f"select id as r from {P} except select id from {C}", {"id"}),
        (
            f"with recursive w as (select null::varchar as x, 1 as n union all"
            f" select o.note, n + 1 from w, {P} as o where n < 3)"
            " select x as r from w",
            {"note"},
        ),
        (
            f"with a as (with a as (select id from {C}) select id from a)"
            " select id as r from a",
            {"id"},
        ),
        # No plain name reads an aggregate or a cast without an alias.
        (
            f"select k as r from (select count(*), id::varchar, note as k from {P}"
            " group by all)",
            {"note"},
        ),
        (f"select s as r from (select ((id)), s from {C})", {"s"}),
        (
            f"select * exclude (note) rename (s as r) from {C} join {P} using (id)",
            {"s"},
        ),
        (" union all ".join([f"select id as r from {C}"] * 700), {"id"}),
        (f"select r from (select * replace (note as id), id as r from {P})", {"id"}),
        (f"select id as r from (select * replace (note as id) from {P})", {"note"}),
        (
            f"select b.note as r from {C} as a join ({P} as b join {C} as c"
            " on b.id = c.id) on a.id = b.id",
            {"note"},
        ),
        (
            "select unnest(case when id = 1 then ['a'] else coalesce(null,"
            f" string_split(note, ',')) end) as r from {P}",
            {"id", "note"},
        ),
        # Of two outputs of one name, only that name is in doubt.
        (
            f"select k as r from (select id, note as id, place as k from {P})",
            {"place"},
        ),
    ],
)
def test_a_shape_on_the_list_is_traced(
    sql: str, columns: set[str], warehouse: duckdb.DuckDBPyConnection
) -> None:
    warehouse.execute(sql)
    assert read_by_r(traced(sql)) == columns


def test_time_bucket_may_return_the_column_it_counts_from() -> None:
    sql = f"select time_bucket(interval '9 days', id, email) as r from {C}"

    assert read_by_r(traced(sql)) is None


def test_a_star_over_two_joins_does_not_lose_a_column(
    warehouse: duckdb.DuckDBPyConnection,
) -> None:
    """The third table's id is a column of its own, and the warehouse calls it id_1."""
    sql = (
        f"select * from (select id, s from {C}) join (select id, 1 as k from {P})"
        f" using (id) join (select 1 as k, id from {C}) using (k)"
    )
    held = warehouse.execute(f"select * from ({sql})").description

    assert [column[0] for column in held or ()] == ["id", "s", "k", "id_1"]
    assert traced(sql).columns is None


@pytest.mark.parametrize(
    "read",
    [
        "select * exclude (email) from j",
        "select * exclude (email), md5(email) as hash from j",
        "select * rename (email as mail) from j",
        "select * from (select * from j)",
    ],
)
@pytest.mark.parametrize("sides", ["c.*, p.*", "p.*, c.id, c.email"])
def test_a_second_column_of_one_name_is_never_out_of_sight(
    sides: str, read: str, warehouse: duckdb.DuckDBPyConnection
) -> None:
    """`exclude (email)` takes the first one out. The table keeps email_1."""
    inner = f"select {sides} from (select id, email from {C}) as c"
    sql = f"with j as ({inner} left join {P2} as p using (email)) {read}"
    held = warehouse.execute(sql).description

    assert "email_1" in [column[0] for column in held or ()]
    assert traced(sql).columns is None


def test_a_star_over_relations_that_cannot_be_told_apart_names_no_column(
    warehouse: duckdb.DuckDBPyConnection,
) -> None:
    sql = f"select * from {P} semi join {P} on true join (select 1 as k) as b on true"
    held = warehouse.execute(sql).description

    assert [column[0] for column in held or ()] == ["k"]
    assert traced(sql).columns is None


@pytest.mark.parametrize(
    ("sql", "dialect", "written"),
    [
        (f"select * exclude (k) from {C}", "duckdb", "EXCLUDE (k) changes k"),
        (f"select to_json_string(c) as r from {C} as c", "bigquery", "TO_JSON_STRING("),
        (f"select id as r, unnest(list_filter(j, x -> x)) from {C}", "duckdb", "LIST_"),
    ],
)
def test_a_reason_quotes_the_sql_in_the_projects_own_dialect(
    sql: str, dialect: str, written: str
) -> None:
    trace = traced(sql, dialect, schema=BIGQUERY if dialect == "bigquery" else SCHEMA)

    assert written in f"{trace.reason} {trace.unresolved}"


@pytest.mark.parametrize(
    "sql",
    [
        f"pivot {C} on id using max(email)",
        f"unpivot {P} on note into name n value v",
        f"values ((select email from {C}))",
    ],
)
def test_a_model_that_is_no_select_has_columns_nobody_can_name(
    sql: str, warehouse: duckdb.DuckDBPyConnection
) -> None:
    """Its YAML may list none of them, so the model itself has to be refused."""
    trace = trace_model(CompiledModel("dim", "", sql, []), SCHEMA, "duckdb")

    assert warehouse.execute(f"select * from ({sql})").fetchall()
    assert trace.columns is None and "no select" in trace.reason


def test_a_function_over_every_column_leaves_the_others_traced(
    warehouse: duckdb.DuckDBPyConnection,
) -> None:
    sql = f"select id as r, {{}} as payload from {P}"
    one, many = sql.format("concat(*columns(*))"), sql.format("concat(columns(*))")

    assert [len(warehouse.execute(q).description) for q in (one, many)] == [2, 4]
    assert read_by_r(traced(one)) == {"id"}
    assert read_by_r(traced(many)) is None
    payload = f"select concat(*columns(*)) as r from {P}"
    assert read_by_r(traced(payload)) is None
    # These two unnest a struct, so its fields come before r.
    for call in ("unnest(*columns('s'))", "unnest(struct_pack(*columns(*)))"):
        assert read_by_r(traced(f"select {call} as q, id as r from {C}")) is None


@pytest.mark.parametrize(
    ("dialect", "sql"),
    [
        ("bigquery", f"select k as r from (select unnest([1]) from {C}) as id"),
        ("bigquery", f"select regexp_extract(email) as r from {C}"),
        ("bigquery", f"select week() as r from {C}"),
        ("snowflake", f"select date_trunc(id, inner) as r from {C}"),
        ("duckdb", f"select datetime(*) as r from {C}"),
        ("duckdb", f"select datetime(email => 1) as r from {C}"),
    ],
)
def test_a_query_the_parser_stumbles_over_is_untraced_and_no_crash(
    dialect: str, sql: str
) -> None:
    [doubt] = traced(sql, dialect, schema=BIGQUERY).unresolved
    assert "the SQL parser fails on this query" in doubt.reason


def test_an_unnested_column_says_how_to_have_it_traced() -> None:
    """It may be a struct, which unnests into a column for each of its fields."""
    sql = f"select id as r, unnest({{}}) as tag from {C}"
    [doubt] = [u for u in traced(sql.format("j")).unresolved if u.column == "r"]

    assert doubt.reason.startswith("UNNEST(j) AS tag may make several columns: cast")
    assert read_by_r(traced(sql.format("cast(j as varchar[])"))) == {"id"}


@pytest.mark.parametrize(
    "sql",
    [
        f"select to_json_string(id) as r from (select email, id from {C}) as id",
        f"select id as r from {C} as id",
        f"select (select max(to_json_string(id)) from {C} as id) as r",
        f"with id as (select email, cast(id as string) from {C})"
        " select id as r from id",
        f"select id as r from {C}, unnest(json_extract_array(j)) as id",
        f"select r from (select as value struct(email as r) from {C})",
        # An item cannot read another item's alias, so the name is the outer query's.
        f"select (select max(r) from (select i.note as email, email as r"
        f" from (select note from {P}) as i)) as r from {C} as o",
    ],
)
def test_bigquery_reads_another_value_than_duckdb(sql: str) -> None:
    """A relation's name wins over a column's there. Not run: these follow Google's
    documentation."""
    assert read_by_r(traced(sql, "bigquery", schema=BIGQUERY)) is None


@pytest.mark.parametrize(
    ("sql", "columns"),
    [
        (
            f"with a as (select id, lower(note) as n from {P}), b as (select a.*,"
            " date_trunc(current_date(), month) as m from a)"
            f" select b.n as r from b left join {C} as c on c.id = b.id",
            {"note"},
        ),
        (f"select s.id as r from {C}", {"s"}),
        (
            f"select o.r from (select p.*, c.email as r from {P} as p"
            f" join {C} as c using (id)) as o",
            {"email"},
        ),
    ],
)
def test_a_bigquery_shape_on_the_list_is_traced(sql: str, columns: set[str]) -> None:
    """A name two outputs share cannot be read there, so an undeclared column of a
    snapshot takes no other column's name."""
    trace = traced(sql, "bigquery", schema=BIGQUERY, partial=[P])

    assert read_by_r(trace) == columns


def test_the_lineage_graph_trusts_a_models_column_order() -> None:
    """The catalog lists a model's columns in the warehouse's order."""
    sql = f"select id as r from (select * from {P} union all select * from {P})"
    models = [CompiledModel("dim", "", sql, ["r"])]

    assert column_edges(models, SCHEMA, "duckdb").edges == []
    [edge] = column_edges(models, SCHEMA, "duckdb", in_order=[P]).edges
    assert (edge.parent_relation, edge.parent_column) == (P, "id")


def test_an_origin_only_one_reading_names_leaves_the_column_untraced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """sqlglot may drop a parent and say so only in its log, or not at all."""
    sql = f"select concat(note, email) as r from {P}, {C}"
    assert read_by_r(traced(sql)) == {"note", "email"}
    whole = column_lineage._Tracer._column_parents

    def dropping(self: Any, *args: Any) -> Any:
        found = whole(self, *args)
        return {key: hop for key, hop in found.items() if key[1] != "email"}

    monkeypatch.setattr(column_lineage._Tracer, "_column_parents", dropping)

    assert read_by_r(traced(sql)) is None


@pytest.mark.parametrize(
    "sql",
    [
        f"select id as r from (select id::varchar from {C} union all"
        f" select id from {C})",
        f"select r from (pivot {C} on id using max(email) as r) as a",
        f"select r from (summarize {C}) as a(r)",
        f"with recursive w as (with a as (select 1 as r) select r from a union all"
        f" select id from {C}) select r from w",
        f"select {'(' * 400}id{')' * 400} as r from {C}",
        f"select map {{email: 1}} as r from {C}",
        f"select id as r, map {{email: 1}} from {C}",
    ],
)
def test_a_query_the_tracer_fails_on_is_untraced_and_no_crash(sql: str) -> None:
    assert read_by_r(traced(sql)) is None


@pytest.mark.parametrize("dialect", ["snowflake", "postgres"])
@pytest.mark.parametrize(
    ("sql", "columns"),
    [
        (
            f"with a as (select * from {P}) select id as r from a"
            " order by id desc limit 5",
            {"id"},
        ),
        (
            f"select o.id as r from {P} as o left outer join {C} as c on o.id = c.id",
            {"id"},
        ),
        (
            f"select case when id > 1 then note else null end as r from {P}",
            {"id", "note"},
        ),
        (
            "select sum(id) over (partition by note order by place asc"
            f" rows between unbounded preceding and current row) as r from {P}",
            {"id", "note", "place"},
        ),
        # In these the parser makes a unit of a column, or loses it.
        (f"select date_trunc(id, month) as r from {P}", None),
        (f"select last_day(id, month) as r from {P}", None),
        (f"select id + interval + 1 as r from {P}", None),
        (f"select current_date as r from {P}", None),
        # Only DuckDB is known to read the alias, and not a query further out.
        (
            f"select (select max(r) from (select note as email, email as r from {P})"
            f" as x) as r from {C} as o",
            None,
        ),
        (f"select note as id, id as r from {P}", None),
    ],
)
def test_another_dialect_has_its_own_reserved_words(
    dialect: str, sql: str, columns: set[str] | None
) -> None:
    schema = {P: {**SCHEMA[P], "month": "varchar", "interval": "varchar"}}
    schema[P]["current_date"] = "varchar"
    found = read_by_r(traced(sql, dialect, schema={**SCHEMA, **schema}))
    assert (found and {column.lower() for column in found}) == columns
