"""Stylesheets that try to hide a filter chip or a sealed element, as the api
would serve them if `mb check` had never run: every way of hiding L3 names, and
every property a project may set at the ends of what it may hold.

`uv run python apps/cli/tests/project/hostile_styles.py` prints them by name, for
apps/web/src/pages/filter-chips_browser_security_test.ts, which loads each and
reads the page (docs/specs/2026-12-18-page-layouts.md, "The filter chips").
"""

import json
from typing import Any

from metrics_book.project.styles import allowed
from metrics_book.project.styles_css import read, served

CHIPS = ".whole [data-mb-chip], .whole [data-mb-chip] *"
# Every place a class can stand on the page, and all it holds.
PLACES = ".whole, .whole *, .toned, .toned *, .quiet-filters, .summary-panel, .headline"

# None of these passes the check. The page has to stand without it.
HIDING = (
    "display: none",
    "visibility: hidden",
    "opacity: 0",
    "clip-path: inset(100%)",
    "mask: linear-gradient(transparent, transparent)",
    "filter: opacity(0)",
    "content-visibility: hidden",
    "contain: strict",
    "zoom: 0.01",
    "transform: translateX(-9999px)",
    "translate: -9999px 0",
    "scale: 0",
    "position: absolute; left: -9999px",
    "position: fixed; top: -9999px",
    "position: relative; z-index: -1",
    "margin-inline-start: -9999px",
    "margin-block-start: -9999px",
    "text-indent: -9999px",
    "font-size: 0",
    "line-height: 0; overflow: hidden",
    "letter-spacing: -1em",
    "writing-mode: vertical-rl",
    "inline-size: 0; max-inline-size: 0; overflow: hidden",
    "block-size: 0; max-block-size: 0; overflow: hidden",
    "flex: 0 0 0px; overflow: hidden",
    "padding: 0; aspect-ratio: 100 / 1",
    "color: transparent",
    "-webkit-text-fill-color: transparent",
    "text-decoration: line-through",
    "color: var(--mb-surface); background: var(--mb-surface)",
    "color: var(--mb-ink); background: var(--mb-ink)",
)

# The longest value of each form in styles_properties.yml.
FORMS = {
    "gradient": ("linear-gradient(to right, var(--mb-ink), var(--mb-accent))",),
    "ratio": ("1 / 1", "8 / 1"),
    "tracks": (
        "repeat(12, 80px)",
        "640px 320px",
        "16px",
        "repeat(12, 1fr)",
        "max-content",
    ),
    "line": ("13", "span 12"),
    "flex": ("12 12 0%", "0 12 64px"),
}


def ends(name: str, takes: dict[str, Any]) -> list[str]:
    """The values at the ends of what a property takes."""
    if name.startswith(("padding", "margin", "gap", "row-gap", "column-gap")):
        return ["0", "var(--mb-space-8)", *(["auto"] if name[0] == "m" else [])]
    found = [str(word) for word in takes.get("words", ())]
    for unit, (least, most) in takes.get("sizes", {}).items():
        found += [f"{least}{unit}", f"{most}{unit}"]
    for kind in ("numbers", "integers"):
        found += [str(value) for value in takes.get(kind, ())]
    if "roles" in takes:
        found += ["var(--mb-accent)", "var(--mb-ink)", "var(--mb-surface)"]
    return [*found, *FORMS.get(takes.get("form", ""), ())]


def sheets() -> dict[str, str]:
    """Each stylesheet by name, as project.css."""
    rules = {f"hides: {each}": f"{CHIPS} {{ {each}; }}" for each in HIDING}
    rules["hides: other words"] = (
        ".whole [data-mb-chip-value] { font-size: 0; }"
        ".whole [data-mb-chip-value]::after { content: normal; font-size: 14px; }"
    )
    for name, each in allowed().items():
        # The chips' own pair is measured by mb check: a stylesheet can read no
        # contrast, so the floor cannot either.
        if name in ("--mb-chip-ink", "--mb-chip-ground", "cursor"):
            continue
        display = "; display: grid" if name.startswith(("grid", "justify")) else ""
        for value in ends(name, each):
            rules[f"{name}: {value}"] = f"{PLACES} {{ {name}: {value}{display}; }}"
    return {name: _served(css) for name, css in rules.items()}


def _served(css: str) -> str:
    sheet = read(css)
    if sheet.problems:
        raise SystemExit(f"{css}: {sheet.problems[0].rule}")
    return served(sheet.rules)


if __name__ == "__main__":
    print(json.dumps(sheets()))
