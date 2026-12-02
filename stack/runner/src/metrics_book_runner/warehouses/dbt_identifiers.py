"""Identifier rules for dbt relations used as catalog authorization evidence."""

import re
from dataclasses import dataclass

# A relation dbt may write into a trusted test's SQL: at most three
# dot-separated parts, each a simple ASCII identifier or a part in the
# adapter's own quotes with no quote, backtick, backslash or control
# character (C0, DEL, C1) inside. dbt renders {{ model }} and a relationships
# `to` as the node's relation: a part with quoting off goes in as written,
# and a quoted one is wrapped in quotes without escaping, so a source's
# database, or a model's database, schema or alias, may otherwise carry SQL
# that reads a table outside depends_on. A part in another dialect's quotes
# is not one identifier on this adapter, and BigQuery splits a quoted part
# at its dots into a path, so a BigQuery part holds no dot.
PLAIN_PART = r"[A-Za-z_][A-Za-z0-9_]*"
DOUBLE_QUOTED_PART = r'"[^"`\\\x00-\x1f\x7f-\x9f]+"'
BACKTICK_PART = r"`[^\"`\\\x00-\x1f\x7f-\x9f]+`"
BIGQUERY_PART = r"`[^\"`\\.\x00-\x1f\x7f-\x9f]+`"
# The quoted part each adapter writes, its Relation's quote_character. An
# adapter not named here, or a manifest naming none, takes plain parts only.
QUOTED_PART = {
    "duckdb": DOUBLE_QUOTED_PART,
    "postgres": DOUBLE_QUOTED_PART,
    "redshift": DOUBLE_QUOTED_PART,
    "snowflake": DOUBLE_QUOTED_PART,
    "bigquery": BIGQUERY_PART,
    "databricks": BACKTICK_PART,
    "spark": BACKTICK_PART,
}
# Snowflake's unquoted identifiers may hold $ after their first character
# (https://docs.snowflake.com/en/sql-reference/identifiers-syntax).
SNOWFLAKE_PLAIN_PART = r"[A-Za-z_][A-Za-z0-9_$]*"
RELATION_PART = {
    adapter: re.compile(
        rf"{SNOWFLAKE_PLAIN_PART if adapter == 'snowflake' else PLAIN_PART}"
        rf"|{quoted}",
        re.ASCII,
    )
    for adapter, quoted in QUOTED_PART.items()
}
PLAIN_RELATION_PART = re.compile(PLAIN_PART, re.ASCII)


def _relation_part_pattern(adapter: object) -> re.Pattern[str]:
    """Allow plain parts only when the adapter is absent or unknown."""
    if isinstance(adapter, str) and adapter in RELATION_PART:
        return RELATION_PART[adapter]
    return PLAIN_RELATION_PART


@dataclass(frozen=True)
class _RelationPart:
    """One part of a relation name: its text without quotes, and whether
    the relation quoted it."""

    text: str
    quoted: bool


def _relation_parts(
    relation: object, part: re.Pattern[str]
) -> list[_RelationPart] | None:
    """The one to three dot-separated parts of a relation name, unquoted
    with their quote state kept, when each matches part as a whole; None for
    anything else."""
    if not isinstance(relation, str):
        return None
    found: list[_RelationPart] = []
    position = 0
    while len(found) < 3:
        match = part.match(relation, position)
        if match is None:
            return None
        spelled = match.group(0)
        quoted = spelled[0] in '"`'
        found.append(_RelationPart(spelled[1:-1] if quoted else spelled, quoted))
        position = match.end()
        if position == len(relation):
            return found
        if relation[position] != ".":
            return None
        position += 1
    return None


# ASCII capitals only: Unicode case folding would make two databases one
# (straße and STRASSE), so any other difference keeps them apart.
ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
ASCII_UPPER = str.maketrans("abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ")


def _database_identity(adapter: object, name: str, *, quoted: bool) -> str:
    """The database name as the adapter resolves it, so that two spellings
    compare equal only when they name one database. DuckDB matches catalog
    names case-insensitively, so ASCII capitals fold there. Snowflake
    resolves an unquoted name to uppercase and takes a quoted one exactly
    (https://docs.snowflake.com/en/sql-reference/identifiers-syntax);
    Postgres folds an unquoted name to lowercase and takes a quoted one
    exactly. Every other adapter is compared exactly, as written."""
    if adapter == "duckdb":
        return name.translate(ASCII_LOWER)
    if adapter == "snowflake" and not quoted:
        return name.translate(ASCII_UPPER)
    if adapter == "postgres" and not quoted:
        return name.translate(ASCII_LOWER)
    return name


def _target_identity(adapter: object, database: str) -> str:
    """The warehouse's own database (the dbt target's database, BigQuery
    project or Postgres dbname) as the adapter resolves it. The Snowflake
    adapter validates its configured database as an unquoted identifier
    (letters, digits, _ and $), so it resolves to uppercase; Postgres
    connects to the dbname exactly."""
    return _database_identity(adapter, database, quoted=adapter != "snowflake")


def relation_in_target(
    adapter: object, relation_name: object, database: object, target: str | None
) -> bool:
    """Whether a plain dbt relation resolves to the configured database.

    A three-part relation names its database in its first part. That part
    must spell the manifest database field exactly and then resolve to the
    target with its original quote state. Shorter relations read from the
    connection's database and the field must resolve to the target as written.
    """
    if target is None or not isinstance(database, str):
        return False
    relation = _relation_parts(relation_name, _relation_part_pattern(adapter))
    if relation is None:
        return False
    wanted = _target_identity(adapter, target)
    if len(relation) < 3:
        return _database_identity(adapter, database, quoted=True) == wanted
    first = relation[0]
    return first.text == database and (
        _database_identity(adapter, first.text, quoted=first.quoted) == wanted
    )
