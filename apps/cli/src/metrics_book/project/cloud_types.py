"""What the core knows of the SQL of other warehouses than DuckDB: how each reads the
words of a query, and BigQuery's column types with the type each one gets in the
marts lake (D6 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

`mb check` reads a mart contract's types through the table of types, and the copy
creates each lake table through it. A type that is not here is refused in both places.
"""

import re
from dataclasses import dataclass
from functools import cache


def copied_types(warehouse_type: object) -> bool:
    """Whether this warehouse's marts are copied by the table of types below."""
    return warehouse_type == "bigquery"


LAKE_TYPES = {
    "INT64": "BIGINT",
    "FLOAT64": "DOUBLE",
    "BOOL": "BOOLEAN",
    "STRING": "VARCHAR",
    "BYTES": "BLOB",
    "DATE": "DATE",
    "TIME": "TIME",
    "DATETIME": "TIMESTAMP",
    "TIMESTAMP": "TIMESTAMP WITH TIME ZONE",
    "NUMERIC": "DECIMAL(38, 9)",
    "JSON": "JSON",
}
# BigQuery's other names for these types, in SQL and in its API's table schemas.
ALIASES = {
    **dict.fromkeys(
        ("INT", "SMALLINT", "INTEGER", "BIGINT", "TINYINT", "BYTEINT"), "INT64"
    ),
    "FLOAT": "FLOAT64",
    "BOOLEAN": "BOOL",
    "DECIMAL": "NUMERIC",
}
# What dbt writes for these DuckDB types where the project builds in BigQuery.
BUILD_TYPES = {
    "bigint": "int64",
    "decimal(38, 9)": "numeric",
    "boolean": "bool",
    "timestamp": "datetime",
    "timestamp with time zone": "timestamp",
}
NAME = re.compile(r"([A-Z][A-Z0-9]*)(?: ?\( ?(\d{1,18})(?: ?, ?(\d{1,2}))? ?\))?")
ARRAY = re.compile(r"ARRAY ?< ?(.+?) ?>")
# NUMERIC(P, S): S is at most 9, and at most 29 digits stand before the point.
NUMERIC_SCALE = 9
NUMERIC_WHOLE_DIGITS = 29


# sqlglot has no list for these two, whose SQL the lineage reader takes as well. No
# project builds in either. A word left out makes a doubt, never a gap, so they hold
# the words of a query alone.
LINEAGE_RESERVED = {
    # https://docs.snowflake.com/en/sql-reference/reserved-keywords, less the words it
    # reserves in SHOW, in DDL or as a table's name only.
    "snowflake": frozenset(
        {"all", "and", "any", "as", "between", "by", "case", "cast", "distinct"}
        | {"else", "exists", "false", "from", "group", "having", "ilike", "in"}
        | {"intersect", "is", "like", "minus", "not", "null", "on", "or", "order"}
        | {"qualify", "regexp", "rlike", "sample", "select", "some", "tablesample"}
        | {"then", "true", "try_cast", "union", "values", "when", "where", "window"}
        | {"with"}
    ),
    # https://www.postgresql.org/docs/current/sql-keywords-appendix.html
    "postgres": frozenset(
        {"all", "and", "any", "array", "as", "asc", "both", "case", "cast", "collate"}
        | {"cross", "desc", "distinct", "else", "end", "except", "false", "fetch"}
        | {"for", "from", "full", "group", "having", "ilike", "in", "inner"}
        | {"intersect", "is", "isnull", "join", "lateral", "leading", "left", "like"}
        | {"limit", "natural", "not", "notnull", "null", "offset", "on", "only", "or"}
        | {"order", "outer", "placing", "right", "select", "similar", "some"}
        | {"symmetric", "table", "tablesample", "then", "to", "trailing", "true"}
        | {"union", "using", "when", "where", "window", "with"}
    ),
}


def on_either(in_cloud: str, other: str) -> str:
    """dbt's words for one of two, by where the project builds."""
    return f"{{{{ {in_cloud} if target.type == 'bigquery' else {other} }}}}"


