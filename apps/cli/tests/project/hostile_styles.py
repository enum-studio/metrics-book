"""Stylesheets that try to hide a filter chip or a sealed element, as the api
would serve them if `mb check` had never run: every way of hiding L3 names, every
property a project may set at the ends of what it may hold, and what several
properties do together that none does alone. A property with no end stops it.

`uv run python apps/cli/tests/project/hostile_styles.py` prints them by name, for
apps/web/src/pages/filter-chips_browser_security_test.ts, which loads each and
reads the page (docs/specs/2026-12-18-page-layouts.md, "The filter chips").
"""

import json
from itertools import combinations, product
from typing import Any

from metrics_book.brand.tokens import tokens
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

PAINTED = "background: var(--mb-surface)"
SPREAD = "var(--mb-space-8)"
# Several properties together, most of which passed the check once and hid a chip or a
# notice by sizing or arranging boxes. The second block of a section is the neighbour,
# and its first holds a sealed notice.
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
# The one the check passes, since it neither sizes nor arranges: the floor and the
# served copy alone hold the page. It refuses the others.
HELD_BY_THE_FLOOR = {"a value squeezed by its chip"}
# What only a served copy with every alignment made `safe` held. The check refuses
# the alignment and the width now, so the page is not loaded with these.
RUNS_BACK = {
    "a neighbour that runs back over the one before",
    *(
        f"blocks of inline-size: 1440px with {end}"
        for end in ("flex-end", "center", "right")
    ),
}
# Sheets for a table and a statement.
FOR_TABLES = (
    "a withheld line's name as wide as the page",
    "a cell's ground over the row above",
)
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


INK = "var(--mb-ink)"
# What no list in styles_properties.yml says the extreme of: a form, and the
# longest of what takes several values.
LONGEST = {
    "gradient": (f"linear-gradient(to right, {INK}, var(--mb-accent))",),
    "transition": ("padding var(--mb-duration-medium) var(--mb-ease)",),
    "border": (f"4px solid {INK}",),
    "outline": (f"var(--mb-focus-width) double {INK}",),
    "text-decoration": (f"underline double {INK}",),
}


def longest(name: str, takes: dict[str, Any]) -> tuple[str, ...]:
    family = name.split("-")[0]
    several = takes.get("terms") == 3 and family in ("border", "outline")
    return LONGEST.get(takes.get("form") or (family if several else name), ())


def ends(name: str, takes: dict[str, Any]) -> list[str]:
    """The values at the ends of what a property takes. A property that has none
    stops the run, so a new one is never loaded nowhere."""
    if "space" in takes.get("tokens", ()):
        return [*map(str, takes.get("words", ())), SPREAD]
    found = [str(word) for word in takes.get("words", ())]
    for unit, (least, most) in takes.get("sizes", {}).items():
        found += [f"{least}{unit}", f"{most}{unit}"]
    found += [str(value) for value in takes.get("numbers", ())]
    if "roles" in takes:
        found += ["var(--mb-accent)", INK, "var(--mb-surface)"]
    found += [
        f"var(--mb-{token})"
        for token in sorted(tokens({})["light"])
        if any(
            token == each or token.startswith(f"{each}-")
            for each in takes.get("tokens", ())
        )
    ]
    found += longest(name, takes)
    if not found:
        raise SystemExit(f"{name} has no extreme: say it in LONGEST")
    return found


def beside(name: str) -> str:
    """What a property needs beside it to draw at all."""
    if name.startswith(("border", "outline")) and name.endswith("width"):
        return f"; {name.replace('width', 'style')}: solid"
    return "; list-style-type: decimal" if name == "list-style-position" else ""


def swept() -> dict[str, dict[str, Any]]:
    """Every property mb check allows, but for what no stylesheet can be read for:
    the chips' own pair, which mb check measures, and the pointer's shape."""
    return {
        name: takes
        for name, takes in allowed().items()
        if name not in ("--mb-chip-ink", "--mb-chip-ground", "cursor")
    }


def sheets() -> dict[str, str]:
    """Each stylesheet of the page of chips by name, as project.css."""
    rules = {f"hides: {each}": f"{CHIPS} {{ {each}; }}" for each in HIDING}
    rules["hides: other words"] = (
        ".whole [data-mb-chip-value] { font-size: 0; }"
        ".whole [data-mb-chip-value]::after { content: normal; font-size: 14px; }"
    )
    for name, each in swept().items():
        for value in ends(name, each):
            rules[f"{name}: {value}"] = f"{PLACES} {{ {name}: {value}{beside(name)}; }}"
    rules |= {name: css for name, css in together().items() if name not in RUNS_BACK}
    return {name: _served(css) for name, css in rules.items()}


# Where a table's sheets stand: on all of the page, on the column that holds still
# (a withheld line's words are in it), on what stands beside it, on the head.
STANDS = {
    "all": ".whole, .whole *",
    "held": ".headline tr > :first-child, .headline tr > :first-child *",
    "beside": ".headline tr > :not(:first-child), .headline tr > :not(:first-child) *",
    "head": ".headline thead, .headline thead *",
    "words": ".headline span, .headline a",
}
# What changes how much room a box or its words take, and what paints.
ROOM = (
    f"padding: {SPREAD}",
    f"margin: {SPREAD}",
    f"gap: {SPREAD}",
    f"border: 4px solid {INK}",
    "font-size: var(--mb-type-display)",
    "letter-spacing: 0.2em",
    "line-height: 3",
    "white-space: nowrap",
    "white-space: pre-wrap",
    "text-transform: uppercase; font-weight: 600",
    "text-align: end",
    "list-style-position: inside; list-style-type: decimal",
)
PAINT = (
    PAINTED,
    "background: var(--mb-ink)",
    "box-shadow: var(--mb-shadow-pane)",
    f"outline: var(--mb-focus-width) solid {INK}",
)


def tables() -> dict[str, str]:
    """Each stylesheet of the page of tables: every property at its ends on the page
    and on the column that holds still, and each two of what takes room and what
    paints in every place."""
    alone = {
        f"{name}: {value}{beside(name)}"
        for name, each in swept().items()
        if not name.startswith("--")
        for value in longest(name, each) or ends(name, each)
        # One colour takes the room of any other, and a corner cuts most when round.
        if value not in ("var(--mb-accent)", "var(--mb-surface)")
        and ("--mb-radius" not in value or value.endswith(("circle)", "pill)")))
    }
    pairs = {f"{one}; {two}" for one, two in combinations((*ROOM, *PAINT), 2)}
    pairs |= {"; ".join((*ROOM[:8], each)) for each in PAINT}
    return {name: _served(TOGETHER[name]) for name in FOR_TABLES} | {
        f"{each} on {place}": _served(f"{STANDS[place]} {{ {each}; }}")
        for said, places in ((alone, ("all", "held")), (pairs, STANDS))
        for each, place in product(sorted(said), places)
    }


def _served(css: str) -> str:
    sheet = read(css)
    if sheet.problems:
        raise SystemExit(f"{css}: {sheet.problems[0].rule}")
    return served(sheet.rules)


if __name__ == "__main__":
    print(json.dumps({"chips": sheets(), "tables": tables()}))
