"""A resolved palette as CSS custom properties, one per role, prefixed --mb-: the block
mb fmt writes into each report, and the palette.css the web app reads."""

import re

from metrics_book.kit import block as kit
from metrics_book.palettes import (
    GRADIENT_ROLES,
    ROLES,
    SELECTED_ROLES,
    SIDEBAR_ROLES,
    TONE_ROLES,
    Palette,
    panel,
    sidebar,
)

START = "/* palette "
END = "/* palette end */"
# The look block mb fmt writes after the palette block (brand.tokens).
LOOK_START = "/* look "
LOOK_END = "/* look end */"
# The look block's lines as brand.tokens writes them (look_shaped reads them back): its
# two markers whole, the kit's three openers, closing braces, and declarations of the
# kit's tokens, a long value running on below its name as prettier lays it out.
# The start marker's note is words and plain punctuation: nothing that ends a <style>.
LOOK_MARKER = re.compile(r"\s*/\* look [a-z][a-z0-9_-]{0,39}: [\w ,;.']*\*/\s*")
LOOK_END_LINE = re.compile(r"\s*/\* look end \*/\s*")
REDUCED_MOTION = "@media (prefers-reduced-motion: reduce) {"
# Each opener and the rule it may open inside: none, or the reduced-motion media.
LOOK_OPENERS = {
    ":root {": (None, REDUCED_MOTION),
    ".dark {": (None,),
    REDUCED_MOTION: (None,),
}
DECLARATION = re.compile(r"--mb-([a-z0-9-]+):(?: (.*))?")
# No comment (`/*`) in a value, which could carry a value from one token to the next.
VALUE_TEXT = re.compile(r"(?:(?!/\*|\*/)[^:;{}<>@\\])+")
BANNED_VALUE = re.compile(r"(?:url|src|image|image-set|expression)\(", re.IGNORECASE)
# A shadow is none or layers shaped as the kit writes them: no inset, no sideways
# offset, a drop of at most 12px, a blur of at most 32px, a spread of at most 1px
# and a translucent grey, so a shadow token cannot paint a card or a page.
# Any other token holds no colour literal: only these words and functions, and a
# quoted family name in a face.
SHADOW_LAYER = re.compile(
    r"0 (?P<drop>\d{1,2})(?:px)? (?P<blur>\d{1,2})(?:px)?(?: (?P<spread>[01])(?:px)?)? "
    r"(?:rgba\((?P<r>\d{1,3}), (?P<g>\d{1,3}), (?P<b>\d{1,3}), "
    r"|rgb\((?P<r2>\d{1,3}) (?P<g2>\d{1,3}) (?P<b2>\d{1,3}) / )"
    r"(?P<alpha>0?\.\d{1,3})\)",
    re.ASCII,
)
SHADOW_LIMITS = {"drop": 12, "blur": 32}
# At most three layers, as the sheet's, each a grey (channels within 8 of each
# other, as the kit's ink tint and black are), together at most 80% opaque: layers
# stacked over one spot cannot add up to a solid colour.
SHADOW_LAYERS = 3
SHADOW_GREY = 8
SHADOW_ALPHA = 0.8
QUOTED = re.compile(r'"[^"\\]*"')
WORD = re.compile(r"(?<![\w.-])([a-zA-Z][\w-]*)(\()?", re.ASCII)
LOOK_WORDS = {
    "none",
    "auto",
    "uppercase",
    "system-ui",
    "sans-serif",
    "serif",
    "monospace",
}
LOOK_FUNCTIONS = {"clamp", "calc", "cubic-bezier", "var"}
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
    """Whether the look span from first to last is a block brand.tokens writes, current
    or stale: whole markers, then only the kit's rules holding declarations of the
    kit's tokens, every brace closed. A colour only in a shadow, no URL, no palette
    role. Anything else between look markers is the report's own CSS."""
    if not (
        LOOK_MARKER.fullmatch(lines[first]) and LOOK_END_LINE.fullmatch(lines[last])
    ):
        return False
    opened: list[str] = []
    name: str | None = None
    value: list[str] = []
    for line in lines[first + 1 : last]:
        text = line.strip()
        if name is not None:
            if not VALUE_TEXT.fullmatch(text.rstrip(",;")):
                return False
            value.append(text)
            if text.endswith(";"):
                if not _look_value(name, " ".join(value)):
                    return False
                name, value = None, []
            continue
        if text in LOOK_OPENERS:
            if (opened[-1] if opened else None) not in LOOK_OPENERS[text]:
                return False
            opened.append(text)
        elif text == "}":
            if not opened:
                return False
            opened.pop()
        else:
            declared = DECLARATION.fullmatch(text)
            if not declared or not opened or opened[-1] == REDUCED_MOTION:
                return False
            name, rest = declared.groups()
            if rest is None:
                value = []
            elif not _look_value(name, rest):
                return False
            else:
                name = None
    return not opened and name is None


