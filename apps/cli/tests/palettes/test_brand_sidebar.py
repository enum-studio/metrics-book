"""The sidebar in the brand's colour: readable for every accent, served in palette.css
alone, and never a report's, a print's or the sign-in panel's."""

import colorsys
import math
import re
from collections.abc import Iterator
from itertools import pairwise

import pytest

from metrics_book.palettes import SIDEBAR_ROLES, resolve
from metrics_book.palettes.brand_sidebar import GROUNDS, MUDDY, derive, tint
from metrics_book.palettes.colour import (
    contrast,
    fit,
    oklch,
    over,
    separation,
    to_hex,
    tone_of,
)
from metrics_book.palettes.render import block, stylesheet
from metrics_book.palettes.rules import SIDEBAR_PAIRS

CORE = ("bottle", "fjord", "graphite", "harbor", "iris")
MODES = ("light", "dark")


def at_hue(degrees: float, lightness: float = 0.7, chroma: float = 0.15) -> str:
    hue = math.radians(degrees)
    return to_hex(lightness, fit(lightness, chroma, hue), hue)


def accents() -> Iterator[str]:
    """Every hue in steps of ten degrees, from near black to near white and from grey
    to as strong as sRGB goes, and every degree from orange to olive."""
    first, last = MUDDY
    for degrees in range(first - 2, last + 3):
        for lightness, chroma in ((0.35, 0.05), (0.5, 0.1), (0.8, 0.17)):
            yield at_hue(degrees, lightness, chroma)
    for hue in range(36):
        for lightness in (0.0, 0.02, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.98, 1.0):
            for strength in (0.0, 0.1, 0.5, 1.0):
                rgb = colorsys.hls_to_rgb(hue / 36, lightness, strength)
                yield "#" + "".join(f"{round(255 * part):02x}" for part in rgb)


def under(colours: dict[str, str]) -> tuple[str, str]:
    """The darkest and the lightest colour the sidebar has behind its text."""
    return colours["surface"], colours["sidebar-glow"]


@pytest.mark.parametrize("mode", MODES)
def test_every_pair_holds_on_the_ground_and_on_the_glow_for_every_accent(
    mode: str,
) -> None:
    pairs = [pair for pair in SIDEBAR_PAIRS if "selected" not in "".join(pair[:2])]
    assert len(pairs) == 8
    # What the app draws beside them: a field's and the current item's own text, and
    # the status texts.
    pairs += [
        *(("ink", ground, 4.5) for ground in ("sidebar-field", "surface-raised")),
        ("ink-secondary", "sidebar-field", 4.5),
        ("ink-secondary", "nav-highlight", 4.5),
        ("sidebar-note", "nav-highlight", 4.5),
        ("accent", "nav-highlight", 4.5),
        ("accent", "sidebar-field", 4.5),
        ("surface", "worse", 4.5),
        *((status, "surface", 4.5) for status in ("better", "warning", "worse")),
    ]
    for accent in dict.fromkeys(accents()):
        # Dark mode's accent may be any colour: the current item's fill has to hold.
        colours = derive(mode, accent, accent)
        if "selected" in colours:
            fill, text = colours["selected"], colours["selected-ink"]
            assert contrast(text, fill) >= 4.5, (accent, fill, text)
        for ground in under(colours):
            for role, on, least in pairs:
                behind = ground if on == "surface" else over(colours[on], ground)
                ratio = contrast(over(colours[role], behind), behind)
                assert ratio >= least, (accent, role, on, ground, ratio)


@pytest.mark.parametrize("mode", MODES)
def test_the_sidebar_is_deep_and_keeps_the_brands_hue(mode: str) -> None:
    for accent in ("#c8102e", "#1b2a6b", "#1f4a3a", "#5445bc", "#be185d", "#8bc34a"):
        colours = derive(mode, accent, accent)
        assert "selected" not in colours
        for role in ("surface", "sidebar-glow"):
            tone, _, most = GROUNDS[mode][role]
            assert tone_of(colours[role]) == pytest.approx(tone, abs=0.6)
            _, chroma, hue = oklch(colours[role])
            assert 0.02 < chroma <= most + 0.005
            assert hue == pytest.approx(oklch(accent)[2], abs=0.12)
    dark, light = (derive(each, "#c8102e", "#ffb4b0") for each in ("dark", "light"))
    assert oklch(dark["surface"])[0] < oklch(light["surface"])[0]


def test_a_grey_brand_gets_a_grey_sidebar() -> None:
    colours = derive("light", "#141414", "#f0f0ef")
    assert oklch(colours["surface"])[1] < 0.005
    # A grey's hue comes out as yellow's: its sidebar is a grey one all the same.
    assert tone_of(colours["surface"]) == pytest.approx(21.5, abs=0.6)
    assert "selected" not in colours


