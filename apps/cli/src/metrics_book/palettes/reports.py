"""A project's reports and their palette block: which project a file belongs to, what
is wrong with a report's colours, and writing the block in."""

import re
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import ROLES, Finding, Palette
from metrics_book.palettes.colour import over, separation
from metrics_book.palettes.render import block, spans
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
        return root if (root / STACK_FILE).is_file() else None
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


def problems(text: str, name: str, palette: Palette) -> list[Finding]:
    """What is wrong with a report's colours: its palette block, which must be there
    once and be the one mb fmt writes for palette, and any colour outside it."""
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
    inside = {n for first, last in found for n in range(first, last + 1)}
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


def stamp(text: str, name: str, palette: Palette) -> str | None:
    """text with its palette block written or replaced, or None when it cannot be:
    a report with two blocks, or with no <style> to put one in."""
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
    return "\n".join(lines) + ("\n" if text.endswith("\n") else "")
