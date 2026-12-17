"""What a chart drawn in script or in SVG markup sets outside CSS: its text's size,
weight and face as attributes (`{ "font-size": 12 }`, `setAttribute("font-size", 12)`,
`<text font-size="12">`), and an SVG that scales its text with the window, a viewBox
of fixed numbers drawn at a width in percent. A value worked out at run time is not
read, and neither is text on a canvas; the render checks cover both.
"""

import re
from collections import Counter
from collections.abc import Iterator

from metrics_book.kit.css import SCRIPT, Declaration, line_of

PROPERTY = r"font-size|font-weight|font-family|font"
QUOTED = r"\"[^\"\n]*\"|'[^'\n]*'|`[^`$]*`"
LITERAL = rf"(?:{QUOTED}|-?\d*\.?\d+)"
# A key of an object. CSS in a string writes `font-size:` bare, so a key counts only
# in quotes, or as a bare `font` whose value is a string, which CSS never writes.
KEY = re.compile(rf"([\"'])({PROPERTY})\1\s*:\s*([^,}}\n]*)")
BARE_FONT = re.compile(rf"(?<![\w$.-])(font)\s*:\s*({QUOTED})")
SET = re.compile(rf"setAttribute\(\s*([\"'])({PROPERTY})\1\s*,\s*([^)\n]*)")
TAG = re.compile(r"<([a-zA-Z][\w-]*)\b([^<>]*)>")
IN_TAG = re.compile(rf"\s({PROPERTY})\s*=\s*(\"[^\"]*\"|'[^']*')")
# Both results of `wide ? 12 : 11`.
BRANCH = re.compile(rf"[?:]\s*({LITERAL})")

NUMBER = r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
SEPARATOR = r"(?:\s*,\s*|\s+)"
FIXED = (
    rf"\s*(?P<box>[+-]?{NUMBER}{SEPARATOR}[+-]?{NUMBER}{SEPARATOR}"
    rf"(?P<width>\+?{NUMBER}){SEPARATOR}\+?{NUMBER})\s*"
)
VIEW_BOX = re.compile(rf"(?:\bviewBox|[\"']viewBox[\"'])\s*:\s*([\"'`]){FIXED}\1")
SET_VIEW_BOX = re.compile(
    rf"([\w$.]+)\.setAttribute\(\s*[\"']viewBox[\"']\s*,\s*([\"'`]){FIXED}\2"
)
SVG = re.compile(
    r"<svg\b([^<>]*)(?<!/)>((?:(?!<svg\b).)*?)</svg\s*>", re.DOTALL | re.IGNORECASE
)
MARKUP_VIEW_BOX = re.compile(rf"\sviewBox\s*=\s*([\"']){FIXED}\1", re.IGNORECASE)
PERCENT_KEY = re.compile(r"(?:\bwidth|[\"']width[\"'])\s*:\s*([\"'`])[\d.]+%\1")
PERCENT_ATTRIBUTE = re.compile(r"\swidth\s*=\s*([\"']?)[\d.]+%\1", re.IGNORECASE)
PERCENT_STYLE = re.compile(r"(?<![\w-])width\s*:\s*[\d.]+%")
CLASS = re.compile(r"\bclass(?:[\"']?\s*:|\s*=)\s*([\"'`])([^\"'`]*)\1")
ASSIGNED_SVG = re.compile(r"([\w$.]+)\s*=\s*[\w$.]+\(\s*[\"'`]svg[\"'`]\s*,\s*\{")
ASSIGNMENT = re.compile(r"([\w$.]+)\s*=(?!=|>)")
APPEND_TEXT = re.compile(
    r"([\w$.]+)\s*\.\s*(?:append|appendChild)\s*\(\s*"
    r"[\w$.]+\(\s*[\"'`]text[\"'`]\s*[,)]"
)
# A drawing this narrow or narrower is an icon or a mark, not a chart
# (kit.render.chart_label counts a chart from 120 px wide too).
ICON = 120


