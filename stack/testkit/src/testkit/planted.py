"""Made-up secret values a test can look for wherever one must never appear."""

import base64
import hashlib
from collections.abc import Mapping

LETTERS = "GHJKQVWXYZghjkqvwxyz"


def planted(name: str) -> str:
    """A value for name that passes every rule for a hint. Any five characters of
    it in a row hold three of LETTERS, which no hexadecimal digest and no ordinary
    word does, so finding them anywhere means finding a piece of the value."""
    return "".join(
        LETTERS[byte % len(LETTERS)] if index % 3 else "23456789"[byte % 8]
        for index, byte in enumerate(hashlib.sha512(name.encode()).digest())
    )


def traces(value: str) -> set[str]:
    """What a copy of value leaves behind: itself in base64 and in hexadecimal,
    wherever in a longer text it was encoded, and each five characters in a row."""
    raw = value.encode()
    return {
        raw.hex(),
        raw.hex().upper(),
        # The first and last groups also hold a neighbour's bits.
        *(base64.b64encode(b"\0" * shift + raw).decode()[4:-4] for shift in range(3)),
        *(value[at : at + 5] for at in range(len(value) - 4)),
    }


def leaks(values: Mapping[str, str], places: Mapping[str, str]) -> list[str]:
    """Where a piece of a value is, as "<name> in <place>", without the piece."""
    return [
        f"{name} in {place}"
        for name, value in values.items()
        for place, text in places.items()
        if any(trace in text for trace in traces(value))
    ]
