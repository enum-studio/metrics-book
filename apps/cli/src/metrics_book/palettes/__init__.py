"""Palettes: every colour the product shows, by role, for light and dark mode
(docs/design/palettes.md). resolve reads one, rules checks it, render writes it as CSS,
and reports keeps each report's copy of it current.

What an agent that sets a palette calls, with no second copy of any of it:

- resolve.resolve_project(root): the project's palette name and colours;
- rules.check(palette): the findings, each with a suggestion that passes;
- suggest.nearest_passing(colour, minimum, against): the nearest colour at the same
  hue that reaches a contrast;
- colour.contrast and colour.oklch;
- status.trio(mode, surface): better, warning and worse and their grounds, one
  family derived from the shared amber;
- status.tones(mode, colours): the fills of a value's meaning (value_tones);
- render.block and render.stylesheet.
"""

from collections.abc import Mapping
from dataclasses import asdict, dataclass

from metrics_book.output.refusal import Refusal
from metrics_book.palettes.colour import oklch

MODES = ("light", "dark")
# The order of the roles table in the spec, which is the order of the CSS properties.
ROLES = (
    *("page", "surface", "surface-raised", "sunken", "ink", "ink-secondary"),
    *("ink-muted", "border", "input", "accent", "accent-ink", "accent-soft"),
    *("nav-highlight", "badge", "badge-ink"),
    *("chart-text", "chart-grid", "chart-axis", "current", "previous", "plan"),
    *(f"cat-{n}" for n in range(1, 9)),
    *(f"seq-{n}" for n in range(1, 8)),
    *("better", "better-soft", "worse", "worse-soft", "warning", "warning-soft"),
)
# Decoration a palette may name, each defaulting to the mode's accent: the two
# ends of the brand gradient (strip, sign-in panel). Nothing draws text on them,
# no rule measures them, and a report's palette block leaves them out.
GRADIENT_ROLES = ("gradient-start", "gradient-end")
# What a value of a field means where the project says so (value_tones in
# metric_values.yml): a fill for a mark, always beside the value's name. Derived from
# better and worse (status.tones), so no palette names them, and a report's palette
# block leaves them out.
TONE_ROLES = ("tone-bad", "tone-watch", "tone-fine")

# The sidebar's own colours, which a palette may set in each mode as `sidebar`: every
# role the sidebar draws with, so light and dark never borrow from each other, and
# the current item's ground and text. A resolved palette holds them as
# `sidebar-<role>`; without them components.rail.style says what the sidebar takes
# (brand.rail). Only the app draws them.
SIDEBAR = "sidebar"
SIDEBAR_ROLES = (
    *("surface", "surface-raised", "sunken", "ink", "ink-secondary", "ink-muted"),
    *("border", "input", "accent", "accent-ink", "accent-soft", "nav-highlight"),
    *("badge", "badge-ink"),
)
SELECTED_ROLES = ("selected", "selected-ink")

# A mode's colours by role, lower case.
Palette = Mapping[str, Mapping[str, str]]


def sidebar(colours: Mapping[str, str]) -> dict[str, str]:
    """The sidebar's own colours in one mode by role, empty when it sets none."""
    return {
        role: colours[f"{SIDEBAR}-{role}"]
        for role in (*SIDEBAR_ROLES, *SELECTED_ROLES)
        if f"{SIDEBAR}-{role}" in colours
    }


def on_dark(own: Mapping[str, str]) -> bool:
    """Whether a sidebar is a dark one: its text lighter than its ground."""
    return oklch(own["ink"])[0] > oklch(own["surface"])[0]


def panel(palette: Palette) -> dict[str, str]:
    """The roles the sign-in page's brand panel sets over the dark mode's: the light
    mode's sidebar when that is a dark one. The panel is dark in both modes, so it keeps
    the sidebar's colour whatever dark mode's cards are. Empty when the palette has no
    such sidebar."""
    own = sidebar(palette.get("light", {}))
    if not own or not on_dark(own):
        return {}
    return {role: own[role] for role in SIDEBAR_ROLES}


@dataclass(frozen=True)
class Finding:
    """One thing wrong with a palette or a report, as a sentence and a Refusal an
    agent can act on. file and line say where, when it is known."""

    what: str
    refusal: Refusal
    file: str = ""
    line: int | None = None
    # A warning is reported and never fails the check, such as a stale look block.
    warning: bool = False

    def to_json(self) -> dict[str, object]:
        found = {"file": self.file, "line": self.line, "what": self.what}
        return (
            found
            | asdict(self.refusal)
            | ({"severity": "warning"} if self.warning else {})
        )
