"""Page layouts, the core's and a project's, resolved into the three widths a
page is drawn at.

packages/layouts/README.md is the contract: the file format, the merge rules
and the exact shape `resolve_layout` returns. The web app draws the arrangement
of the window's width; an export, Present and a preview take the desktop's.
What a project's file may not say is metrics_book.project.layouts' to check.
Some keys are taken and do nothing yet: body.top_band."""

import copy
from collections.abc import Mapping
from functools import cache
from typing import Any, Final

from metrics_book.assets import ASSETS
from metrics_book.project import parse_yaml

NAMES = ("standard", "fill")
WIDTHS: Final = ("desktop", "tablet", "phone")
# The buttons a row may place one by one; `actions` places the rest.
MEMBERS: Final = (
    "actions.save",
    "actions.usage",
    "actions.alert",
    "actions.export",
    "actions.space",
)
TILES_PER_ROW: Final = 4

# Every part, each option it takes and the values, the default first.
OPTIONS: Final[dict[str, dict[str, tuple[object, ...]]]] = {
    "title": {
        "size": ("title", "heading"),
        "subtitle": ("hint", "line"),
        "crumb": ("above", "inline"),
        "facts": ("line", "inline"),
    },
    "tabs": {},
    "filters": {"period_first": (True, False), "name_when_stuck": (True, False)},
    "views": {},
    "freshness": {"size": ("chip", "icon")},
    "actions": {
        "labels": ("words", "icons", "auto"),
        "counts": ("shown", "hidden"),
    },
    "questions": {},
    "sections": {},
}
# Every part as served where nothing sets it. Dict order is the order served.
PART_DEFAULTS: Final[dict[str, dict[str, Any]]] = {
    part: {**{name: values[0] for name, values in options.items()}, "class": []}
    for part, options in OPTIONS.items()
}


def classes(value: object) -> list[str]:
    """A `class:` as the list it names. A string is split on spaces."""
    if isinstance(value, str):
        return value.split()
    return [str(each) for each in value] if isinstance(value, list) else []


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


def _override(base: Mapping[str, Any], changes: Mapping[str, Any]) -> dict[str, Any]:
    """One level of a child over its parent: each key the child sets replaces the
    parent's, and settings merge one option at a time."""
    out = copy.deepcopy(dict(base))
    for key in ("top", "body", "below", "top_bar"):
        if key in changes:
            out[key] = copy.deepcopy(changes[key])
    if "settings" in changes:
        settings = out.setdefault("settings", {})
        for part, options in changes["settings"].items():
            held = settings.get(part)
            settings[part] = (
                {**held, **options}
                if isinstance(held, dict) and isinstance(options, dict)
                else copy.deepcopy(options)
            )
    return out


def extended(parent: Mapping[str, Any], child: Mapping[str, Any]) -> dict[str, Any]:
    """The child's file merged over the one it extends, before the widths are
    worked out, so a child that writes only the desktop keeps its parent's
    tablet and phone changes."""
    out = _override(parent, child)
    for width in ("tablet", "phone"):
        if width in child:
            out[width] = _override(parent.get(width, {}), child[width])
    if "label" in child:
        out["label"] = child["label"]
    out.pop("extends", None)
    return out


def _row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "row": row["row"],
        "sticky": bool(row.get("sticky", False)),
        "scroll": row.get("scroll", "wrap"),
        "class": classes(row.get("class", [])),
        "start": list(row.get("start", [])),
        "middle": list(row.get("middle", [])),
        "end": list(row.get("end", [])),
    }


def _apply(width: dict[str, Any], changes: Mapping[str, Any]) -> dict[str, Any]:
    """width with the file's changes applied: top, below and top_bar replace the
    whole value, body merges by key, settings merge option by option."""
    out = copy.deepcopy(width)
    for key in ("top", "below", "top_bar"):
        if key in changes:
            out[key] = copy.deepcopy(changes[key])
    out["body"] = {**out["body"], **copy.deepcopy(changes.get("body", {}))}
    for part, options in changes.get("settings", {}).items():
        # What is not a mapping is refused by name; nothing is read from it.
        if isinstance(options, dict):
            out["settings"][part] = {**out["settings"].get(part, {}), **options}
    return out


def _body(body: Mapping[str, Any], stacked: bool) -> dict[str, Any]:
    columns = [
        {
            "name": column["name"],
            "span": column["span"],
            "sticky": bool(column.get("sticky", False)),
            "class": classes(column.get("class", [])),
        }
        for column in body.get("columns", [])
    ]
    scroll = body.get("scroll", "page")
    return {
        "scroll": scroll,
        # The most the rows over a block that fills the window may take.
        "top_band": body.get("top_band") if scroll == "block" else None,
        "columns": columns,
        "stack": list(body.get("stack") or [c["name"] for c in columns])
        if stacked
        else [],
        "tiles": {"per_row": body.get("tiles", {}).get("per_row", TILES_PER_ROW)},
    }


def _finish(width: dict[str, Any], stacked: bool) -> dict[str, Any]:
    settings = {
        part: {**defaults, **width["settings"].get(part, {})}
        for part, defaults in PART_DEFAULTS.items()
    }
    for options in settings.values():
        options["class"] = classes(options["class"])
    return {
        "top": [_row(row) for row in width["top"]],
        "body": _body(width["body"], stacked),
        "below": list(width["below"]),
        "top_bar": list(width["top_bar"]),
        "settings": settings,
    }


def resolve_document(name: str, document: Mapping[str, Any]) -> dict[str, Any]:
    """A layout's desktop, tablet and phone widths, each complete. The document
    is one that extends nothing, or what `extended` made of one that does."""
    desktop = _apply(
        {"top": [], "body": {}, "below": [], "top_bar": [], "settings": {}},
        document,
    )
    tablet = _apply(desktop, document.get("tablet", {}))
    phone = _apply(tablet, document.get("phone", {}))
    return {
        "name": name,
        "widths": {
            "desktop": _finish(desktop, False),
            "tablet": _finish(tablet, True),
            "phone": _finish(phone, True),
        },
    }


@cache
def _resolved(name: str) -> dict[str, Any]:
    return resolve_document(name, core_layout(name))


def resolve_layout(
    name: str, project: Mapping[str, Mapping[str, Any]] | None = None
) -> dict[str, Any]:
    """The layout `name` at desktop, tablet and phone, each width complete.
    `project` holds the project's layout files by name, already checked."""
    if name in NAMES or project is None or name not in project:
        return copy.deepcopy(_resolved(name))
    document: Mapping[str, Any] = project[name]
    if parent := document.get("extends"):
        held = core_layout(parent) if parent in NAMES else project[parent]
        document = extended(held, document)
    return resolve_document(name, document)


def fills(definition: Mapping[str, Any]) -> bool:
    """Whether the block scrolls, and fills the window, at any width."""
    return any(
        width["body"]["scroll"] == "block" for width in definition["widths"].values()
    )
