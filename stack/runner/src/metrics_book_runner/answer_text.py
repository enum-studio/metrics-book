"""A service's answer without the run's credentials, before a handler reads it."""

import json
import re
from collections.abc import Callable
from typing import Any

# What JSON and JavaScript write with a backslash. A service may echo a credential
# that way in a body that is not one JSON document: lines of them, a script in a
# page, JSON inside a JSON text.
_ESCAPE = re.compile(r"\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)", re.DOTALL)
_CONTROLS = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
_DEPTH = 6


def without_credentials(body: bytes, clean: Callable[[str], str]) -> str | None:
    """The answer as text, or None for one that is not text.

    JSON is read and written again: a character may be escaped in many ways, and a
    name may stand there twice, so only the read values show what the text holds.
    """
    try:
        text = body.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None
    # UTF-16 and UTF-32 decode as UTF-8 to text with NULs between the letters.
    if "\0" in text:
        return None
    try:
        document = json.loads(text)
    except (ValueError, RecursionError):
        return _safe(text, clean)
    try:
        written = json.dumps(document, ensure_ascii=False)
        if _safe(written, clean) == written:
            return written
        return json.dumps(_cleaned(document, clean), ensure_ascii=False)
    except RecursionError:
        return None


def _safe(text: str, clean: Callable[[str], str]) -> str:
    """The text cleaned, or nothing of it where a credential shows only unescaped."""
    cleaned = clean(text)
    plain = cleaned
    for _ in range(_DEPTH):
        once = _ESCAPE.sub(_unescaped, plain)
        if once == plain:
            break
        plain = once
        if clean(plain) != plain:
            return "[redacted]"
    return cleaned


def _unescaped(match: re.Match[str]) -> str:
    body = match[1]
    if len(body) > 1:
        return chr(int(body[1:], 16))
    return _CONTROLS.get(body, body)


def _cleaned(value: Any, clean: Callable[[str], str]) -> Any:
    if isinstance(value, str):
        return _safe(value, clean)
    if isinstance(value, list):
        return [_cleaned(each, clean) for each in value]
    if isinstance(value, dict):
        return {
            _safe(name, clean): _cleaned(each, clean) for name, each in value.items()
        }
    if value is None or isinstance(value, bool):
        return value
    # A credential of digits alone may come back as a number.
    text = str(value)
    cleaned = clean(text)
    return value if cleaned == text else cleaned
