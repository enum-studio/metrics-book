"""The sidebar in the brand's colour (docs/design/palettes.md, The sidebar in the
brand's colour): every role it draws with, derived from a mode's accent, and the faint
tint of the ground beside it in light mode.

Each role is a fixed tone at the accent's hue, as in mb brand theme, so one table gives
every brand the same contrast. The two grounds are the darkest and the lightest colour
the sidebar has: its surface, and the glow drawn over it. The text tones are chosen to
hold on both, and on the veils of white that mark a field and the current item.
"""

import math
from collections.abc import Mapping

from metrics_book.palettes.colour import at_tone, contrast, oklch, over
from metrics_book.palettes.status import STATUSES, TEXT_CONTRAST, trio

# (tone, share of the accent's chroma, most chroma) for the ground, the glow and what
# floats over the sidebar. The shares give Bottle the look its sidebar was picked in.
# The caps keep a loud brand deep: above them red and blue are signal colours over a
# surface this large. The glow stops at tone 34, where the quietest text still reads.
GROUNDS: dict[str, dict[str, tuple[float, float, float]]] = {
    "light": {
        "surface": (21.5, 0.85, 0.10),
        "sidebar-glow": (34, 1.1, 0.12),
        "surface-raised": (28, 0.85, 0.10),
    },
    "dark": {
        "surface": (13, 0.6, 0.07),
        "sidebar-glow": (24, 0.9, 0.09),
        "surface-raised": (20, 0.6, 0.07),
    },
}
# Orange and yellow have no deep tone: there a deep ground turns to brown or olive.
# There the grounds are near black with a trace of the hue, as (tone, most chroma), and
# the current item carries the brand's colour instead.
MUDDY = (28, 123)
NEAR_BLACK: dict[str, dict[str, tuple[float, float]]] = {
    "light": {
        "surface": (12, 0.012),
        "sidebar-glow": (22, 0.02),
        "surface-raised": (18, 0.014),
    },
    "dark": {
        "surface": (8, 0.01),
        "sidebar-glow": (17, 0.018),
        "surface-raised": (15, 0.012),
    },
}
# The degrees inside each edge, and the accent's chroma, over which a ground passes from
# one table to the other, so two close brands look alike. A grey's hue means nothing.
EASE_HUE, EASE_CHROMA = 10, (0.03, 0.06)
# The least tone of the current item's fill there, on which its dark text reads.
FILL = 62
# How many degrees of hue dark mode's accent may stand from this one and still be the
# same brand. A palette that sets only light's accent has another palette's in dark.
SAME_BRAND = 30
# The same in both modes, as both sidebars are dark: (tone, most chroma). They lean
# towards the brand and stay near white.
TEXTS = {
    "ink-secondary": (93, 0.02),
    "ink-muted": (80, 0.04),
    "input": (68, 0.05),
}
WHITE = "#ffffff"
# Veils of white, so the glow shows through them: the current item, a field, a hairline.
CURRENT, FIELD, HAIRLINE = "#ffffff24", "#ffffff1a", "#ffffff29"
# The ground beside the sidebar: (tone, most chroma), one step under a white sheet.
TINT = (95.5, 0.008)


def derive(mode: str, accent: str, bright: str) -> dict[str, str]:
    """The sidebar's roles for a mode, from its accent: SIDEBAR_ROLES, the status texts,
    and the glow, the field's ground and a marked row's count, which only a derived
    sidebar has. Controls are white with the ground as their text. Where the ground
    turns near black, SELECTED_ROLES too, from bright, dark mode's accent, where that is
    the same brand's."""
    _, chroma, hue = oklch(accent)
    muddy = _muddy(chroma, hue)
    grounds = {}
    for role, (tone, share, most) in GROUNDS[mode].items():
        night, trace = NEAR_BLACK[mode][role]
        own = min(chroma * share, most)
        grounds[role] = at_tone(
            tone + muddy * (night - tone),
            own + muddy * (min(own, trace) - own),
            hue,
        )
    texts = {
        role: at_tone(tone, min(chroma, most), hue)
        for role, (tone, most) in TEXTS.items()
    }
    statuses = trio("dark", grounds["sidebar-glow"])
    roles = {
        **grounds,
        **texts,
        **{status: statuses[status] for status in STATUSES},
        "ink": WHITE,
        "accent": WHITE,
        "accent-ink": grounds["surface"],
        "badge": WHITE,
        "badge-ink": grounds["surface"],
        "sunken": FIELD,
        "sidebar-field": FIELD,
        # A count on the current item, where ink-muted falls to 3.2:1.
        "sidebar-note": texts["ink-secondary"],
        "border": HAIRLINE,
        "accent-soft": CURRENT,
        "nav-highlight": CURRENT,
    }
    if muddy >= 0.5:
        text = grounds["surface"]
        _, strength, other = oklch(bright)
        apart = (math.degrees(hue - other) + 180) % 360 - 180
        if strength < EASE_CHROMA[0] or abs(apart) > SAME_BRAND:
            bright = accent
        if contrast(bright, text) < TEXT_CONTRAST:
            _, chroma, hue = oklch(bright)
            bright = at_tone(FILL, chroma, hue)
        roles |= {"selected": bright, "selected-ink": text}
    return roles


def _muddy(chroma: float, hue: float) -> float:
    """How far an accent takes the near-black ground: 0 outside MUDDY and for a grey,
    1 inside, and between the two over the edges."""
    first, last = MUDDY
    degrees = math.degrees(hue)
    grey, coloured = EASE_CHROMA
    inside = min(degrees - first, last - degrees) / EASE_HUE
    return max(0, min(1, inside, (chroma - grey) / (coloured - grey)))


def tint(colours: Mapping[str, str]) -> str | None:
    """Light mode's ground under the sheet, in the accent's hue: the darkest from TINT
    on which the page's greys and status texts still read. None where not even white
    carries them, and the page keeps its own ground."""
    first, most = TINT
    _, chroma, hue = oklch(colours["accent"])
    texts = [
        over(colours[role], colours["surface"])
        for role in ("ink", "ink-secondary", "ink-muted", *STATUSES)
    ]
    for tone in (first, *range(math.ceil(first), 101)):
        ground = at_tone(tone, min(chroma, most), hue)
        if all(contrast(text, ground) >= TEXT_CONTRAST for text in texts):
            return ground
    return None
