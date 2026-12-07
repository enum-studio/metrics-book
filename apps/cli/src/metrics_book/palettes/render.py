"""A resolved palette as CSS custom properties, one per role, prefixed --mb-: the block
mb fmt writes into each report, and the palette.css the web app reads."""

from metrics_book.palettes import GRADIENT_ROLES, ROLES, Palette

START = "/* palette "
END = "/* palette end */"
SELECTORS = {"light": ":root", "dark": ".dark"}
BLOCK_INDENT = "      "


def _rules(palette: Palette, indent: str, roles: tuple[str, ...] = ROLES) -> list[str]:
    lines = []
    # A palette of one mode is the whole look, so it sets :root.
    only = next(iter(palette)) if len(palette) == 1 else None
    for mode, selector in SELECTORS.items():
        if mode not in palette:
            continue
        lines.append(f"{indent}{':root' if only else selector} {{")
        lines += (
            f"{indent}  --mb-{role}: {palette[mode][role]};"
            for role in roles
            if role in palette[mode]
        )
        lines.append(f"{indent}}}")
    return lines


def spans(lines: list[str]) -> list[tuple[int, int]]:
    """The first and last line index of each block in lines, in order."""
    found: list[tuple[int, int]] = []
    start: int | None = None
    for index, line in enumerate(lines):
        text = line.strip()
        if text == END and start is not None:
            found.append((start, index))
            start = None
        elif text.startswith(START) and text != END:
            start = index
    return found


def strip_block(text: str) -> str:
    """text without its palette blocks, which is what the template lock hashes."""
    lines = text.splitlines(keepends=True)
    inside = {n for first, last in spans(lines) for n in range(first, last + 1)}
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
    """The same properties as palette.css, with no markers, and the gradient's
    two ends, which only the app draws."""
    roles = (*ROLES, *GRADIENT_ROLES)
    lines = _rules(palette, "", roles)
    if len(palette) == 1:
        return "\n".join(lines) + "\n"
    lines += ["@media (prefers-color-scheme: dark) {", "  :root:not([data-theme]) {"]
    lines += (
        f"    --mb-{role}: {palette['dark'][role]};"
        for role in roles
        if role in palette["dark"]
    )
    lines += ["  }", "}"]
    return "\n".join(lines) + "\n"
