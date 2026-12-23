import html
import json
import re
from collections.abc import Callable, Iterable
from urllib.parse import quote, quote_plus, unquote

MINIMUM_LENGTH = 4
REDACTED = "[redacted]"
# A character written with a backslash, as JSON and JavaScript do.
_ESCAPE = re.compile(
    r"\\(u\{0*[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-3]?[0-7]{1,2}|.)",
    re.DOTALL,
)
_CONTROLS = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
_DEPTH = 6


def written_forms(value: str) -> set[str]:
    """The value as given, and as a URL or a JSON string writes it into a log."""
    return {
        value,
        quote(value),
        quote(value, safe=""),
        quote_plus(value),
        json.dumps(value)[1:-1],
        json.dumps(value, ensure_ascii=False)[1:-1],
    }


def redact(text: str, values: Iterable[str]) -> str:
    """Replaces every occurrence of each value of four or more characters.

    Shorter values are left alone: replacing every "on" or "42" would wreck a
    log and hide nothing a real credential is made of. Each value is also found
    URL-encoded and JSON-escaped. Matches that overlap or touch become one
    span, so no part of either value is left beside the marker.
    """
    return redactor(values)(text)


def redactor(values: Iterable[str]) -> Callable[[str], str]:
    """`redact` for many texts and the same values: their forms are listed once."""
    forms = sorted(
        {
            form
            for value in values
            if len(value) >= MINIMUM_LENGTH
            for form in written_forms(value)
        },
        key=len,
        reverse=True,
    )
    if not forms:
        return str
    return lambda text: _replaced(text, forms)


def written_redactor(values: Iterable[str]) -> Callable[[str], str]:
    """`redactor` for text another service wrote, which may spell a value in escapes.

    Backslash escapes, HTML entities, percent escapes and NULs are read off, a layer
    at a time. Where a value shows only then, or layers are still left after a few,
    nothing of the text is kept. A value with escapes of its own is looked for as it
    reads too, since reading the text takes those off as well.
    """
    known = set(values)
    for value in tuple(known):
        known.update(_layers(value)[0])
    clean = redactor(known)

    def cleaned_whole(text: str) -> str:
        cleaned = clean(text)
        layers, all_read = _layers(cleaned)
        if not all_read or any(clean(layer) != layer for layer in layers):
            return REDACTED
        return cleaned

    return cleaned_whole


def _layers(text: str) -> tuple[list[str], bool]:
    """The text with one more layer of escapes read off each time, and whether none
    is left. A number too long to read leaves some."""
    layers: list[str] = []
    try:
        for _ in range(_DEPTH):
            once = _read_once(text)
            if once == text:
                return layers, True
            layers.append(once)
            text = once
        return layers, _read_once(text) == text
    except ValueError:
        return layers, False


def _read_once(text: str) -> str:
    plain = _ESCAPE.sub(_unescaped, text)
    return unquote(html.unescape(plain)).replace("\0", "")


def _unescaped(match: re.Match[str]) -> str:
    body = match[1]
    if body[0] in "01234567":
        code = int(body, 8)
    elif body[0] in "ux" and len(body) > 1:
        code = int(body[1:].strip("{}"), 16)
    else:
        return _CONTROLS.get(body, body)
    return chr(code) if code <= 0x10FFFF else match[0]


def _replaced(text: str, forms: list[str]) -> str:
    # Most texts hold none, and asking for each is much faster than one pattern
    # with every form of every value.
    held = [form for form in forms if form in text]
    if not held:
        return text
    # A lookahead matches at every position, so overlapping matches are all found;
    # longest first, each position's match is the longest form starting there.
    pattern = re.compile("(?=(" + "|".join(re.escape(form) for form in held) + "))")
    spans: list[tuple[int, int]] = []
    for match in pattern.finditer(text):
        start, end = match.start(), match.end(1)
        if spans and start <= spans[-1][1]:
            spans[-1] = (spans[-1][0], max(spans[-1][1], end))
        else:
            spans.append((start, end))
    kept: list[str] = []
    position = 0
    for start, end in spans:
        kept += [text[position:start], REDACTED]
        position = end
    return "".join([*kept, text[position:]])
