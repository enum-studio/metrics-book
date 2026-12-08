"""The palettes the access pages are measured under in Chromium
(apps/api/src/brand/access-css_security_test.ts): each blanks pairs of roles the
rules do not measure, passes every rule, and is what mb build would write. So that
test is of what a commit can really do, not of a palette mb check would stop.

blank-grounds and blank-on-page were drawn at project format 1, before dark grounds
had to grow lighter: they stay, a harder case than a format 2 project can reach,
and fail that one rule alone. Their -format-2 pair blanks as much as format 2
allows. In dark the surface sits one step above a black page; blank-on-page's grey
page cannot stay under its surface, since the rules' own fix lifts the surface to
#777777, leaving white ink at 4.47:1. So in dark its page is black, and worse and
accent equal the page in light only."""

import re
from pathlib import Path

import pytest

from metrics_book.palettes import Palette
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.render import stylesheet
from metrics_book.palettes.rules import check

FOLDER = Path(__file__).resolve().parents[4] / "apps/api/test/hostile-palettes"
ROLE = re.compile(r"--mb-([a-z0-9-]+): (#[0-9a-f]+);")
BLANKED = {
    "blank-grounds": [("ink", "surface-raised"), ("ink", "warning-soft")],
    "blank-on-page": [
        ("ink", "surface-raised"),
        ("ink", "sunken"),
        ("ink", "warning-soft"),
        ("worse", "page"),
        ("accent", "page"),
    ],
    "blank-grounds-format-2": [("ink", "surface-raised"), ("ink", "warning-soft")],
    "blank-on-page-format-2": [
        ("ink", "surface-raised"),
        ("ink", "sunken"),
        ("ink", "warning-soft"),
    ],
}
BLANKED_IN_LIGHT = {"blank-on-page-format-2": [("worse", "page"), ("accent", "page")]}
# What each format 1 palette breaks at format 2: its dark surface is no lighter
# than its page. Exactly this, so any other rule that starts refusing them fails.
FORMAT_1 = {
    "blank-grounds": [("palette.grounds.order", "dark.surface")],
    "blank-on-page": [("palette.grounds.order", "dark.surface")],
}


def parsed(text: str) -> Palette:
    light, dark = text.split(".dark {")
    return {"light": dict(ROLE.findall(light)), "dark": dict(ROLE.findall(dark))}


@pytest.mark.parametrize(("name", "blanked"), BLANKED.items())
def test_a_palette_can_blank_what_the_rules_do_not_measure_and_still_pass(
    name: str, blanked: list[tuple[str, str]]
) -> None:
    text = (FOLDER / f"{name}.css").read_text()
    palette = parsed(text)

    found = [(f.refusal.code, f.refusal.field) for f in check(palette)]
    assert found == FORMAT_1.get(name, [])
    assert stylesheet(palette) == text
    for colours in palette.values():
        for role, ground in blanked:
            assert contrast(colours[role], colours[ground]) == 1
    for role, ground in BLANKED_IN_LIGHT.get(name, []):
        assert contrast(palette["light"][role], palette["light"][ground]) == 1
