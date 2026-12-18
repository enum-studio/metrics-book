"""The core's page layouts, resolved into the three widths a page is drawn at.

packages/layouts/README.md is the contract: the file format, the merge rules
and the exact shape `resolve_layout` returns. The web app draws the arrangement
of the window's width but reads only parts of it. These keys do nothing yet:
top_bar, top.row, top.sticky, top.scroll, top.class, top.groups, top.views,
top.freshness, parts.title.size, parts.title.subtitle, parts.title.crumb,
parts.freshness.size, parts.actions.labels and parts.actions.counts. Of a row's
classes it reads `mb-bar` alone."""

import copy
from functools import cache
from typing import Any

from metrics_book.assets import ASSETS
from metrics_book.project import parse_yaml

NAMES = ("standard", "fill")

# Every part and every option, its default. Dict order is the order served.
PART_DEFAULTS: dict[str, dict[str, Any]] = {
    "title": {"size": "title", "subtitle": "hint", "crumb": "above", "facts": "line"},
    "tabs": {},
    "filters": {"order": "period_first", "name_when_stuck": True},
    "views": {},
    "freshness": {"size": "chip"},
    "actions": {"labels": "words", "counts": "shown"},
    "questions": {},
}


def core_layout(name: str) -> dict[str, Any]:
    """The file of a core layout as written."""
    if name not in NAMES:
        raise ValueError(
            f"unknown layout {name!r}: the core's layouts are {', '.join(NAMES)}"
        )
    path = ASSETS / "layouts" / f"{name}.yml"
    document = parse_yaml(
        f"layouts/{name}.yml", path.read_text(encoding="utf-8", newline="")
    )
    if not isinstance(document, dict):
        raise ValueError(f"layouts/{name}.yml: not a mapping")
    return document


def _row(row: dict[str, Any]) -> dict[str, Any]:
    classes = row.get("class", [])
    return {
        "row": row["row"],
        "sticky": bool(row.get("sticky", False)),
        "scroll": row.get("scroll", "wrap"),
        "class": classes.split() if isinstance(classes, str) else list(classes),
        "start": list(row.get("start", [])),
        "middle": list(row.get("middle", [])),
        "end": list(row.get("end", [])),
    }


def _apply(width: dict[str, Any], changes: dict[str, Any]) -> dict[str, Any]:
    """width with the file's changes applied: top, below and top_bar replace the
    whole value, body merges by key, parts merge option by option."""
    out = copy.deepcopy(width)
    for key in ("top", "below", "top_bar"):
        if key in changes:
            out[key] = copy.deepcopy(changes[key])
    out["body"] = {**out["body"], **changes.get("body", {})}
    for part, options in changes.get("parts", {}).items():
        out["parts"][part] = {**out["parts"].get(part, {}), **options}
    return out


def _finish(width: dict[str, Any]) -> dict[str, Any]:
    return {
        "top": [_row(row) for row in width["top"]],
        "body": dict(width["body"]),
        "below": list(width["below"]),
        "top_bar": list(width["top_bar"]),
        "parts": {
            part: {**defaults, **width["parts"].get(part, {})}
            for part, defaults in PART_DEFAULTS.items()
        },
    }


def resolve_document(name: str, document: dict[str, Any]) -> dict[str, Any]:
    """A layout file's desktop, tablet and phone widths, each complete."""
    desktop = _apply(
        {"top": [], "body": {}, "below": [], "top_bar": [], "parts": {}},
        document,
    )
    tablet = _apply(desktop, document.get("tablet", {}))
    phone = _apply(tablet, document.get("phone", {}))
    return {
        "name": name,
        "widths": {
            "desktop": _finish(desktop),
            "tablet": _finish(tablet),
            "phone": _finish(phone),
        },
    }


@cache
def _resolved(name: str) -> dict[str, Any]:
    return resolve_document(name, core_layout(name))


def resolve_layout(name: str) -> dict[str, Any]:
    """The layout `name` at desktop, tablet and phone, each width complete."""
    return copy.deepcopy(_resolved(name))
