"""The custom block frame's fixtures against what mb build writes.

look.fixture.json is the kit of one project, which the frame's tests draw.
look.emitted.json is every name and value `frame()` can emit, over every font pin,
core palette and look choice; look.test.tsx holds each to look.ts's rule. The rule
is checked where it lives, in TypeScript, and this test keeps the list current, so
a new token shape fails here until the list is written again, then there if look.ts
would refuse it.

Write both files again with `uv run python apps/cli/tests/dev/test_look_frame.py`,
then `mb fmt`.
"""

import itertools
import json
from pathlib import Path

from metrics_book.brand.fonts import PINS
from metrics_book.brand.tokens import (
    CASES,
    CHOSEN,
    DENSITY,
    SHADOWS,
    TOOLTIP,
    frame,
)
from metrics_book.palettes.resolve import CORE, resolve

CUSTOM = Path(__file__).parents[3] / "web/src/pages/blocks/custom"
FIXTURE = CUSTOM / "look.fixture.json"
EMITTED = CUSTOM / "look.emitted.json"
SETTINGS = {"palette": "bottle", "radius": {"card": 6}, "shadow": {"card": "raised"}}
# A project's own faces: the longest family name and every weight, style and type.
OWN = {
    "text": {"family": "A" * 64, "files": "brand/fonts/a-*"},
    "display": {"family": "Acme_Display-2", "files": "brand/fonts/acme-display-2-*"},
}
OWN_FILES = {
    f"fonts/{name}": b""
    for name in (
        "a-100.woff2",
        "a-regular.woff",
        "a-bold-italic.ttf",
        "acme-display-2-900-italic.otf",
    )
}


def fixture() -> dict[str, object]:
    return frame(SETTINGS, resolve("bottle"), {})


def emitted() -> dict[str, object]:
    values: dict[str, set[str]] = {}
    fonts: dict[str, dict[str, str]] = {}
    own = frame({"fonts": OWN}, resolve("bottle"), OWN_FILES)
    for mode in own["tokens"].values():
        for name, value in mode.items():
            values.setdefault(name, set()).add(value)
    # A KPI case the project sets adds one token; every other look leaves it out.
    for kpi_case in CASES:
        kit = frame(
            {"fonts": {"labels": {"kpi_case": kpi_case}}}, resolve("bottle"), {}
        )
        for mode in kit["tokens"].values():
            for name, value in mode.items():
                values.setdefault(name, set()).add(value)
    # Each choice of the look that adds tokens of its own.
    for part, key, choice in CHOSEN:
        made: dict[str, object] = (
            {"fonts": {key: choice}}
            if part == "fonts"
            else {"components": {part: {key: choice}}}
        )
        kit = frame(made, resolve("bottle"), {})
        for mode in kit["tokens"].values():
            for name, value in mode.items():
                values.setdefault(name, set()).add(value)
    for palette in sorted(path.stem for path in CORE.glob("*.yml")):
        colours = resolve(palette)
        for font, shadow, density, case, radius, tooltip in itertools.product(
            PINS, SHADOWS["light"], DENSITY, CASES, (0, 10, "pill"), TOOLTIP
        ):
            kit = frame(
                {
                    "palette": palette,
                    "font": font,
                    "fonts": {"display": font, "labels": {"case": case}},
                    "shadow": {"card": shadow},
                    "density": density,
                    "radius": {"card": radius, "control": radius},
                    "components": {"tooltip": {"style": tooltip}},
                },
                colours,
                {},
            )
            for mode in kit["tokens"].values():
                for name, value in mode.items():
                    values.setdefault(name, set()).add(value)
            for link in kit["fonts"]:
                fonts[link["href"]] = link
    return {
        "tokens": {name: sorted(found) for name, found in sorted(values.items())},
        "fonts": [fonts[href] for href in sorted(fonts)],
        "faces": own["faces"],
    }


def test_the_frame_fixture_is_the_kit_mb_build_writes() -> None:
    assert json.loads(FIXTURE.read_text()) == fixture(), __doc__


def test_the_emitted_list_holds_every_value_frame_can_write() -> None:
    assert json.loads(EMITTED.read_text()) == emitted(), __doc__


if __name__ == "__main__":
    for path, document in ((FIXTURE, fixture()), (EMITTED, emitted())):
        path.write_text(json.dumps(document, indent=2) + "\n")
