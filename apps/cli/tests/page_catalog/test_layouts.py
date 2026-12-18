"""The core's layouts resolve to the shapes packages/layouts/README.md describes."""

import json
from pathlib import Path

import pytest

from metrics_book.layouts import NAMES, core_layout, resolve_layout

ROOT = Path(__file__).resolve().parents[4]

STANDARD = {
    "name": "standard",
    "widths": {
        "desktop": {
            "top": [
                {
                    "row": "controls",
                    "sticky": True,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["filters", "views"],
                    "middle": [],
                    "end": ["freshness", "actions"],
                },
                {
                    "row": "heading",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["title", "tabs"],
                    "middle": [],
                    "end": [],
                },
            ],
            "body": {"scroll": "page"},
            "below": ["questions"],
            "top_bar": [],
            "parts": {
                "title": {
                    "size": "title",
                    "subtitle": "hint",
                    "crumb": "above",
                    "facts": "line",
                },
                "tabs": {},
                "filters": {"order": "period_first", "name_when_stuck": True},
                "views": {},
                "freshness": {"size": "chip"},
                "actions": {"labels": "auto", "counts": "shown"},
                "questions": {},
            },
        },
        "tablet": {
            "top": [
                {
                    "row": "controls",
                    "sticky": True,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["filters", "views"],
                    "middle": [],
                    "end": ["freshness", "actions"],
                },
                {
                    "row": "heading",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["title"],
                    "middle": [],
                    "end": [],
                },
                {
                    "row": "tabs",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["tabs"],
                    "middle": [],
                    "end": [],
                },
            ],
            "body": {"scroll": "page"},
            "below": ["questions"],
            "top_bar": ["actions.save"],
            "parts": {
                "title": {
                    "size": "title",
                    "subtitle": "hint",
                    "crumb": "above",
                    "facts": "line",
                },
                "tabs": {},
                "filters": {"order": "period_first", "name_when_stuck": True},
                "views": {},
                "freshness": {"size": "chip"},
                "actions": {"labels": "auto", "counts": "shown"},
                "questions": {},
            },
        },
        "phone": {
            "top": [
                {
                    "row": "controls",
                    "sticky": False,
                    "scroll": "sideways",
                    "class": [],
                    "start": ["filters", "views", "freshness"],
                    "middle": [],
                    "end": ["actions"],
                },
                {
                    "row": "heading",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["title"],
                    "middle": [],
                    "end": [],
                },
                {
                    "row": "tabs",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": [],
                    "start": ["tabs"],
                    "middle": [],
                    "end": [],
                },
            ],
            "body": {"scroll": "page"},
            "below": ["questions"],
            "top_bar": ["actions.save"],
            "parts": {
                "title": {
                    "size": "title",
                    "subtitle": "hint",
                    "crumb": "above",
                    "facts": "line",
                },
                "tabs": {},
                "filters": {"order": "period_first", "name_when_stuck": True},
                "views": {},
                "freshness": {"size": "chip"},
                "actions": {"labels": "icons", "counts": "hidden"},
                "questions": {},
            },
        },
    },
}

FILL = {
    "name": "fill",
    "widths": {
        "desktop": {
            "top": [
                {
                    "row": "bar",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": ["mb-bar"],
                    "start": ["title", "tabs"],
                    "middle": ["filters", "views", "freshness"],
                    "end": ["actions"],
                }
            ],
            "body": {"scroll": "block"},
            "below": [],
            "top_bar": [],
            "parts": {
                "title": {
                    "size": "heading",
                    "subtitle": "hint",
                    "crumb": "inline",
                    "facts": "inline",
                },
                "tabs": {},
                "filters": {"order": "as_listed", "name_when_stuck": False},
                "views": {},
                "freshness": {"size": "chip"},
                "actions": {"labels": "words", "counts": "shown"},
                "questions": {},
            },
        },
        "tablet": {
            "top": [
                {
                    "row": "bar",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": ["mb-bar"],
                    "start": ["title", "tabs"],
                    "middle": ["filters", "views", "freshness"],
                    "end": ["actions"],
                }
            ],
            "body": {"scroll": "block"},
            "below": [],
            "top_bar": ["actions.save"],
            "parts": {
                "title": {
                    "size": "heading",
                    "subtitle": "hint",
                    "crumb": "inline",
                    "facts": "inline",
                },
                "tabs": {},
                "filters": {"order": "as_listed", "name_when_stuck": False},
                "views": {},
                "freshness": {"size": "chip"},
                "actions": {"labels": "words", "counts": "shown"},
                "questions": {},
            },
        },
        "phone": {
            "top": [
                {
                    "row": "bar",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": ["mb-bar"],
                    "start": ["title"],
                    "middle": [],
                    "end": ["actions"],
                },
                {
                    "row": "tabs",
                    "sticky": False,
                    "scroll": "wrap",
                    "class": ["mb-bar"],
                    "start": ["tabs"],
                    "middle": [],
                    "end": [],
                },
                {
                    "row": "controls",
                    "sticky": False,
                    "scroll": "sideways",
                    "class": ["mb-bar"],
                    "start": ["filters", "views", "freshness"],
                    "middle": [],
                    "end": [],
                },
            ],
            "body": {"scroll": "block"},
            "below": [],
            "top_bar": ["actions.save"],
            "parts": {
                "title": {
                    "size": "heading",
                    "subtitle": "hint",
                    "crumb": "inline",
                    "facts": "inline",
                },
                "tabs": {},
                "filters": {"order": "as_listed", "name_when_stuck": False},
                "views": {},
                "freshness": {"size": "chip"},
                "actions": {"labels": "icons", "counts": "hidden"},
                "questions": {},
            },
        },
    },
}


def test_standard_resolves_to_three_complete_widths() -> None:
    assert resolve_layout("standard") == STANDARD


def test_fill_resolves_to_three_complete_widths() -> None:
    assert resolve_layout("fill") == FILL


def test_a_resolved_layout_is_a_copy() -> None:
    resolve_layout("standard")["widths"]["desktop"]["body"]["scroll"] = "block"
    assert resolve_layout("standard")["widths"]["desktop"]["body"] == {"scroll": "page"}


def test_an_unknown_layout_names_the_known_ones() -> None:
    with pytest.raises(ValueError, match="standard, fill"):
        core_layout("wide")
    with pytest.raises(ValueError, match="standard, fill"):
        resolve_layout("wide")


def test_the_resolved_file_the_typescript_tests_read_is_what_build_resolves() -> None:
    resolved = json.loads((ROOT / "packages/layouts/resolved.json").read_bytes())
    assert resolved == {name: resolve_layout(name) for name in NAMES}


@pytest.mark.parametrize("name", ["standard", "fill"])
def test_the_shipped_copy_equals_the_package_file(name: str) -> None:
    source = ROOT / "packages/layouts" / f"{name}.yml"
    shipped = ROOT / "apps/cli/src/metrics_book/assets/layouts" / f"{name}.yml"
    assert shipped.read_bytes() == source.read_bytes()
