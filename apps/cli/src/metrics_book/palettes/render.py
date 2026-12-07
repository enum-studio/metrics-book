"""A resolved palette as CSS custom properties, one per role, prefixed --mb-: the block
mb fmt writes into each report, and the palette.css the web app reads."""

from metrics_book.palettes import ROLES, Palette

START = "/* palette "
END = "/* palette end */"
# The look block mb fmt writes after the palette block (brand.tokens).
LOOK_START = "/* look "
LOOK_END = "/* look end */"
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


def written(lines: list[str]) -> set[int]:
    """The indexes of every line mb fmt writes into a report: its palette and look
    blocks."""
    blocks = spans(lines) + spans(lines, LOOK_START, LOOK_END)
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
