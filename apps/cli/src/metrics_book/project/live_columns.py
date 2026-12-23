"""A table column an app's own server answers, written {from: app.part, column}.

The browser asks for it beside the rows it shows, so no query, sort, total or
file holds one. `take_live` moves each out of a table's columns into its `live`,
which is what the page catalog carries (D17 of the apps spec)."""

from collections.abc import Mapping
from typing import Any


def is_live(column: object) -> bool:
    return isinstance(column, dict) and "from" in column


def take_live(document: Mapping[str, Any]) -> None:
    """Move every table's live columns, in order, from `columns` to `live`."""
    for section in document.get("sections") or ():
        for block in section.get("blocks") or ():
            table = block.get("table")
            if not isinstance(table, dict):
                continue
            columns = table.get("columns") or []
            if live := [column for column in columns if is_live(column)]:
                table["columns"] = [c for c in columns if not is_live(c)]
                table["live"] = live
