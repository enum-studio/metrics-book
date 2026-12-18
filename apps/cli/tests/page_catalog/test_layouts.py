"""The core's layouts resolve to the shapes packages/layouts/README.md describes."""

import json
from pathlib import Path
from typing import Any

import pytest

from metrics_book.layouts import (
    NAMES,
    PART_DEFAULTS,
    core_layout,
    resolve_document,
    resolve_layout,
)

ROOT = Path(__file__).resolve().parents[4]

# A made-up layout that leaves out all it can.
WRITTEN = {
    "label": "Made up",
    "top": [{"row": "bar", "class": "mb-bar  quiet", "start": ["title"]}],
    "body": {"scroll": "block"},
    "below": ["questions"],
    "parts": {"title": {"size": "heading"}},
    "tablet": {
        "top": [{"row": "wide", "start": ["title", "tabs"]}],
        "body": {"scroll": "page"},
        "top_bar": ["actions.save"],
        "parts": {"title": {"crumb": "inline"}},
    },
    "phone": {
        "top": [{"row": "tabs", "sticky": True, "end": ["tabs"]}],
        "below": [],
        "parts": {"title": {"size": "title"}},
    },
}


@pytest.fixture
def widths() -> dict[str, Any]:
    return resolve_document("made-up", WRITTEN)["widths"]


def test_desktop_is_the_file_with_every_gap_filled(widths: dict[str, Any]) -> None:
    desktop = widths["desktop"]
    assert desktop["top"] == [
        {
            "row": "bar",
            "sticky": False,
            "scroll": "wrap",
            "class": ["mb-bar", "quiet"],
            "start": ["title"],
            "middle": [],
            "end": [],
        }
    ]
    assert desktop["body"] == {"scroll": "block"}
    assert desktop["below"] == ["questions"]
    assert desktop["top_bar"] == []
    assert desktop["parts"] == {
        **PART_DEFAULTS,
        "title": {**PART_DEFAULTS["title"], "size": "heading"},
    }


def test_tablet_is_desktop_with_its_changes(widths: dict[str, Any]) -> None:
    desktop, tablet = widths["desktop"], widths["tablet"]
    assert tablet["top_bar"] == ["actions.save"]
    assert tablet["parts"]["title"] == {
        **desktop["parts"]["title"],
        "crumb": "inline",
    }
    assert [row["row"] for row in tablet["top"]] == ["wide"]
    assert tablet["body"] == {"scroll": "page"}
    assert tablet["below"] == desktop["below"]


def test_phone_is_tablet_with_its_changes(widths: dict[str, Any]) -> None:
    tablet, phone = widths["tablet"], widths["phone"]
    assert [row["row"] for row in phone["top"]] == ["tabs"]
    assert phone["below"] == []
    assert phone["parts"]["title"] == {**tablet["parts"]["title"], "size": "title"}
    for key in ("body", "top_bar"):
        assert phone[key] == tablet[key]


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
