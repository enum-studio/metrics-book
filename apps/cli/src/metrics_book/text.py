"""The one way a text that is too long is cut, and what no text may hold."""

import re

ELLIPSIS = "…"
# What Postgres refuses in text and in JSON.
UNSTORABLE = re.compile("[\x00\ud800-\udfff]")


def cut(text: str, limit: int, *, in_bytes: bool = False) -> str:
    """text where it fits in limit, or its start with "…" after it, which fits.

    The limit counts characters, as Postgres' char_length does, or UTF-8 bytes
    with in_bytes. The start ends at the last whole word; a word that would take
    more than half of what is kept is cut inside instead. Redact before cutting:
    a cut can leave the start of a secret that no longer matches."""
    # A character is at most four bytes, so most texts need no encoding.
    if in_bytes and 4 * len(text) > limit:
        encoded = text.encode("utf-8", "replace")
        if len(encoded) <= limit:
            return text
        room = limit - len(ELLIPSIS.encode())
        head = text[: len(encoded[:room].decode("utf-8", "ignore"))]
    elif len(text) <= limit:
        return text
    else:
        head = text[: limit - len(ELLIPSIS)]
    if not (text[len(head)].isspace() or head[-1:].isspace()):
        words = head.rsplit(maxsplit=1)
        if len(words) == 2 and 2 * len(words[0]) >= len(head):
            head = words[0]
    return head.rstrip() + ELLIPSIS
