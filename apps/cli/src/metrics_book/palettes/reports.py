"""A project's reports and the blocks mb fmt writes into them, the palette block,
after it the look block, then the kit block: which project a file belongs to, what
is wrong with a report's colours, and writing the blocks in."""

import re
from pathlib import Path

from metrics_book.checks.planning import holds_file
from metrics_book.kit import block as kit_block
from metrics_book.kit.css import declarations
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import ROLES, Finding, Palette
from metrics_book.palettes.colour import over, separation
from metrics_book.palettes.render import (
    LOOK_END,
    LOOK_START,
    block,
    kit_blocks,
    look_shaped,
    spans,
    written,
)
from metrics_book.palettes.resolve import PALETTES_FOLDER
from metrics_book.project import STACK_FILE
from metrics_book.semantic_roots import APPS_FOLDER, REPORT_SUFFIX, semantic_root_of

HEX = re.compile(r"(?<![&\w#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b")
FUNCTION = re.compile(
    r"(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)"
)
STYLE_ATTRIBUTE = re.compile(r'style="([^"]*)"')
DECLARED = re.compile(r":\s*([^;{}]+)")
VARIABLE = re.compile(r"var\([^)]*\)")
# CSS's named colours, but not transparent and currentColor, which a report may use.
NAMED = re.compile(
    r"\b(?:"
    "aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|"
    "blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|"
    "chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|"
    "darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|"
    "darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|"
    "darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|"
    "darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|"
    "floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|"
    "gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|"
    "khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|"
    "lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|"
    "lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|"
    "lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|"
    "limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|"
    "mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|"
    "mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|"
    "mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|"
    "orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|"
    "palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|"
    "rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|"
    "seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|"
    "snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|"
    "wheat|white|whitesmoke|yellow|yellowgreen"
    r")\b"
)


def project_of(path: Path) -> Path | None:
    """The project (or template) folder a file decides the palette or reports of: a
    stack.yml, a palettes/ file, or a report under the semantic root's apps."""
    if path.name == STACK_FILE:
        return path.parent
    if path.suffix == ".yml" and path.parent.name == PALETTES_FOLDER:
        root = path.parent.parent
        return root if holds_file(root, STACK_FILE) else None
    semantic = semantic_root_of(path)
    in_apps = semantic is not None and path.is_relative_to(semantic / APPS_FOLDER)
    return (
        semantic.parent
        if semantic and in_apps and path.suffix == REPORT_SUFFIX
        else None
    )


def reports_of(root: Path) -> list[Path]:
    apps = root / "semantic" / APPS_FOLDER
    return sorted(apps.rglob(f"*{REPORT_SUFFIX}"))


def problems(
    text: str,
    name: str,
    palette: Palette,
    look: str | None = None,
    *,
    kit: bool = False,
) -> list[Finding]:
    """What is wrong with a report's colours: its palette block, which must be there
    once and be the one mb fmt writes for palette, and any colour outside the blocks.
    With the look block a report should hold, a missing, doubled or stale one is a
    warning: the look changes with the brand and the core, and a stale block draws
    nothing wrong until the report reads it (design kit, K2). With kit, the same
    holds for the kit block."""
    lines = text.splitlines()
    found = spans(lines)
    result: list[Finding] = []

    def block_problem(line: int, what: str, code: str) -> None:
        refusal = Refusal(code, "palette-block", None, "one current block", "mb fmt")
        result.append(Finding(what, refusal, line=line))

    if not found:
        what = "has no palette block; run mb fmt"
        block_problem(1 + _style_line(lines), what, codes.PALETTE_REPORT_MISSING)
    elif len(found) > 1:
        what = "has more than one palette block"
        block_problem(found[1][0] + 1, what, codes.PALETTE_REPORT_DUPLICATE)
    elif "\n".join(lines[found[0][0] : found[0][1] + 1]) != block(name, palette):
        what = "palette block is stale; run mb fmt"
        block_problem(found[0][0] + 1, what, codes.PALETTE_REPORT_STALE)
    if look is not None:
        result += _look_problems(lines, look)
    # The kit's blocks are read with each line's own end, which Python splits at
    # as it does at a newline: a block holding a carriage return, form feed or line
    # separator is not one a core wrote. Both splits give the same line numbers.
    ended = text.splitlines(keepends=True)
    if kit:
        result += _kit_problems(ended)
    # The scan skips the palette blocks, each look block made only of the kit's
    # lines, current or stale, and each kit block a core wrote: text of any other
    # shape between markers is the report's own CSS, and is scanned.
    inside = written(ended)
    in_style = False
    for number, line in enumerate(lines):
        if number in inside:
            continue
        in_style = in_style or "<style" in line
        css = [*STYLE_ATTRIBUTE.findall(line), *([line] if in_style else [])]
        for colour in _colours(line, css):
            refusal = Refusal(
                codes.PALETTE_REPORT_COLOUR,
                "colour",
                colour,
                "only var(--mb-...) outside the palette block",
                _nearest_role(palette, colour),
            )
            what = f"colour {colour} is outside the palette block"
            result.append(Finding(what, refusal, line=number + 1))
        in_style = in_style and "</style>" not in line
    return result


