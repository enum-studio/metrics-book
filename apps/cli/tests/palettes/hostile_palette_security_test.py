"""The palettes the access pages are measured under in Chromium
(apps/api/src/brand/access-css_security_test.ts): each blanks pairs of roles the
rules do not measure, passes every rule, and is what mb build would write. So that
test is of what a commit can really do, not of a palette mb check would stop."""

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

    assert check(palette) == []
    assert stylesheet(palette) == text
    for colours in palette.values():
        for role, ground in blanked:
            assert contrast(colours[role], colours[ground]) == 1
