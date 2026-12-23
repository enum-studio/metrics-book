"""A value an app's own server answers, written {from: app.part, column}: a
table's column, or a figure in a kpi_tiles block.

The browser asks for it beside what it shows, so no query, sort, total or file
holds one. `take_live` moves each out of a table's columns, or a block's metrics,
into its `live`, which is what the page catalog carries (D17 of the apps spec)."""

from collections.abc import Mapping
from typing import Any, Final

# Each block that takes them, and the list they are written in.
TAKES: Final = (("table", "columns"), ("kpi_tiles", "metrics"))


def is_live(column: object) -> bool:
    return isinstance(column, dict) and "from" in column


def take_live(document: Mapping[str, Any]) -> None:
    """Move every table's and tile block's live entries, in order, to `live`."""
    for section in document.get("sections") or ():
        for block in section.get("blocks") or ():
            for kind, listed in TAKES:
                inputs = block.get(kind)
                if not isinstance(inputs, dict):
                    continue
                entries = inputs.get(listed) or []
                if live := [entry for entry in entries if is_live(entry)]:
                    inputs[listed] = [e for e in entries if not is_live(e)]
                    inputs["live"] = live
