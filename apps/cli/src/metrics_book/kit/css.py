"""The CSS declarations of a report or a custom block, each with its line and the
selector it sits under: in `<style>`, in `style` attributes and in style strings in
script (`el.style.cssText = "..."`, `el.style.color = "..."`, `setProperty` and
`setAttribute("style", ...)`). The blocks `mb fmt` writes are skipped, as the colour
scan skips them (palettes.render.written). A value built at run time, such as a
template literal with `${...}` in it, is not read: the render checks cover it.
"""

import re
from dataclasses import dataclass

from metrics_book.palettes.render import written

STYLE_ELEMENT = re.compile(
    r"(<style\b[^>]*>)(.*?)(</style>)", re.IGNORECASE | re.DOTALL
)
# A style attribute, not data-style: whitespace comes before its name.
ATTRIBUTE = re.compile(
    r"<([a-zA-Z][\w-]*)\b[^<>]*?\sstyle\s*=\s*(\"([^\"]*)\"|'([^']*)')", re.DOTALL
)
CSS_TEXT = re.compile(r"\.style\.cssText\s*\+?=\s*([\"'`])(.*?)\1", re.DOTALL)
SET_ATTRIBUTE = re.compile(
    r"setAttribute\(\s*[\"']style[\"']\s*,\s*([\"'`])(.*?)\1", re.DOTALL
)
SET_PROPERTY = re.compile(
    r"\.style\.setProperty\(\s*[\"']([\w-]+)[\"']\s*,\s*([\"'`])(.*?)\2", re.DOTALL
)
ASSIGNED = re.compile(r"\.style\.([a-zA-Z]+)\s*=\s*([\"'`])(.*?)\2", re.DOTALL)
# A whole stylesheet in a script: the text of a <style> element or of a
# CSSStyleSheet. Other text a script sets has no `selector { property: ` in it.
SHEET = re.compile(
    r"(?:\.(?:textContent|innerHTML)\s*\+?=|\.(?:replaceSync|replace|insertRule)\()"
    r"\s*([\"'`])((?:\\.|(?!\1).)*)\1",
    re.DOTALL,
)
RULE = re.compile(r"\{\s*(?:/\*.*?\*/\s*)*[\w-]+\s*:", re.DOTALL)
# What a template string works out at run time, blanked so its braces are no rule.
WORKED_OUT = re.compile(r"\$\{[^{}]*\}")
BLANK = "\0"
IMPORTANT = re.compile(r"\s*!\s*important\s*$", re.IGNORECASE)
# At-rules whose blocks hold descriptors, not the style of an element.
DESCRIPTORS = ("@font-face", "@page")
STYLE_ATTRIBUTE = "style attribute"
SCRIPT = "script"


@dataclass(frozen=True)
class Declaration:
    """One `property: value`, the property in lower case and the value with no
    `!important`. selector is the rule's, `<tag style>` for an attribute, or
    `script` for a style string. block is where the rule, the attribute or the
    string starts in the text, so declarations of one block share it."""

    property: str
    value: str
    line: int
    selector: str
    block: int = 0


def own_text(text: str) -> str:
    """text with the blocks `mb fmt` writes blanked, its line breaks kept."""
    lines = text.splitlines(keepends=True)
    inside = written([line.rstrip("\n") for line in lines])
    return "".join("\n" if n in inside else line for n, line in enumerate(lines))


def declarations(text: str, *, script_sheets: bool = True) -> list[Declaration]:
    """Every declaration in text, a report's HTML or a block's script, in order."""
    text = own_text(text)
    found: list[Declaration] = []
    outside: list[str] = []
    last = 0
    for element in STYLE_ELEMENT.finditer(text):
        found += _rules(text, element.start(2), element.end(2))
        outside.append(text[last : element.start(2)])
        outside.append(" " * (element.end(2) - element.start(2)))
        last = element.end(2)
    outside.append(text[last:])
    script = "".join(outside)
    for match in ATTRIBUTE.finditer(script):
        group = 3 if match.group(3) is not None else 4
        selector = f"<{match.group(1).lower()} {STYLE_ATTRIBUTE}>"
        found += _list(text, match.start(group), match.group(group), selector)
    for pattern in (CSS_TEXT, SET_ATTRIBUTE):
        for match in pattern.finditer(script):
            found += _list(text, match.start(2), match.group(2), SCRIPT)
    if script_sheets:
        for match in SHEET.finditer(script):
            sheet = WORKED_OUT.sub(lambda m: BLANK * len(m.group()), match.group(2))
            if RULE.search(sheet):
                begin, end = match.span(2)
                found += _rules(text[:begin] + sheet + text[end:], begin, end)
    for match in SET_PROPERTY.finditer(script):
        found += _one(text, match.start(), match.group(1), match.group(3))
    for match in ASSIGNED.finditer(script):
        if match.group(1) != "cssText":
            name = re.sub(r"[A-Z]", lambda c: "-" + c.group().lower(), match.group(1))
            found += _one(text, match.start(), name, match.group(3))
    return sorted(found, key=lambda declaration: declaration.line)


