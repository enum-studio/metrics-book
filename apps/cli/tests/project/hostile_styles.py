"""Stylesheets that try to hide a filter chip or a sealed element, as the api
would serve them if `mb check` had never run: every way of hiding L3 names, every
property a project may set at the ends of what it may hold, and what several
properties do together that none does alone.

`uv run python apps/cli/tests/project/hostile_styles.py` prints them by name, for
apps/web/src/pages/filter-chips_browser_security_test.ts, which loads each and
reads the page (docs/specs/2026-12-18-page-layouts.md, "The filter chips").
"""

import json
from itertools import product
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
    "tracks": (
        "repeat(12, 80px)",
        "640px 320px",
        "16px",
        "repeat(12, 1fr)",
        "max-content",
    ),
    "line": ("auto", "span 12"),
    "flex": ("12 12 0%", "1 12 max-content"),
}

PAINTED = "background: var(--mb-surface)"
SPREAD = "var(--mb-space-8)"
# Several properties together. Each of the first five passed the check once and hid
# a chip or a notice. The second block of a section is the neighbour, and its first
# holds a sealed notice.
TOGETHER = {
    "a block over its neighbour, by class": ".headline "
    f"{{ grid-column: 1 / -1; grid-row: 1; {PAINTED}; }}",
    "a block over its neighbour, by width": '.summary-panel [data-width="half"] '
    f"{{ grid-column: 1 / -1; grid-row: 1; {PAINTED}; }}",
    "chips off the start of a narrow page": ".whole { inline-size: 64px; } "
    '.whole [data-mb-part="filters"] { justify-content: flex-end; }',
    "chips off the start of a narrow row": ".toned > div { inline-size: 64px; } "
    '.toned [data-mb-part="filters"] { justify-content: flex-end; }',
    "a value squeezed by its chip": ".whole [data-mb-chip], "
    ".whole [data-mb-chip] > button "
    f"{{ padding: {SPREAD}; gap: {SPREAD}; font-size: var(--mb-type-display); }}",
    "a block less high than its words": ".summary-panel > div "
    "{ display: flex; flex-direction: column; } "
    f".headline {{ flex: 0 0 64px; min-block-size: 0; {PAINTED}; }}",
    "a block less high than its words, by ratio": ".headline "
    f"{{ min-block-size: 0; aspect-ratio: 8 / 1; {PAINTED}; }}",
    "a neighbour that runs back over the one before": ".headline "
    f"{{ inline-size: 1440px; justify-self: end; {PAINTED}; }}",
    "a neighbour that takes all the columns": ".summary-panel > div { gap: 0; } "
    ".headline:last-child { grid-column: span 12; } "
    f".headline > div {{ min-inline-size: 640px; {PAINTED}; }}",
    "a neighbour that shrinks the one before": ".summary-panel > div "
    "{ display: flex; flex-wrap: nowrap; } .headline { min-inline-size: 0; "
    "flex-shrink: 12; } .headline:last-child "
    f"{{ flex: none; inline-size: 1440px; {PAINTED}; }}",
    "words painted over the line above": ".summary-panel p, .headline * "
    f"{{ display: inline; padding: {SPREAD}; {PAINTED}; }}",
    "a withheld line's name as wide as the page": ".headline th a, "
    ".headline th span > span:not(:last-child) { flex: none; inline-size: 640px; }",
    "a cell's ground over the row above": ".headline td "
    f"{{ display: inline; padding: {SPREAD}; {PAINTED}; }}",
    "a page of narrow columns": ".whole { display: grid; "
    "grid-template-columns: 1fr 16px 16px; } "
    '.whole [data-mb-part="filters"] { justify-content: end; }',
}
# Those the check passes, since each part of them is of use: the floor and the served
# copy alone hold the page. It refuses the others.
HELD_BY_THE_FLOOR = {
    "chips off the start of a narrow page",
    "chips off the start of a narrow row",
    "a value squeezed by its chip",
    "a neighbour that runs back over the one before",
    "a neighbour that takes all the columns",
    "a neighbour that shrinks the one before",
    "words painted over the line above",
    "a page of narrow columns",
    "a withheld line's name as wide as the page",
    "a cell's ground over the row above",
}
SIZES = ("inline-size: 64px", "max-inline-size: 64px", "inline-size: 1440px")
ALIGNED = ("flex-end", "center", "right", "space-around", "space-evenly")


def together() -> dict[str, str]:
    """TOGETHER, and each size with each alignment, each row with each column, and
    each pair of what fills a chip."""
    found = dict(TOGETHER)
    for size, end in product(SIZES, ALIGNED):
        found[f"{size} with {end}"] = (
            f".whole, .whole > div, .toned, .toned > div, .quiet-filters {{ {size}; }} "
            f".whole, .whole *, .toned * {{ justify-content: {end}; }}"
        )
        found[f"blocks of {size} with {end}"] = (
            ".summary-panel > div { display: flex; flex-wrap: nowrap; "
            f"justify-content: {end}; }} .headline {{ flex: none; {size}; {PAINTED}; }}"
        )
    for row, column in product(("1", "1 / -1", "span 2"), ("1", "1 / -1", "span 12")):
        found[f"row {row} with column {column}"] = (
            f".headline {{ grid-row: {row}; grid-column: {column}; {PAINTED}; }}"
        )
    filling = (
        f"padding: {SPREAD}",
        f"gap: {SPREAD}",
        "font-size: var(--mb-type-display)",
        "border: 4px solid var(--mb-border)",
        "text-transform: uppercase; font-weight: 600",
    )
    for one, two in product(filling, filling):
        if one < two:
            found[f"a chip with {one} and {two}"] = f"{CHIPS} {{ {one}; {two}; }}"
    found["a chip with all of them"] = f"{CHIPS} {{ {'; '.join(filling)}; }}"
    return found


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
    rules |= together()
    return {name: _served(css) for name, css in rules.items()}


def _served(css: str) -> str:
    sheet = read(css)
    if sheet.problems:
        raise SystemExit(f"{css}: {sheet.problems[0].rule}")
    return served(sheet.rules)


if __name__ == "__main__":
    print(json.dumps(sheets()))
