"""A value's hint: enough to say which value it is, and nothing an attacker could use.

The one place a value becomes something an agent may see. Every command that
names a value uses it.
"""

import re
from urllib.parse import urlsplit, urlunsplit

LONG_ENOUGH = 16
LONGEST_PREFIX = 8
SHOWN_TAIL = 4
# A prefix shows only while this many characters stay hidden.
MIN_HIDDEN = 16
MASK = "••••"
# A vendor's public prefix is lowercase words joined by _ or -: shpat_, sk_live_,
# xoxb-. A random value that happens to contain a dash early on does not match.
PREFIX = re.compile(r"(?:[a-z][a-z0-9]*[_-])+")


def characters(count: int) -> str:
    return f"{count} character{'s' if count != 1 else ''}"


def hint(value: str, *, length_only: bool = False) -> str:
    """Its length for a short value or a name marked `hint: none`; the URL with its
    password masked; else the public prefix, the last 4 characters and the length."""
    if length_only or len(value) < LONG_ENOUGH:
        return characters(len(value))
    masked = mask_password(value)
    if masked is not None:
        return masked
    prefix = next(
        (
            value[:end]
            for end in range(LONGEST_PREFIX, 0, -1)
            if PREFIX.fullmatch(value[:end])
        ),
        "",
    )
    if len(value) - len(prefix) - SHOWN_TAIL < MIN_HIDDEN:
        prefix = ""
    return f"{prefix}…{value[-SHOWN_TAIL:]} ({characters(len(value))})"


def mask_password(value: str) -> str | None:
    """The URL with its password masked and its path left out, which can carry a
    secret of its own. None for no password, or a username long enough to be a
    token (`https://ghp_...:x-oauth-basic@github.com`): that goes the generic way."""
    parts = urlsplit(value)
    if not (parts.scheme and parts.netloc and parts.password is not None):
        return None
    if len(parts.username or "") >= LONG_ENOUGH:
        return None
    host = parts.netloc.rpartition("@")[2]
    netloc = f"{parts.username}:{MASK}@{host}"
    hidden = parts.path.strip("/") or parts.query or parts.fragment
    return urlunsplit((parts.scheme, netloc, "/…" if hidden else "", "", ""))
