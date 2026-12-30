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


def derive(mode: str, accent: str) -> dict[str, str]:
    """The sidebar's roles for a mode, from its accent: SIDEBAR_ROLES, the status texts,
    and the glow, the field's ground and a marked row's count, which only a derived
    sidebar has. Controls are white with the ground as their text."""
    _, chroma, hue = oklch(accent)
    grounds = {
        role: at_tone(tone, min(chroma * share, most), hue)
        for role, (tone, share, most) in GROUNDS[mode].items()
    }
    texts = {
        role: at_tone(tone, min(chroma, most), hue)
        for role, (tone, most) in TEXTS.items()
    }
    statuses = trio("dark", grounds["sidebar-glow"])
    return {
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