def sheet_declarations(css: str) -> list[Declaration]:
    """Every declaration of a stylesheet that is no file of a project: no block of
    `mb fmt` is skipped and no script is read."""
    return _rules(css, 0, len(css))


def line_of(text: str, offset: int) -> int:
    """The line, from 1, that offset sits on."""
    return text.count("\n", 0, offset) + 1


def _one(text: str, offset: int, name: str, value: str) -> list[Declaration]:
    if "${" in value:
        return []
    value = IMPORTANT.sub("", value.strip())
    line = line_of(text, offset)
    return [Declaration(name.strip().lower(), value, line, SCRIPT, offset)]


def _list(text: str, offset: int, body: str, selector: str) -> list[Declaration]:
    """The declarations of a `style` attribute or a cssText string."""
    found = []
    start = 0
    for part in _split(body, ";"):
        name, colon, value = part.partition(":")
        here = offset + start
        start += len(part) + 1
        if colon and "${" not in part and name.strip():
            found.append(
                Declaration(
                    name.strip().lower(),
                    IMPORTANT.sub("", value.strip()),
                    line_of(text, here + len(part) - len(part.lstrip())),
                    selector,
                    offset,
                )
            )
    return found


def _split(body: str, separator: str) -> list[str]:
    """body split at separator outside parentheses and quotes."""
    parts, depth, quote, start, escaped = [], 0, "", 0, False
    for index, char in enumerate(body):
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif quote:
            quote = "" if char == quote else quote
        elif char in "\"'":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth = max(0, depth - 1)
        elif char == separator and depth == 0:
            parts.append(body[start:index])
            start = index + 1
    return [*parts, body[start:]]


def _uncommented(css: str) -> str:
    """css with each comment outside a string blanked, its line breaks kept. A
    backslash escapes the character after it, inside a string or out."""
    out: list[str] = []
    quote, index = "", 0
    while index < len(css):
        char = css[index]
        if char == "\\":
            out.append(css[index : index + 2])
            index += 2
            continue
        if quote:
            quote = "" if char == quote else quote
        elif char in "\"'":
            quote = char
        elif css.startswith("/*", index):
            close = css.find("*/", index + 2)
            close = len(css) if close < 0 else close + 2
            out.append(re.sub(r"[^\n]", " ", css[index:close]))
            index = close
            continue
        out.append(char)
        index += 1
    return "".join(out)


def _rules(text: str, start: int, end: int) -> list[Declaration]:
    """The declarations of the stylesheet between start and end, each under the
    innermost selector around it; an at-rule's prelude stands in for a selector
    only where there is none. The descriptors of `@font-face` and `@page` are not
    the style of an element, so they are left out."""
    css = _uncommented(text[start:end])
    found: list[Declaration] = []
    preludes: list[str] = []
    blocks: list[int] = []
    depth, quote, begin, escaped = 0, "", 0, False

    def declare(stop: int) -> None:
        part = css[begin:stop]
        name, colon, value = part.partition(":")
        if not colon or not preludes or "{" in part or not name.strip():
            return
        if BLANK in part:
            return
        if any(prelude.lower().startswith(DESCRIPTORS) for prelude in preludes):
            return
        selector = next(
            (p for p in reversed(preludes) if not p.startswith("@")), preludes[-1]
        )
        offset = start + begin + len(part) - len(part.lstrip())
        found.append(
            Declaration(
                name.strip().lower(),
                IMPORTANT.sub("", " ".join(value.split())),
                line_of(text, offset),
                " ".join(selector.split()),
                blocks[-1],
            )
        )

    for index, char in enumerate(css):
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif quote:
            quote = "" if char == quote else quote
        elif char in "\"'":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth = max(0, depth - 1)
        elif depth:
            continue
        elif char == "{":
            preludes.append(css[begin:index].strip())
            blocks.append(start + index)
            begin = index + 1
        elif char == ";":
            declare(index)
            begin = index + 1
        elif char == "}":
            declare(index)
            if preludes:
                preludes.pop()
                blocks.pop()
            begin = index + 1
    return found
