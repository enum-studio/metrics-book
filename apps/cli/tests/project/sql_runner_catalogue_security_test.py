"""Every Postgres function that can run SQL or read a table from an argument is
refused by the resolver or reviewed as unable to read rows (access by domain,
security recheck of fix round 2, M1, and of fix round 3, L1).

`project/sql_reads.py` refuses SQL runners by name, so a function the resolver
has never heard of is the gap. In a scratch database with every trusted
extension the pinned Postgres ships created, as a warehouse database owner can
create them without a superuser, this lists every built-in or extension
function that takes a query-like text, a schema name, a `regclass`, a
`refcursor`, or a text beside a `tsquery`. Extension functions often leave
their arguments unnamed, as tablefunc's `crosstab` does, so it also lists every
extension function that takes a text and returns rows. A Postgres upgrade that
adds one fails this test until someone adds it to `SQL_RUNNERS` or to
`CANNOT_READ_ROWS` with a reason.
"""

import dataclasses
import secrets
from collections.abc import Iterator

import psycopg
import pytest
from psycopg import sql
from testkit.postgres import Database

from metrics_book.project.sql_reads import refused_function

TRUSTED_EXTENSIONS = """
select distinct name
from pg_available_extension_versions
where trusted
order by 1
"""

CANDIDATES = """
with fn as (
  select
    p.*,
    n.nspname,
    exists (
      select 1
      from pg_depend d
      where d.classid = 'pg_proc'::regclass
        and d.objid = p.oid
        and d.deptype = 'e'
    ) as from_extension
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where p.prokind in ('f', 'p')
),
arg as (
  select fn.oid, a.argtype, a.argname, a.argmode
  from fn,
  unnest(
    coalesce(fn.proallargtypes::oid[], fn.proargtypes::oid[]),
    coalesce(fn.proargnames, array[]::text[]),
    coalesce(fn.proargmodes::text[], array[]::text[])
  ) as a(argtype, argname, argmode)
)
select distinct fn.proname
from fn
where (fn.nspname = 'pg_catalog' or fn.from_extension)
  and (
    fn.proargtypes::oid[] && array['regclass'::regtype::oid, 'refcursor'::regtype::oid]
    or exists (
      select 1 from arg
      where arg.oid = fn.oid
        and arg.argtype = 'text'::regtype
        and arg.argname ~* '(^|_)(sql|query|sqlquery|command|cmd)$'
    )
    or exists (
      select 1 from arg
      where arg.oid = fn.oid
        and coalesce(arg.argmode, 'i') in ('i', 'b', 'v')
        and arg.argtype in ('text'::regtype, 'name'::regtype)
        and arg.argname ~* '(^|_)(schema|schemaname|nspname)$'
    )
    or (
      fn.proargtypes::oid[] @> array['text'::regtype::oid, 'tsquery'::regtype::oid]
    )
    or (
      fn.from_extension
      and fn.proargtypes::oid[]
        && array['text'::regtype::oid, 'name'::regtype::oid, 'cstring'::regtype::oid]
      and (
        fn.proretset
        or fn.prorettype = 'record'::regtype
        or exists (
          select 1 from pg_type t where t.oid = fn.prorettype and t.typtype = 'c'
        )
      )
    )
  )
order by 1
"""

