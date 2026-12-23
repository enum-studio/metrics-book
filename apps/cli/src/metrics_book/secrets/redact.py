import json
import re
from collections.abc import Callable, Iterable
from urllib.parse import quote, quote_plus

MINIMUM_LENGTH = 4
REDACTED = "[redacted]"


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
