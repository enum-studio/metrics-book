"""The status colours as one family: better, warning and worse, their text and their
soft grounds, derived from one amber (docs/design/palettes.md, The status trio).

The three texts share one OKLCH lightness and one chroma, the most all three hues
hold in sRGB up to the anchor's; only the hue changes. Light mode takes the anchor's
own lightness; dark mode takes DARK_LIGHTNESS (below). The three grounds do the
same at the anchor ground's lightness and chroma. Every text reads at 4.5:1 on its
ground and on the surface: a ground that would fall short moves towards the surface,
and texts that would fall short on the surface move away from it together. The
resolver fills a palette's unset status roles from this on the palette's own
surface, and mb brand theme calls it on the theme's; no core role is a hand-picked
hex.
"""

import math
from itertools import combinations

from metrics_book.palettes.colour import (
    contrast,
    fit,
    oklch,
    over,
    separation,
    to_hex,
)

# The shared amber (packages/tokens, --load-warning) and the grounds it sits on.
ANCHOR = {"light": "#905f00", "dark": "#f2be55"}
ANCHOR_GROUND = {"light": "#fcf0e0", "dark": "#3a2c18"}
# Dark text lightness. The amber's own 0.83 is so light that a red at that
# lightness, held to the chroma every hue shares, reads as salmon. At 0.78 the red
# keeps enough chroma to read as red while the amber stays close to the shared
# tokens' #f2be55. Light mode keeps the anchor's lightness.
DARK_LIGHTNESS = 0.78
# Hues in degrees: a green that reads as good and a red that reads as bad, at
# the shared lightness. The warning keeps the anchor's own hue.
HUES = {"better": 150.0, "worse": 27.0}
STATUSES = ("better", "warning", "worse")
# The six roles trio returns, which a palette that does not set them inherits.
TRIO_ROLES = tuple(r for s in STATUSES for r in (s, f"{s}-soft"))
TEXT_CONTRAST = 4.5
STEP = 0.0025
# The fills of a value's meaning: bad, watch, fine. The trio's texts share one
# lightness, so its red and green look alike to a reader who does not tell the hues
# apart. A fill needs no 4.5:1, so each has a lightness of its own: every pair keeps
# the separation rules.py asks of neighbouring categories, also under protan and
# deutan, each reads at a mark's 3:1 on a card, and the bad one stays as light as
# that allows, so it reads as red.
TONE_LIGHTNESS = {"light": (0.44, 0.67, 0.54), "dark": (0.62, 0.78, 0.78)}
TONE_CHROMA = (0.13, 0.15, 0.10)
WATCH_HUE = 70.0
# The least distance of two tones, by vision; rules.py holds the categories to the same.
TONE_SEPARATION = {None: 15.0, "protan": 8.0, "deutan": 8.0}


def _same_chroma(lightness: float, chroma: float, hues: dict[str, float]) -> float:
    """The most chroma, up to chroma, that sRGB holds at every hue."""
    return min(fit(lightness, chroma, hue) for hue in hues.values())


def trio(
    mode: str,
    surface: str,
    anchor: str | None = None,
    ground: str | None = None,
) -> dict[str, str]:
    """better, warning and worse and each one's -soft ground for a mode, on surface,
    from the amber anchor and its ground (the shared amber unless given)."""
    shared = anchor is None
    anchor = anchor or ANCHOR[mode]
    ground = ground or ANCHOR_GROUND[mode]
    surface = over(surface, "#ffffff" if mode == "light" else "#000000")
    lightness, chroma, warning_hue = oklch(anchor)
    if shared and mode == "dark":
        lightness = DARK_LIGHTNESS
    hues = {
        "better": math.radians(HUES["better"]),
        "warning": warning_hue,
        "worse": math.radians(HUES["worse"]),
    }
    away = -STEP if mode == "light" else STEP

    def texts(lightness: float) -> dict[str, str]:
        common = _same_chroma(lightness, chroma, hues)
        if common >= chroma and lightness == oklch(anchor)[0]:
            # The anchor itself, not its round trip through OKLCH.
            return {
                role: anchor if role == "warning" else to_hex(lightness, chroma, hue)
                for role, hue in hues.items()
            }
        return {role: to_hex(lightness, common, hue) for role, hue in hues.items()}

    found = texts(lightness)
    while any(contrast(c, surface) < TEXT_CONTRAST for c in found.values()):
        lightness += away
        if not 0 < lightness < 1:
            break
        found = texts(lightness)

    ground_lightness, ground_chroma, _ = oklch(ground)
    toward = -away

    def grounds(lightness: float) -> dict[str, str]:
        common = _same_chroma(lightness, ground_chroma, hues)
        return {role: to_hex(lightness, common, hue) for role, hue in hues.items()}

    soft = grounds(ground_lightness)
    while any(contrast(found[r], soft[r]) < TEXT_CONTRAST for r in STATUSES):
        ground_lightness += toward
        if not 0 < ground_lightness < 1:
            break
        soft = grounds(ground_lightness)
    return {
        role: colour
        for status in STATUSES
        for role, colour in ((status, found[status]), (f"{status}-soft", soft[status]))
    }


def told_apart(colours: tuple[str, ...]) -> bool:
    """Whether every two of colours keep TONE_SEPARATION in each kind of vision."""
    return all(
        separation(first, second, vision) >= least
        for first, second in combinations(colours, 2)
        for vision, least in TONE_SEPARATION.items()
    )


def tones(mode: str, better: str, worse: str) -> dict[str, str]:
    """tone-bad, tone-watch and tone-fine for a mode: the hues of the palette's own
    worse and better around one amber. A brand whose two hues cannot be told apart
    this way gets the core's red and green."""

    def fills(bad: tuple[float, float], fine: tuple[float, float]) -> tuple[str, ...]:
        parts = (bad, (0.0, math.radians(WATCH_HUE)), fine)
        found = []
        for lightness, least, (chroma, hue) in zip(
            TONE_LIGHTNESS[mode], TONE_CHROMA, parts, strict=True
        ):
            held = fit(lightness, max(chroma, least), hue)
            found.append(to_hex(lightness, min(held, max(chroma, least)), hue))
        return tuple(found)

    own = fills(oklch(worse)[1:], oklch(better)[1:])
    if not told_apart(own):
        own = fills(
            (0.0, math.radians(HUES["worse"])), (0.0, math.radians(HUES["better"]))
        )
    return dict(zip(("tone-bad", "tone-watch", "tone-fine"), own, strict=True))
