"""The dimensions a page's table can be split by: `rows` as one name, or a list
whose entries the reader picks from with buttons, the first one open."""

from collections.abc import Mapping
from typing import Any

# What a split says of itself; the rest of the table is every split's.
SPLIT_KEYS = ("button", "label", "link", "filter", "breakdown")


def table_splits(inputs: Mapping[str, Any]) -> list[dict[str, Any]]:
    """A table's splits as {rows, button?, label?, link?, filter?, breakdown?}; none
    for a table whose `rows` is one name."""
    rows = inputs.get("rows")
    if not isinstance(rows, list):
        return []
    return [
        {
            "rows": entry["dimension"],
            **{key: entry[key] for key in SPLIT_KEYS if key in entry},
        }
        if isinstance(entry, dict)
        else {"rows": entry}
        for entry in rows
    ]


def split_tables(inputs: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The table once per split, each as a table of that one dimension would be
    written; the table itself when it has one."""
    splits = table_splits(inputs)
    if not splits:
        return [dict(inputs)]
    shared = {
        key: value
        for key, value in inputs.items()
        if key not in ("rows", "label", "link", "filter", "breakdown")
    }
    return [
        {**shared, **{key: value for key, value in split.items() if key != "button"}}
        for split in splits
    ]