def reserved_words(warehouse_type: object) -> frozenset[str]:
    """The words this warehouse keeps for itself besides DuckDB's own."""
    if not copied_types(warehouse_type):
        return frozenset()
    # Imported here: most commands never ask.
    from sqlglot.dialects.bigquery import BigQuery

    return frozenset(BigQuery.Generator.RESERVED_KEYWORDS)


@dataclass(frozen=True)
class SqlRules:
    """How a warehouse other than DuckDB reads the words of a query, as far as the
    check of a column's lineage asks. What is not known here makes a doubt."""

    reserved: frozenset[str]
    # A date part is a word of its own: date_trunc(x, month), and interval x day.
    bare_units: bool = False
    # The words of a join and of an order by may be a column's name too.
    free_joins: bool = False
    # It is not known whether an item reads the alias of an item before it.
    aliases_unknown: bool = True


@cache
def sql_rules(dialect: str) -> SqlRules:
    if copied_types(dialect):
        words = frozenset(word.lower() for word in reserved_words(dialect))
        return SqlRules(words, bare_units=True, aliases_unknown=False)
    return SqlRules(
        LINEAGE_RESERVED.get(dialect, frozenset()), free_joins=dialect == "snowflake"
    )


def lake_type(declared: str) -> str | None:
    """The lake's type for a BigQuery type as a contract or a table schema names
    it, such as `numeric(10, 2)` or `array<string>`. None is a refused type."""
    text = " ".join(declared.upper().split())
    if array := ARRAY.fullmatch(text):
        # BigQuery has no array of arrays.
        element = None if ARRAY.match(array[1]) else lake_type(array[1])
        return None if element is None else f"{element}[]"
    if (found := NAME.fullmatch(text)) is None:
        return None
    name = ALIASES.get(found[1], found[1])
    if found[2] is None:
        return LAKE_TYPES.get(name)
    if name in ("STRING", "BYTES") and found[3] is None:
        return LAKE_TYPES[name]
    if name != "NUMERIC":
        return None
    precision, scale = int(found[2]), int(found[3] or 0)
    if scale > NUMERIC_SCALE or not (
        max(1, scale) <= precision <= scale + NUMERIC_WHOLE_DIGITS
    ):
        return None
    return f"DECIMAL({precision}, {scale})"


def cast_advice(column: str, declared: str) -> str:
    """What to do in the model with a column the lake refuses, in BigQuery's SQL."""
    text = declared.upper().replace(" ", "")
    array = text.startswith("ARRAY<")
    kind = re.split(r"[<(>]", text.removeprefix("ARRAY<"))[0]

    def written(call: str) -> str:
        if array:
            return f"array(select {call.format('item')} from unnest({column}) as item)"
        return call.format(column)

    if kind in ("BIGNUMERIC", "BIGDECIMAL"):
        return (
            "cast it to NUMERIC or NUMERIC(p, s), as in "
            f"{written('cast({} as numeric)')}"
        )
    if kind in ("STRUCT", "RECORD"):
        return (
            "select each field as its own column of a plain type, or return JSON with "
            f"{written('to_json({})')} or a STRING with {written('to_json_string({})')}"
        )
    if kind == "RANGE":
        return (
            f"select {written('range_start({})')} and {written('range_end({})')} as "
            "two columns" + (", with ifnull around an open end" if array else "")
        )
    if kind == "INTERVAL":
        return (
            "select the parts you need as INT64 columns with EXTRACT, or a STRING "
            f"with {written('cast({} as string)')}"
        )
    if kind == "GEOGRAPHY":
        return f"return a STRING with {written('st_astext({})')}"
    if kind in ("NUMERIC", "DECIMAL"):
        return "declare NUMERIC(p, s) with s at most 9 and p from s to s + 29"
    return f"cast it to one of {', '.join(LAKE_TYPES)}, or an ARRAY of one"