def _look_problems(lines: list[str], look: str) -> list[Finding]:
    found = spans(lines, LOOK_START, LOOK_END)
    if len(found) == 1 and "\n".join(lines[found[0][0] : found[0][1] + 1]) == look:
        return []
    if not found:
        code, what, line = codes.KIT_LOOK_MISSING, "has no look block", None
    elif len(found) > 1:
        code, what, line = codes.KIT_LOOK_DUPLICATE, "has two look blocks", found[1][0]
    else:
        code, what, line = codes.KIT_LOOK_STALE, "look block is stale", found[0][0]
    # Look markers around the report's own CSS: mb fmt leaves them, so only taking
    # the markers away ends the warning.
    foreign = [first for first, last in found if not look_shaped(lines, first, last)]
    if foreign:
        return [_foreign(lines, foreign, "look", codes.KIT_LOOK_FOREIGN)]
    refusal = Refusal(code, "look-block", None, "one current block", "mb fmt")
    where = 1 + (line if line is not None else _style_line(lines))
    return [Finding(f"{what}; run mb fmt", refusal, line=where, warning=True)]


def _kit_problems(lines: list[str]) -> list[Finding]:
    found = kit_block.spans(lines)
    ours = kit_blocks(lines)
    if len(found) == 1 and ours == found and kit_block.is_current(lines, *ours[0]):
        return []
    if not ours:
        code, what, line = codes.KIT_BLOCK_MISSING, "has no kit block", None
    elif len(ours) > 1:
        code, what, line = codes.KIT_BLOCK_DUPLICATE, "has two kit blocks", ours[1][0]
    else:
        code, what, line = codes.KIT_BLOCK_STALE, "kit block is stale", ours[0][0]
    # Kit markers around the report's own CSS: mb fmt leaves them, so only taking
    # the markers away ends the warning.
    foreign = [first for first, last in found if (first, last) not in ours]
    if foreign:
        return [_foreign(lines, foreign, "kit", codes.KIT_BLOCK_FOREIGN)]
    refusal = Refusal(code, "kit-block", None, "one current block", "mb fmt")
    where = 1 + (line if line is not None else _style_line(lines))
    return [Finding(f"{what}; run mb fmt", refusal, line=where, warning=True)]


def _foreign(lines: list[str], foreign: list[int], kind: str, code: str) -> Finding:
    """Markers of the kind (look or kit) around the report's own CSS, foreign the
    first line of each such span: one warning, measured in spans."""
    fix = (
        f"remove the {kind} markers and keep the report's own CSS between them, then "
        "run mb fmt; mb fmt leaves these markers, as replacing them would delete "
        "that CSS"
    )
    refusal = Refusal(
        code,
        f"{kind}-block",
        len(foreign),
        f"{kind} markers only around the block mb fmt writes",
        fix,
    )
    what = f"has {kind} markers around its own CSS; {fix}"
    return Finding(what, refusal, line=1 + foreign[0], warning=True)


def _nearest_role(palette: Palette, colour: str) -> str | None:
    """The property of the role whose colour is nearest a #rrggbb literal, in either
    mode; None for a literal in any other form."""
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", colour):
        return None
    role = min(
        ROLES,
        key=lambda role: min(
            separation(
                colour.lower(), over(palette[mode][role], palette[mode]["surface"])
            )
            for mode in palette
        ),
    )
    return f"var(--mb-{role})"


def _style_line(lines: list[str]) -> int:
    return next(
        (n for n, line in enumerate(lines) if line.strip().startswith("<style")), 0
    )


def _colours(line: str, css: list[str]) -> list[str]:
    found = [
        match.group() for pattern in (HEX, FUNCTION) for match in pattern.finditer(line)
    ]
    for text in css:
        for value in DECLARED.findall(text):
            found += NAMED.findall(VARIABLE.sub("", value).lower())
    return found


def script_colours(code: str) -> list[tuple[int, str]]:
    """Each colour typed in a script, with its line: a hex or a colour function
    anywhere, and a named colour in a style the script writes."""
    found = [
        (number, match.group())
        for number, line in enumerate(code.splitlines(), 1)
        for pattern in (HEX, FUNCTION)
        for match in pattern.finditer(line)
    ]
    for declaration in declarations(code):
        value = VARIABLE.sub("", declaration.value).lower()
        found += [(declaration.line, name) for name in NAMED.findall(value)]
    return found


def stamp(
    text: str,
    name: str,
    palette: Palette,
    look: str | None = None,
    *,
    kit: bool = False,
) -> str | None:
    """text with its palette block written or replaced, the look block after it when
    one is given, and with kit the kit block after those, or None when it cannot be:
    a report with two palette blocks, or with no <style> to put one in. Every look
    block of the kit's lines and every kit block a core wrote, however many, becomes
    the one current block; markers around other text stay, for the colour scan to
    read."""
    lines = text.splitlines()
    found = spans(lines)
    new = block(name, palette).splitlines()
    if len(found) > 1:
        return None
    if found:
        lines[found[0][0] : found[0][1] + 1] = new
    else:
        style = _style_line(lines)
        if not lines or not lines[style].strip().startswith("<style"):
            return None
        lines[style + 1 : style + 1] = new
    if look is not None:
        for first, last in reversed(spans(lines, LOOK_START, LOOK_END)):
            if look_shaped(lines, first, last):
                del lines[first : last + 1]
        after = spans(lines)[0][1] + 1
        lines[after:after] = look.splitlines()
    if kit:
        for first, last in reversed(kit_blocks(lines)):
            del lines[first : last + 1]
        looks = [
            span
            for span in spans(lines, LOOK_START, LOOK_END)
            if look_shaped(lines, *span)
        ]
        after = (looks[0] if looks else spans(lines)[0])[1] + 1
        lines[after:after] = kit_block.block().splitlines()
    return "\n".join(lines) + ("\n" if text.endswith("\n") else "")
