"""A resolved palette as CSS custom properties, one per role, prefixed --mb-: the block
mb fmt writes into each report, and the palette.css the web app reads."""

import re

from metrics_book.palettes import ROLES, Palette

START = "/* palette "
END = "/* palette end */"
# The look block mb fmt writes after the palette block (brand.tokens).
LOOK_START = "/* look "
LOOK_END = "/* look end */"
# Every line inside a look block as brand.tokens writes it: a declaration of a kit
# token, one of the kit's selectors or at-rules, or a closing brace. A span between
# look markers holding any other line is the report's own text, not the block.
# A long value runs on below its name, as prettier lays it out, so a line may also
# be a name alone or a run of the value with no colon or brace.
LOOK_LINE = re.compile(
    r"\s*(?:--mb-[a-z0-9-]+:(?: (?!.*(?:url|image|expression)\()[^;{}<>@\\]+;)?"
    r"|(?!.*(?:url|image|expression)\()[^:;{}<>@\\]+[,;]"
    r"|:root \{|\.dark \{|\}"
    r"|@media \(prefers-reduced-motion: reduce\) \{)\s*"
)
SELECTORS = {"light": ":root", "dark": ".dark"}
BLOCK_INDENT = "      "


def _rules(palette: Palette, indent: str) -> list[str]:
    lines = []
    # A palette of one mode is the whole look, so it sets :root.
    only = next(iter(palette)) if len(palette) == 1 else None
    for mode, selector in SELECTORS.items():
        if mode not in palette:
            continue
        lines.append(f"{indent}{':root' if only else selector} {{")
        lines += (f"{indent}  --mb-{role}: {palette[mode][role]};" for role in ROLES)
        lines.append(f"{indent}}}")
    return lines


def spans(
    lines: list[str], start_marker: str = START, end_marker: str = END
) -> list[tuple[int, int]]:
    """The first and last line index of each block in lines, in order: the palette
    block's, or with the look's markers the look block's."""
    found: list[tuple[int, int]] = []
    start: int | None = None
    for index, line in enumerate(lines):
        text = line.strip()
        if text == end_marker and start is not None:
            found.append((start, index))
            start = None
        elif text.startswith(start_marker) and text != end_marker:
            start = index
    return found


def look_shaped(lines: list[str], first: int, last: int) -> bool:
    """Whether the look span from first to last holds only lines mb fmt writes."""
    return all(LOOK_LINE.fullmatch(lines[n]) for n in range(first + 1, last))


def written(lines: list[str]) -> set[int]:
    """The indexes of every line mb fmt writes into a report: its palette blocks, and
    each look block made only of the kit's lines, so markers wrapped around the
    report's own CSS hide nothing from the template lock."""
    looks = [s for s in spans(lines, LOOK_START, LOOK_END) if look_shaped(lines, *s)]
    blocks = spans(lines) + looks
    return {n for first, last in blocks for n in range(first, last + 1)}


def strip_block(text: str) -> str:
    """text without the blocks mb fmt writes, its palette and look blocks: what the
    template lock hashes, so a project that changes its brand still matches."""
    lines = text.splitlines(keepends=True)
    inside = written(lines)
    return "".join(line for n, line in enumerate(lines) if n not in inside)


def block(name: str, palette: Palette) -> str:
    """The block of a report, indented to sit inside its <style>, with no final
    newline."""
    note = "written by mb fmt from the project's palette; "
    return "\n".join(
        [
            f"{BLOCK_INDENT}{START}{name}: {note}change the palette, not this block */",
            *_rules(palette, BLOCK_INDENT),
            f"{BLOCK_INDENT}{END}",
        ]
    )


def stylesheet(palette: Palette) -> str:
    """The same properties as palette.css, with no markers."""
    lines = _rules(palette, "")
    if len(palette) == 1:
        return "\n".join(lines) + "\n"
    lines += ["@media (prefers-color-scheme: dark) {", "  :root:not([data-theme]) {"]
    lines += (f"    --mb-{role}: {palette['dark'][role]};" for role in ROLES)
    lines += ["  }", "}"]
    return "\n".join(lines) + "\n"
