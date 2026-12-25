"""BigQuery's column types, and the type each one gets in the marts lake (D6 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

`mb check` reads a mart contract's types through this table, and the copy creates
each lake table through it. A type that is not here is refused in both places.
"""

import re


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
NAME = re.compile(r"([A-Z][A-Z0-9]*)(?: ?\( ?(\d{1,18})(?: ?, ?(\d{1,2}))? ?\))?")
ARRAY = re.compile(r"ARRAY ?< ?(.+?) ?>")
# NUMERIC(P, S): S is at most 9, and at most 29 digits stand before the point.
NUMERIC_SCALE = 9
NUMERIC_WHOLE_DIGITS = 29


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