def _look_value(name: str, value: str) -> bool:
    """Whether value, ending in its semicolon, may be token name's in a look block:
    never a palette role, no URL, no comment, a colour only as a shadow's layer."""
    # Any name but a palette role: a block from a core with other tokens is still the
    # kit's, for mb fmt to replace, and its values can hold no colour but a shadow's.
    if name in ROLES:
        return False
    body = value.removesuffix(";")
    if not value.endswith(";") or not VALUE_TEXT.fullmatch(body):
        return False
    if BANNED_VALUE.search(body):
        return False
    if name.startswith("shadow-"):
        return _shadow(body)
    if "#" in body or (not name.startswith("font-") and '"' in body):
        return False
    bare = QUOTED.sub("", body)
    if '"' in bare or not bare.isascii():
        return False
    return all(
        word in (LOOK_FUNCTIONS if call else LOOK_WORDS)
        for word, call in WORD.findall(bare)
    )


def _shadow(value: str) -> bool:
    """Whether value is none or the kit's shadow layers (SHADOW_LAYER)."""
    if value == "none":
        return True
    layers = re.split(r", (?=0 )", value)
    clear = 1.0
    for layer in layers:
        found = SHADOW_LAYER.fullmatch(layer)
        if not found:
            return False
        if any(int(found[key]) > limit for key, limit in SHADOW_LIMITS.items()):
            return False
        channels = [int(found[c] or found[f"{c}2"]) for c in "rgb"]
        if max(channels) - min(channels) > SHADOW_GREY:
            return False
        clear *= 1 - float(found["alpha"])
    return len(layers) <= SHADOW_LAYERS and 1 - clear <= SHADOW_ALPHA


def written(lines: list[str]) -> set[int]:
    """The indexes of every line mb fmt writes into a report: its palette blocks,
    each look block made only of the kit's lines, and each kit block a core wrote,
    so markers wrapped around the report's own CSS hide nothing from the template
    lock."""
    looks = [s for s in spans(lines, LOOK_START, LOOK_END) if look_shaped(lines, *s)]
    blocks = spans(lines) + looks + kit_blocks(lines)
    return {n for first, last in blocks for n in range(first, last + 1)}


def kit_blocks(lines: list[str]) -> list[tuple[int, int]]:
    """The span of each kit block a core wrote that stands alone: one inside palette
    or look markers is part of the report's own CSS there, never a block."""
    outer = spans(lines) + spans(lines, LOOK_START, LOOK_END)
    return [
        (first, last)
        for first, last in kit.spans(lines)
        if kit.is_kit(lines, first, last)
        and not any(start < first and last < end for start, end in outer)
    ]


