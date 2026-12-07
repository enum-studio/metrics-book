"""The look's `material` (docs/specs/2026-12-07-design-kit.md, K10): `solid`, or
`glass` on the app's floating layer, Apple's regular material built in CSS.

The glass takes no opacity from the project. Its ground is `surface` (in dark mode
`surface-raised`, so it stays lighter than what it floats over) mixed with
transparency, and the transparency is computed per palette and mode: the lowest step
at which `ink-muted` keeps 4.5:1 on the ground blended over every role that can sit
behind it. A palette that needs 100 percent draws solid glass, and `mb brand check`
names the role that forced it. No render is needed to prove it.

Glass is never content: these tokens reach the app through look.css alone, never a
report's look block or a custom block's frame.
"""

import math
from collections.abc import Iterator, Mapping
from dataclasses import dataclass

from metrics_book.brand import Settings
from metrics_book.brand.look import MATERIALS, with_defaults
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import Finding, Palette
from metrics_book.palettes.colour import contrast, over
from metrics_book.palettes.suggest import nearest

# The opacities the ground may take, most transparent first; 100 is solid.
STEPS = (72, 80, 88, 100)
LEGIBLE = 4.5
# The role the ground is mixed from in each mode.
GROUND = {"light": "surface", "dark": "surface-raised"}
# What can sit behind the floating layer as a large area of one colour as content
# scrolls under it: the grounds, the accent and the chart series. Not `ink`: text is
# thin strokes, which the blur averages into the ground around them, so it is never
# one colour under the glass.
BEHIND = (
    "page",
    "surface",
    "sunken",
    "accent",
    *(f"cat-{n}" for n in range(1, 9)),
    "current",
    "previous",
    "plan",
)
# Apple's regular material: a wide blur that lifts the colour of what is behind.
BLUR = "blur(20px) saturate(1.6)"
# The hairline in `border`, and the specular rim along the top edge: a light line
# drawn over the hairline, strong on a light ground and faint on a dark one.
RIM = "light-dark(rgb(255 255 255 / 0.7), rgb(255 255 255 / 0.1))"
EDGE = f"inset 0 1px 0 0 {RIM}, inset 0 0 0 1px var(--mb-border)"


@dataclass(frozen=True)
class Opacity:
    """A mode's glass: the percent its ground keeps, and the role that kept it from
    the step below (none when the lowest step passes)."""

    percent: int
    forced_by: str | None
    # ink-muted's least contrast on the ground at that percent, over every role.
    contrast: float


def material(settings: Settings) -> str:
    """The material the settings name: solid when unset. check_look holds it to
    MATERIALS before this runs; anything else draws solid."""
    chosen = with_defaults(settings).get("material", "solid")
    return chosen if chosen in MATERIALS else "solid"


def _least(colours: Mapping[str, str], base: str, percent: int) -> tuple[float, str]:
    """ink-muted's least contrast on the ground at percent, and the role behind it.
    A role with alpha is drawn over the page first, as the app draws it."""
    page = over(colours["page"], "#ffffff")
    ground = over(colours[base], page)
    # Rounded down, so the check never draws more opaque than the browser does.
    alpha = f"{math.floor(percent * 255 / 100):02x}"
    least, worst = math.inf, BEHIND[0]
    for role in BEHIND:
        mixed = over(f"{ground}{alpha}", over(colours[role], page))
        ratio = contrast(over(colours["ink-muted"], mixed), mixed)
        if ratio < least:
            least, worst = ratio, role
    return least, worst


def opacity(mode: str, colours: Mapping[str, str]) -> Opacity:
    """The lowest step at which ink-muted keeps 4.5:1 on the glass over every role
    behind it, in one mode of a palette."""
    forced_by: str | None = None
    for percent in STEPS[:-1]:
        least, worst = _least(colours, GROUND[mode], percent)
        if least >= LEGIBLE:
            return Opacity(percent, forced_by, math.floor(least * 100) / 100)
        forced_by = worst
    least, _ = _least(colours, GROUND[mode], STEPS[-1])
    return Opacity(STEPS[-1], forced_by, math.floor(least * 100) / 100)


def opacities(palette: Palette) -> dict[str, Opacity]:
    return {mode: opacity(mode, palette[mode]) for mode in palette}


def ground(mode: str, percent: int) -> str:
    return f"color-mix(in srgb, var(--mb-{GROUND[mode]}) {percent}%, transparent)"


def tokens(palette: Palette) -> dict[str, str]:
    """The glass's three tokens, `--mb-` left off, for look.css's :root. The ground
    follows the mode through light-dark(), which reads the color-scheme the theme
    sets with it, so look.css keeps to :root and both modes share one name."""
    chosen = opacities(palette)
    mixes = {mode: ground(mode, found.percent) for mode, found in chosen.items()}
    value = (
        f"light-dark({mixes['light']}, {mixes['dark']})"
        if len(mixes) == 2
        else next(iter(mixes.values()))
    )
    return {"material-ground": value, "material-blur": BLUR, "material-edge": EDGE}


def warnings(settings: Settings, palette: Palette) -> Iterator[Finding]:
    """brand.material.opaque for each mode whose glass draws solid, when the look
    asks for glass. It measures ink-muted's contrast at the last translucent step
    over the role that forced it, and suggests the nearest ink-muted that passes."""
    if material(settings) != "glass":
        return
    for mode, found in opacities(palette).items():
        if found.percent < STEPS[-1]:
            continue
        colours = palette[mode]
        least, role = _least(colours, GROUND[mode], STEPS[-2])
        yield Finding(
            f"{mode}: the glass draws solid, since ink-muted falls below "
            f"{LEGIBLE:g}:1 on it over {role} at {STEPS[-2]} percent",
            Refusal(
                codes.BRAND_MATERIAL_OPAQUE,
                f"{mode}.ink-muted",
                math.floor(least * 100) / 100,
                f">= {LEGIBLE:g}:1 on the glass at {STEPS[-2]} percent over "
                f"every role behind it; {role} is the least",
                _legible_ink_muted(colours, GROUND[mode])
                or f"give {mode} a {role} nearer the {GROUND[mode]}",
            ),
            warning=True,
        )


def _legible_ink_muted(colours: Mapping[str, str], base: str) -> str | None:
    """The nearest ink-muted at its hue and chroma that keeps 4.5:1 on the glass at
    the last translucent step over every role behind it. The palette core steps its
    lightness both ways, so a light ground gets a darker one and a dark ground a
    lighter one."""
    page = over(colours["page"], "#ffffff")
    start = over(colours["ink-muted"], over(colours[base], page))

    def passes(candidate: str) -> bool:
        trial = {**colours, "ink-muted": candidate}
        return _least(trial, base, STEPS[-2])[0] >= LEGIBLE

    return nearest(start, "lightness", passes)
