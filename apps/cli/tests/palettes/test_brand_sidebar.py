"""The sidebar in the brand's colour: readable for every accent, served in palette.css
alone, and never a report's, a print's or the sign-in panel's."""

import colorsys
import re
from collections.abc import Iterator

import pytest

from metrics_book.palettes import SIDEBAR_ROLES, resolve
from metrics_book.palettes.brand_sidebar import GROUNDS, derive, tint
from metrics_book.palettes.colour import contrast, oklch, over, tone_of
from metrics_book.palettes.render import block, stylesheet
from metrics_book.palettes.rules import SIDEBAR_PAIRS

CORE = ("bottle", "fjord", "graphite", "harbor", "iris")
MODES = ("light", "dark")


def accents() -> Iterator[str]:
    """Every hue in steps of ten degrees, from near black to near white and from grey
    to as strong as sRGB goes."""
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
        colours = derive(mode, accent)
        for ground in under(colours):
            for role, on, least in pairs:
                behind = ground if on == "surface" else over(colours[on], ground)
                ratio = contrast(over(colours[role], behind), behind)
                assert ratio >= least, (accent, role, on, ground, ratio)


@pytest.mark.parametrize("mode", MODES)
def test_the_sidebar_is_deep_and_keeps_the_brands_hue(mode: str) -> None:
    for accent in ("#c8102e", "#1b2a6b", "#1f4a3a", "#ffd400", "#5445bc"):
        colours = derive(mode, accent)
        for role in ("surface", "sidebar-glow"):
            tone, _, most = GROUNDS[mode][role]
            assert tone_of(colours[role]) == pytest.approx(tone, abs=0.6)
            _, chroma, hue = oklch(colours[role])
            assert 0.02 < chroma <= most + 0.005
            assert hue == pytest.approx(oklch(accent)[2], abs=0.12)
    dark, light = derive("dark", "#c8102e"), derive("light", "#c8102e")
    assert oklch(dark["surface"])[0] < oklch(light["surface"])[0]


def test_a_grey_brand_gets_a_grey_sidebar() -> None:
    assert oklch(derive("light", "#141414")["surface"])[1] < 0.005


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
    derived = {mode: derive(mode, palette[mode]["accent"]) for mode in palette}
    ground = tint(palette["light"])
    assert ground is not None
    return stylesheet(palette, derived=derived, tint=ground), derived, ground


def rule(css: str, selector: str) -> dict[str, str]:
    found = re.search(rf"^{re.escape(selector)} \{{\n(.*?)^\}}", css, re.M | re.S)
    assert found, selector
    return dict(re.findall(r"--mb-([a-z-]+): ([^;]+);", found[1]))


def test_palette_css_holds_the_sidebar_for_each_mode_and_the_tint_for_light() -> None:
    css, derived, ground = served()
    light, dark = rule(css, ".look-rail"), rule(css, ":root.dark .navigation-sidebar")
    extra = ("worse", "sidebar-glow", "sidebar-field", "sidebar-note")
    for role in (*SIDEBAR_ROLES, *extra):
        assert light[role] == derived["light"][role], role
        assert dark[role] == derived["dark"][role], role
    # In dark mode the phone's bar is the page's, its status texts too.
    bar = rule(css, ":root.dark .look-rail")
    palette = resolve.resolve("bottle")
    assert {role: bar[role] for role in ("surface", "worse")} == {
        role: palette["dark"][role] for role in ("surface", "worse")
    }
    assert rule(css, ":root")["ground"] == ground
    assert rule(css, ".dark")["ground"] == "initial"
    assert css.count("--mb-ground: initial;") == 2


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