def strip_block(text: str) -> str:
    """text without the blocks mb fmt writes, its palette, look and kit blocks: what the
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


def _sidebar_rules(palette: Palette, derived: Palette) -> list[str]:
    """The sidebar's own colours, the ones derived from the brand (brand_sidebar)
    or the palette's, none when there are neither. In light mode they
    hold on the sidebar and the phone's top bar, which is drawn as part of it. In dark
    mode derived ones do too; a palette's own hold on the sidebar alone, and the bar
    takes the page's roles. A dark rail carries
    `.dark` itself in light mode, and the phone's menu opens inside such a bar, so dark
    mode is named by the root's class. The sidebar's page is its own surface: its
    tooltips write in it."""
    lines: list[str] = []

    def rule(selector: str, values: dict[str, str]) -> None:
        lines.append(f"{selector} {{")
        lines.extend(f"  --mb-{name}: {value};" for name, value in values.items())
        lines.append("}")

    def own(mode: str) -> dict[str, str]:
        found = derived.get(mode) or sidebar(palette[mode])
        values = {"page": found["surface"]}
        values |= {role: found[role] for role in SIDEBAR_ROLES}
        # `initial` leaves a property unset, so the current item falls back to the
        # look's nav_item, whatever the other mode sets.
        for role in SELECTED_ROLES:
            values[f"sidebar-{role}"] = found.get(role, "initial")
        # A derived sidebar's accent is white, so on its fill the icon and every other
        # text take the item's own.
        values["sidebar-selected-icon"] = (
            "var(--mb-accent)" if "selected" in found and not derived else "initial"
        )
        if derived:
            values["sidebar-selected-note"] = found.get("selected-ink", "initial")
        # A derived sidebar's status texts, glow and field.
        values |= {
            role: value
            for role, value in found.items()
            if role not in values and role not in SELECTED_ROLES
        }
        return values

    if not derived and not all(sidebar(colours) for colours in palette.values()):
        return lines
    if "light" in palette:
        rule(".look-rail", own("light"))
    if derived and "dark" in palette:
        # The bar keeps the brand's colour, as the menu it opens does.
        rule(
            ":root.dark .look-rail" if "light" in palette else ".look-rail", own("dark")
        )
    elif "dark" in palette:
        if "light" in palette:
            bar = {r: palette["dark"][r] for r in ("page", *SIDEBAR_ROLES)}
            rule(":root.dark .look-rail", bar)
            rule(":root.dark .navigation-sidebar", own("dark"))
        else:
            rule(".navigation-sidebar", own("dark"))
        if night := panel(palette):
            rule(".night", night)
    return lines


def stylesheet(
    palette: Palette,
    offered: tuple[str, ...] | None = None,
    *,
    derived: Palette | None = None,
    tint: str | None = None,
) -> str:
    """The same properties as palette.css, with no markers, the gradient's two
    ends, which only the app draws, and the tones of a value. offered are the modes
    the project offers, every mode of palette unless given. Under light only, a
    palette that also has dark (brand.look.drawn_modes: a dark rail or the sign-in
    brand panel) keeps those roles, the gradient's included, under `.dark`, and
    nothing follows the system into dark. The sidebar's own colours follow
    (_sidebar_rules): derived holds those made from the brand, by mode, and tint the
    ground light mode's sheet lies on beside them (brand.rail)."""
    roles = (*ROLES, *GRADIENT_ROLES, *TONE_ROLES)
    if tint is not None:
        roles = (*roles, "ground")
        palette = {
            mode: {**colours, "ground": tint if mode == "light" else "initial"}
            for mode, colours in palette.items()
        }
    lines = _rules(palette, "", roles) + _sidebar_rules(palette, derived or {})
    if len(palette) == 1 or len(offered or palette) == 1:
        return "\n".join(lines) + "\n"
    lines += ["@media (prefers-color-scheme: dark) {", "  :root:not([data-theme]) {"]
    lines += (
        f"    --mb-{role}: {palette['dark'][role]};"
        for role in roles
        if role in palette["dark"]
    )
    lines += ["  }", "}"]
    return "\n".join(lines) + "\n"
