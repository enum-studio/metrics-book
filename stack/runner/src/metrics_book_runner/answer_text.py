"""A service's answer without the run's credentials, before a handler reads it."""

import json
from collections.abc import Callable
from typing import Any


def without_credentials(body: bytes, clean: Callable[[str], str]) -> str | None:
    """The answer as text, or None for one that is not text.

    `clean` is `written_redactor` of the run's credentials. JSON is read and written
    again: a character may be escaped in many ways, and a name may stand there twice,
    so only the read values show what the text holds.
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
        return clean(text)
    try:
        written = json.dumps(document, ensure_ascii=False)
        if clean(written) == written:
            return written
        return json.dumps(_cleaned(document, clean), ensure_ascii=False)
    except RecursionError:
        return None


def _cleaned(value: Any, clean: Callable[[str], str]) -> Any:
    if isinstance(value, str):
        return clean(value)
    if isinstance(value, list):
        return [_cleaned(each, clean) for each in value]
    if isinstance(value, dict):
        return {clean(name): _cleaned(each, clean) for name, each in value.items()}
    if value is None or isinstance(value, bool):
        return value
    # A credential of digits alone may come back as a number.
    text = str(value)
    cleaned = clean(text)
    return value if cleaned == text else cleaned
