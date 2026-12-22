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

# A mode's colours by role, lower case.
Palette = Mapping[str, Mapping[str, str]]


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
