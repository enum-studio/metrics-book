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
COMMENT = re.compile(r"/\*.*?\*/", re.DOTALL)
ATTRIBUTE = re.compile(
    r"<([a-zA-Z][\w-]*)\b[^<>]*?\bstyle\s*=\s*(\"([^\"]*)\"|'([^']*)')", re.DOTALL
)
CSS_TEXT = re.compile(r"\.style\.cssText\s*\+?=\s*([\"'`])(.*?)\1", re.DOTALL)
SET_ATTRIBUTE = re.compile(
    r"setAttribute\(\s*[\"']style[\"']\s*,\s*([\"'`])(.*?)\1", re.DOTALL
)
SET_PROPERTY = re.compile(
    r"\.style\.setProperty\(\s*[\"']([\w-]+)[\"']\s*,\s*([\"'`])(.*?)\2", re.DOTALL
)
ASSIGNED = re.compile(r"\.style\.([a-zA-Z]+)\s*=\s*([\"'`])(.*?)\2", re.DOTALL)
IMPORTANT = re.compile(r"\s*!\s*important\s*$", re.IGNORECASE)
STYLE_ATTRIBUTE = "style attribute"
SCRIPT = "script"


@dataclass(frozen=True)
class Declaration:
    """One `property: value`, the property in lower case and the value with no
    `!important`. selector is the rule's, `<tag style>` for an attribute, or
    `script` for a style string."""

    property: str
    value: str
    line: int
    selector: str


def declarations(text: str) -> list[Declaration]:
    """Every declaration in text, a report's HTML or a block's script, in order."""
    lines = text.splitlines(keepends=True)
    inside = written([line.rstrip("\n") for line in lines])
    text = "".join("\n" if n in inside else line for n, line in enumerate(lines))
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
    for match in SET_PROPERTY.finditer(script):
        found += _one(text, match.start(), match.group(1), match.group(3))
    for match in ASSIGNED.finditer(script):
        if match.group(1) != "cssText":
            name = re.sub(r"[A-Z]", lambda c: "-" + c.group().lower(), match.group(1))
            found += _one(text, match.start(), name, match.group(3))
    return sorted(found, key=lambda declaration: declaration.line)


def _line(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def _one(text: str, offset: int, name: str, value: str) -> list[Declaration]:
    if "${" in value:
        return []
    value = IMPORTANT.sub("", value.strip())
    return [Declaration(name.strip().lower(), value, _line(text, offset), SCRIPT)]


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
                    _line(text, here + len(part) - len(part.lstrip())),
                    selector,
                )
            )
    return found


def _split(body: str, separator: str) -> list[str]:
    """body split at separator outside parentheses and quotes."""
    parts, depth, quote, start = [], 0, "", 0
    for index, char in enumerate(body):
        if quote:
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


def _rules(text: str, start: int, end: int) -> list[Declaration]:
    """The declarations of the stylesheet between start and end, each under the
    innermost selector around it; an at-rule's prelude stands in for a selector
    only where there is none, as in `@font-face`."""
    css = COMMENT.sub(lambda c: re.sub(r"[^\n]", " ", c.group()), text[start:end])
    found: list[Declaration] = []
    preludes: list[str] = []
    depth, quote, begin = 0, "", 0

    def declare(stop: int) -> None:
        part = css[begin:stop]
        name, colon, value = part.partition(":")
        if not colon or not preludes or "{" in part or not name.strip():
            return
        selector = next(
            (p for p in reversed(preludes) if not p.startswith("@")), preludes[-1]
        )
        offset = start + begin + len(part) - len(part.lstrip())
        found.append(
            Declaration(
                name.strip().lower(),
                IMPORTANT.sub("", " ".join(value.split())),
                _line(text, offset),
                " ".join(selector.split()),
            )
        )

    for index, char in enumerate(css):
        if quote:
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
            begin = index + 1
        elif char == ";":
            declare(index)
            begin = index + 1
        elif char == "}":
            declare(index)
            if preludes:
                preludes.pop()
            begin = index + 1
    return found