# Functions that take such an argument and cannot return a row of a table.
CANNOT_READ_ROWS = {
    "brin_desummarize_range": "maintains a BRIN index, returns void",
    "brin_summarize_new_values": "maintains a BRIN index, returns a page count",
    "brin_summarize_range": "maintains a BRIN index, returns a page count",
    "currval": "returns a sequence's last value, a number",
    "gin_clean_pending_list": "maintains a GIN index, returns a page count",
    "nextval": "advances a sequence, returns a number",
    "pg_clear_attribute_stats": "clears a column's planner statistics, void",
    "pg_clear_relation_stats": "clears a table's planner statistics, void",
    "pg_column_is_updatable": "returns a boolean about a view column",
    "pg_extension_config_dump": "marks a table for dumps, from an extension script",
    "pg_get_replica_identity_index": "returns an index's oid",
    "pg_get_sequence_data": "returns a sequence's state, numbers only",
    "pg_index_column_has_property": "returns a boolean about an index column",
    "pg_index_has_property": "returns a boolean about an index",
    "pg_indexes_size": "returns a size in bytes",
    "pg_nextoid": "allocates an oid, restricted to superusers",
    "pg_partition_ancestors": "returns the oids of a table's ancestors",
    "pg_partition_root": "returns the oid of a partition tree's root",
    "pg_partition_tree": "returns partition names and levels, no table rows",
    "pg_relation_filenode": "returns a file number",
    "pg_relation_filepath": "returns a file path, no content",
    "pg_relation_is_publishable": "returns a boolean about a table",
    "pg_relation_is_updatable": "returns a bitmask about a view",
    "pg_relation_size": "returns a size in bytes",
    "pg_sequence_last_value": "returns a sequence's last value, a number",
    "pg_stat_get_activity": "reports sessions, needs pg_read_all_stats for others",
    "pg_table_size": "returns a size in bytes",
    "pg_total_relation_size": "returns a size in bytes",
    "pgp_armor_headers": "pgcrypto: parses the armor text it is given, runs nothing",
    "regclassout": "prints a relation's name",
    "regclasssend": "prints a relation's oid in binary",
    "regexp_matches": "citext: matches the text it is given, runs nothing",
    "regexp_split_to_table": "citext: splits the text it is given, runs nothing",
    "setval": "sets a sequence's value, returns a number",
    "ts_headline": "formats text it is given around a tsquery, runs nothing",
    "ts_match_tq": "matches a text against a tsquery, a boolean",
}


@pytest.fixture(scope="module")
def candidates(testkit_postgres: Database) -> Iterator[set[str]]:
    """The candidate names, in a scratch database with every trusted extension.

    The database is this module's own, on the testkit server, and goes when the
    module ends."""
    scratch = f"catalogue_{secrets.token_hex(6)}"
    admin = testkit_postgres.url("postgres")
    with psycopg.connect(admin, autocommit=True) as connection:
        connection.execute(
            sql.SQL("create database {}").format(sql.Identifier(scratch))
        )
    try:
        url = dataclasses.replace(testkit_postgres, dbname=scratch).url("postgres")
        with psycopg.connect(url, autocommit=True) as connection:
            extensions = [row[0] for row in connection.execute(TRUSTED_EXTENSIONS)]
            for extension in extensions:
                connection.execute(
                    sql.SQL("create extension if not exists {} cascade").format(
                        sql.Identifier(extension)
                    )
                )
            names = {row[0] for row in connection.execute(CANDIDATES)}
        assert "tablefunc" in extensions
        yield names
    finally:
        with psycopg.connect(admin, autocommit=True) as connection:
            connection.execute(
                sql.SQL("drop database if exists {} with (force)").format(
                    sql.Identifier(scratch)
                )
            )


def test_every_postgres_function_that_can_run_sql_is_refused_or_reviewed(
    candidates: set[str],
) -> None:
    unreviewed = sorted(
        name
        for name in candidates
        if refused_function(name) is None and name not in CANNOT_READ_ROWS
    )

    assert unreviewed == [], (
        "add each to SQL_RUNNERS in project/sql_reads.py if it runs SQL or reads "
        "a table from its argument, else to CANNOT_READ_ROWS with the reason"
    )
    # Neither list names a function the server lacks, so neither rots silently.
    assert sorted(set(CANNOT_READ_ROWS) - candidates) == []
    assert {"ts_stat", "ts_rewrite", "query_to_xml", "cursor_to_xml"} <= candidates
    # The trusted extension and the readers of a schema are scanned too.
    assert {"crosstab", "crosstab2", "connectby", "schema_to_xml"} <= candidates


def test_no_reviewed_function_is_also_refused() -> None:
    assert [name for name in CANNOT_READ_ROWS if refused_function(name)] == []