@pytest.mark.parametrize("mode", MODES)
def test_an_orange_or_yellow_brand_gets_a_near_black_sidebar_and_a_bright_item(
    mode: str,
) -> None:
    for accent in ("#f28c28", "#ff9800", "#ffd400", "#ffb300", "#808000", "#cddc39"):
        colours = derive(mode, accent, accent)
        assert oklch(colours["surface"])[1] < 0.03, accent
        assert tone_of(colours["surface"]) < 14, accent
        assert oklch(colours["selected"])[2] == pytest.approx(
            oklch(accent)[2], abs=0.05
        )
        assert colours["selected-ink"] == colours["surface"]
    # Light mode's accent is often too deep, and dark mode's is the brand's bright one.
    assert derive(mode, "#5c4b00", "#ffd400")["selected"] == "#ffd400"
    # A dark mode accent too deep for dark text is lifted at its own hue.
    lifted = derive(mode, "#ffd400", "#5c4b00")["selected"]
    assert oklch(lifted)[2] == pytest.approx(oklch("#5c4b00")[2], abs=0.05)


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("role", ["surface", "sidebar-glow"])
def test_the_ground_changes_little_from_one_hue_to_the_next(
    mode: str, role: str
) -> None:
    first, last = MUDDY
    grounds = [
        derive(mode, at_hue(degrees), "#ffd400")[role]
        for degrees in range(first - 5, last + 6)
    ]
    # OKLab distance times 100, a degree of hue apart: about the least the eye sees.
    assert max(separation(a, b) for a, b in pairwise(grounds)) < 2.5


@pytest.mark.parametrize("name", CORE)
def test_the_tint_carries_the_pages_greys_and_status_texts(name: str) -> None:
    light = resolve.resolve(name)["light"]
    ground = tint(light)
    assert ground is not None and tone_of(ground) == pytest.approx(95.5, abs=0.6)
    for role in ("ink", "ink-secondary", "ink-muted", "better", "worse", "warning"):
        assert contrast(light[role], ground) >= 4.5, role


def test_the_tint_gives_way_to_a_palettes_own_greys() -> None:
    light = dict(resolve.resolve("bottle")["light"])
    # 4.6:1 on white: a lighter ground than the usual one, or none at all.
    faint = tint(light | {"ink-muted": "#747474"})
    assert faint is not None and contrast("#747474", faint) >= 4.5
    assert tone_of(faint) > tone_of(tint(light) or "")
    assert tint(light | {"ink-muted": "#808080"}) is None


def served(name: str = "bottle") -> tuple[str, dict[str, dict[str, str]], str]:
    palette = resolve.resolve(name)
    bright = palette["dark"]["accent"]
    derived = {mode: derive(mode, palette[mode]["accent"], bright) for mode in palette}
    ground = tint(palette["light"])
    assert ground is not None
    return stylesheet(palette, derived=derived, tint=ground), derived, ground


def rule(css: str, selector: str) -> dict[str, str]:
    found = re.search(rf"^{re.escape(selector)} \{{\n(.*?)^\}}", css, re.M | re.S)
    assert found, selector
    return dict(re.findall(r"--mb-([a-z-]+): ([^;]+);", found[1]))


def test_palette_css_holds_the_sidebar_for_each_mode_and_the_tint_for_light() -> None:
    css, derived, ground = served()
    # In dark mode the phone's bar has the sidebar's colours too, as in light mode.
    light, dark = rule(css, ".look-rail"), rule(css, ":root.dark .look-rail")
    assert ".navigation-sidebar" not in css
    extra = ("worse", "sidebar-glow", "sidebar-field", "sidebar-note")
    for role in (*SIDEBAR_ROLES, *extra):
        assert light[role] == derived["light"][role], role
        assert dark[role] == derived["dark"][role], role
    assert rule(css, ":root")["ground"] == ground
    assert rule(css, ".dark")["ground"] == "initial"
    assert css.count("--mb-ground: initial;") == 2


def test_a_brand_with_dark_mode_only_has_its_colour_on_the_bar_too() -> None:
    dark = {"dark": resolve.resolve("bottle")["dark"]}
    derived = {"dark": derive("dark", dark["dark"]["accent"], dark["dark"]["accent"])}
    css = stylesheet(dark, derived=derived)
    assert rule(css, ".look-rail")["surface"] == derived["dark"]["surface"]


def test_the_current_items_fill_is_served_with_its_own_text() -> None:
    palette = resolve.resolve("bottle")
    derived = {
        "light": derive("light", "#ffd400", "#ffd400"),
        "dark": derive("dark", "#c8102e", "#ffd400"),
    }
    css = stylesheet(palette, derived=derived)
    light, dark = rule(css, ".look-rail"), rule(css, ":root.dark .look-rail")
    text = derived["light"]["surface"]
    assert light["sidebar-selected"] == "#ffd400"
    assert light["sidebar-selected-ink"] == light["sidebar-selected-note"] == text
    assert light["sidebar-selected-icon"] == "initial"
    # Dark mode takes nothing of it over.
    assert dark["sidebar-selected"] == dark["sidebar-selected-note"] == "initial"
    assert "--mb-selected:" not in css and "--mb-selected-ink:" not in css


def test_the_sign_in_panel_and_the_pages_own_roles_do_not_change() -> None:
    css, _, _ = served()
    before = stylesheet(resolve.resolve("bottle"))
    assert ".night" not in css
    for selector in (":root", ".dark"):
        own = {k: v for k, v in rule(css, selector).items() if k != "ground"}
        assert own == rule(before, selector)


def test_a_report_never_carries_the_derived_sidebar() -> None:
    """A report's block is made from the palette alone, which never holds a derived
    role: the sidebar is handed to palette.css beside it."""
    palette = resolve.resolve("bottle")
    text = block("bottle", palette)
    assert not re.search(r"--mb-(sidebar|ground)", text)
