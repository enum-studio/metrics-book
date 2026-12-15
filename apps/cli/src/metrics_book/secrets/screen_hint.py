"""What a container may report of one secret to the app database: four characters
of a token a vendor generated, and a mark that tells whether the value changed.

Narrower than hint.py on purpose: mb's hint reaches someone who holds the
provider's credential, a report reaches people who do not. The api has a twin in
TypeScript (apps/api/src/secrets/screen-hint.ts), and screen_hint_cases.json
holds both to the same answers.
"""

import base64
import hashlib
import hmac
import json
import re
from typing import NoReturn

SHOWN = 4
MIN_LENGTH = 24
MIN_DIFFERENT = 10
MIN_PART = 12
TOKEN = re.compile(r"[A-Za-z0-9_.~+/=-]+")
BASE64 = re.compile(r"([A-Za-z0-9+/_-]+)=*")
# The package, sync, connection or channel whose secret this is: its own name
# says nothing about the value.
OWNER = re.compile(r"(?:SOURCES|DESTINATION|CONNECTION|NOTIFY)__.+?__(.+)")
# Anywhere in the name.
FORBIDDEN_TEXT = ("PASSW", "PASSC", "PASSP", "PWD", "PRIVATE", "CRED", "DSN")
# A whole part of it between underscores, trailing digits aside.
FORBIDDEN_PARTS = frozenset(
    [
        *("PASS", "DBPASS", "USERPASS", "PW", "PIN", "PINCODE", "AUTH", "BASICAUTH"),
        *("URL", "URI", "JSON", "PEM", "CERT", "CONN", "CONNSTR", "CONNECTION"),
        *("WEBHOOK", "USER", "USERNAME", "LOGIN", "EMAIL"),
    ]
)
MARK_LABEL = b"metrics-book secrets change mark"


def forbidden_word(name: str) -> str | None:
    """The word that says the name's value is no vendor token, or None."""
    owned = OWNER.fullmatch(name)
    read = owned[1] if owned else name
    for text in FORBIDDEN_TEXT:
        if text in read:
            return text
    parts = [part.rstrip("0123456789") for part in read.split("_")]
    for part, following in zip(parts, [*parts[1:], ""], strict=True):
        if part in FORBIDDEN_PARTS and (part, following) != ("AUTH", "TOKEN"):
            return part
    return None


def screen_hint(name: str, value: str, *, last4: bool) -> str | None:
    """The value's last four characters, or None.

    last4 is the manifest's `hint: last4`. No caller is told which rule gave
    None: "too short" would be the more useful half of a guess.
    """
    if not last4 or forbidden_word(name) is not None:
        return None
    tail = value[-8:]
    if (
        len(value) < MIN_LENGTH
        or not TOKEN.fullmatch(value)
        or len(set(value)) < MIN_DIFFERENT
        or not re.search("[0-9]", value)
        or not re.fullmatch("[A-Za-z0-9]{8}", tail)
        # So the value holds a letter as well as a digit.
        or re.fullmatch("[0-9]{8}", tail)
        or holds_readable_base64(value)
    ):
        return None
    return value[-SHOWN:]


def holds_readable_base64(value: str) -> bool:
    """Whether the value, or a long part of it between dots, is text in base64,
    as user:password is in a basic auth header."""
    parts = value.split(".")
    if len(parts) == 3 and all(decodes_to_object(part) for part in parts[:2]):
        # A JWT's header and payload are always readable; its signature never is.
        return decodes_to_text(parts[2])
    return any(decodes_to_text(part) for part in parts if len(part) >= MIN_PART)


def decoded_base64(text: str) -> bytes | None:
    found = BASE64.fullmatch(text)
    if found is None or len(found[1]) % 4 == 1:
        return None
    body = found[1].replace("-", "+").replace("_", "/")
    return base64.b64decode(body + "=" * (-len(body) % 4))


def decodes_to_text(text: str) -> bool:
    decoded = decoded_base64(text)
    return decoded is not None and all(
        32 <= byte <= 126 for byte in decoded.rstrip(b"\r\n")
    )


def decodes_to_object(text: str) -> bool:
    decoded = decoded_base64(text)
    if decoded is None:
        return False
    try:
        # Read as JSON.parse does: no NaN or Infinity, and a whole number of any
        # length, which Python's int refuses past 4,300 digits.
        read = json.loads(
            decoded.decode(errors="replace"),
            parse_int=float,
            parse_constant=not_json,
        )
        return isinstance(read, dict)
    # RecursionError: JSON nested deeper than Python reads, so no JWT.
    except (ValueError, RecursionError):
        return False


def not_json(constant: str) -> NoReturn:
    raise ValueError(f"{constant} is not JSON")


def change_mark(key: str, name: str, value: str) -> str:
    """16 bits of an HMAC over the name and the value, so a later report can tell
    that the value changed. key is a secret the container holds and the database
    does not."""
    # Only a container's report needs it, and every mb command loads the manifest.
    from cryptography.hazmat.primitives.hashes import SHA256
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    derived = HKDF(algorithm=SHA256(), length=32, salt=None, info=MARK_LABEL).derive(
        encoded(key)
    )
    # The name's length first, so no other name and value give the same input.
    name_bytes = encoded(name)
    message = len(name_bytes).to_bytes(4) + name_bytes + encoded(value)
    return hmac.new(derived, message, hashlib.sha256).hexdigest()[:4]


def encoded(text: str) -> bytes:
    # An environment value that is not UTF-8 reaches Python as surrogates.
    return text.encode("utf-8", "surrogateescape")
