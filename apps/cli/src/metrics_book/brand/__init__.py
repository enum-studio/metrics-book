"""The brand: what a project changes of the product's look and language
(docs/design/brand.md). check holds the files and settings to the rules, icons
makes every icon from the mark, edit changes them all or not at all, and preview
shows the result."""

import re
from collections.abc import Mapping

from metrics_book.brand.fonts import PINS
from metrics_book.output.refusal import RefusalError

BRAND_FOLDER = "brand"
PREVIEW = ".metrics_book/state/brand/preview.html"

DEFAULTS = {
    "name": "Metrics Book",
    "font": "inter",
    "locale": "en-GB",
    "currency": "EUR",
    "week_starts": "monday",
    "time_zone": "UTC",
    "sign_in_line": "",
    "support": "",
    "statement_footer": "",
}
# The look, which stack.yml's `brand:` block sets with nested keys; each default is
# the look a project that sets nothing has. `fonts.text` is the flat `font` key's
# default, not a second copy.
# The radii are the app's round corners (packages/tokens under data-corners="round"),
# so mb brand show, look.css and a report's look block share one set of defaults.
LOOK: dict[str, object] = {
    "modes": ["light", "dark"],
    "default_mode": "system",
    "fonts": {
        "text": DEFAULTS["font"],
        "display": "text",
        "numbers": "text",
        "labels": {"font": "text", "case": "none", "tracking": 0},
        "headings": "regular",
    },
    # A button and a field take the control's corners until the look sets their own.
    "radius": {
        "control": 10,
        "card": 14,
        "chip": "pill",
        "nav_item": 10,
        "button": 10,
        "field": 10,
    },
    "shadow": {"card": "none"},
    "density": "comfortable",
    "material": "solid",
    "components": {
        "rail": {
            "style": "brand",
            "active": "tint",
            "items": "regular",
            "logo_height": 24,
        },
        "page": {"inset": "normal"},
        "kpi_tiles": {
            "layout": "cards",
            "change": "pill",
            "label": "plain",
            "text": "regular",
        },
        "segmented": {"style": "joined", "selected": "soft"},
        "nav_item": {"style": "soft"},
        "tooltip": {"style": "raised"},
        "section_titles": {
            "numbered": False,
            "rule": True,
            "number_font": "numbers",
            "number_style": "normal",
            "number_colour": "muted",
        },
        "strip": {"style": "none"},
        "table": {"style": "lines"},
        "charts": {"line": "regular", "tooltip": "raised"},
        # eyebrow, headline and line have no default: a project that sets none
        # of them keeps the core's picture beside the sign-in column.
        "sign_in": {},
    },
}
# What `brand:` of a stack.yml holds once read: text for the flat keys, and lists
# and mappings of text, whole numbers and booleans for the look.
Settings = Mapping[str, object]
FONTS = tuple(PINS)
FONTS_FOLDER = "fonts"
WEEK_DAYS = tuple(
    re.findall(r"\w+", "monday tuesday wednesday thursday friday saturday sunday")
)
# The logo and the mark, each with a dark variant; a social image has no dark one.
ROLES = ("logo", "logo-dark", "mark", "mark-dark")
# The least contrast a mark or a logo has on the surface it is shown on.
CONTRAST_MIN = 3.0
SOCIAL = "social.png"


class BrandError(RefusalError):
    """The brand cannot be read, written or drawn; `refusals` say why and what to do."""


def support_link(support: str) -> str:
    """The link a support setting stands for: an email address is a mailto: link,
    and a URL is itself. Every place that renders the setting uses this."""
    return support if "@" not in support or ":" in support else f"mailto:{support}"