def text_attributes(text: str) -> list[Declaration]:
    """Each size, weight and face a script or a tag sets on drawn text, as the CSS
    declaration it is. A bare number is a size in px, kept as the file writes it."""
    found: list[Declaration] = []
    for pattern in (KEY, SET):
        for match in pattern.finditer(text):
            found += _literals(text, match.start(), match.group(2), match.group(3))
    for match in BARE_FONT.finditer(text):
        found += _literals(text, match.start(), match.group(1), match.group(2))
    for tag in TAG.finditer(text):
        for match in IN_TAG.finditer(tag.group(2)):
            if "${" not in match.group(2):
                value = match.group(2)[1:-1].strip()
                line = line_of(text, tag.start(2) + match.start(1))
                name = f"<{tag.group(1).lower()}>"
                found.append(Declaration(match.group(1), value, line, name))
    return found


def _literals(
    text: str, offset: int, name: str, expression: str
) -> Iterator[Declaration]:
    expression = expression.strip()
    whole = re.fullmatch(LITERAL, expression)
    values = [expression] if whole else BRANCH.findall(expression)
    for value in values:
        plain = value.strip("\"'`").strip()
        yield Declaration(name, plain, line_of(text, offset), SCRIPT, offset)


def stretched(text: str, rules: list[Declaration]) -> list[Declaration]:
    """Each SVG with text in it whose viewBox is fixed numbers and whose width is a
    percentage, set on the element or by one of the file's own rules."""
    wide = {
        part.strip().split()[-1]
        for rule in rules
        if rule.property == "width" and re.fullmatch(r"[\d.]+%", rule.value)
        for part in rule.selector.split(",")
        if part.strip()
    }
    found = []
    for svg in SVG.finditer(text):
        box = MARKUP_VIEW_BOX.search(svg.group(1))
        attributes = svg.group(1)
        if (
            box
            and _chart(box.group("width"))
            and re.search(r"<text\b", svg.group(2))
            and (
                PERCENT_ATTRIBUTE.search(attributes)
                or PERCENT_STYLE.search(attributes)
                or _ruled(attributes, wide)
            )
        ):
            found.append(_box(text, svg.start(), box, "<svg>"))
    # A name reused for another element cannot identify which one drew the text.
    assignments = Counter(ASSIGNMENT.findall(text))
    labelled = {name for name in APPEND_TEXT.findall(text) if assignments[name] <= 1}
    if not labelled:
        return found
    for svg in ASSIGNED_SVG.finditer(text):
        if svg.group(1) not in labelled:
            continue
        start = svg.end() - 1
        around = _object(text, start)
        box = VIEW_BOX.search(around)
        if (
            box
            and _chart(box.group("width"))
            and (PERCENT_KEY.search(around) or _ruled(around, wide))
        ):
            found.append(_box(text, start + box.start(), box, SCRIPT))
    for box in SET_VIEW_BOX.finditer(text):
        if (
            box.group(1) in labelled
            and _chart(box.group("width"))
            and _widened(text, box.group(1))
        ):
            found.append(_box(text, box.start(), box, SCRIPT))
    return found


def _chart(width: str) -> bool:
    return float(width) > ICON


def _box(text: str, offset: int, box: re.Match[str], selector: str) -> Declaration:
    return Declaration("viewBox", box.group("box"), line_of(text, offset), selector)


def _ruled(attributes: str, wide: set[str]) -> bool:
    """Whether a rule of the file that sets a width in percent names this svg."""
    names = CLASS.search(attributes)
    own = {f".{name}" for name in names.group(2).split()} if names else set()
    own |= {f"svg{name}" for name in own} | {"svg"}
    return bool(own & wide)


def _widened(text: str, element: str) -> bool:
    """Whether the script gives the element it names a width in percent: where it
    makes it, by attribute or by style."""
    name = re.escape(element)
    made = re.search(rf"(?<![\w$.]){name}\s*=\s*[\w$.]+\(([^;]*?)\)\s*;", text)
    if made and PERCENT_KEY.search(made.group(1)):
        return True
    return bool(
        re.search(
            rf"(?<![\w$.]){name}\.(?:"
            r"setAttribute\(\s*[\"']width[\"']\s*,\s*[\"'`][\d.]+%"
            r"|style\.width\s*=\s*[\"'`][\d.]+%"
            r"|style\.cssText\s*\+?=\s*[\"'`](?:[^\"'`]*[;\s])?width\s*:\s*[\d.]+%)",
            text,
        )
    )


def _object(text: str, start: int) -> str:
    """The SVG attribute object starting at the opening brace."""
    depth = 1
    for end in range(start + 1, len(text)):
        if text[end] == "{":
            depth += 1
        elif text[end] == "}":
            depth -= 1
            if depth == 0:
                return text[start : end + 1]
    return ""
