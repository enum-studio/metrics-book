"""Every way a credential's value may stand in a log or a service's answer."""

import base64
import binascii
import html
import json
import re
from collections import deque


def _credential_parts(value: str) -> tuple[str, ...]:
    pending = deque([value])
    parts: dict[str, None] = {}
    while pending:
        part = pending.popleft()
        if part in parts:
            continue
        parts[part] = None
        try:
            document = json.loads(part)
        except ValueError:
            document = None  # An opaque secret still needs whole-value redaction.
        if isinstance(document, dict):
            pending.extend(
                field
                for name in ("private_key", "private_key_id", "client_email")
                if isinstance(field := document.get(name), str) and field
            )
        if part.startswith("whsec_") and len(part) >= 22:
            # The key itself, which a service may show without the label.
            signing = part.removeprefix("whsec_")
            pending.extend((signing, signing.rstrip("=")))
        if part.lstrip().startswith("-----BEGIN "):
            pem = part.replace(r"\r\n", "\n").replace(r"\n", "\n").replace("\r\n", "\n")
            pending.append(pem)
            body = re.search(
                r"-----BEGIN ([A-Z0-9 ]+)-----(.*?)-----END \1-----", pem, re.DOTALL
            )
            if body:
                pending.append("".join(body[2].split()))
        try:
            encoded = "".join(part.split()).encode("ascii")
            decoded = base64.b64decode(
                encoded + b"=" * (-len(encoded) % 4), altchars=b"-_", validate=True
            ).decode("utf-8")
        except (binascii.Error, UnicodeError):
            continue  # Opaque values are not necessarily base64 text.
        if decoded:
            pending.append(decoded)
    return tuple(parts)


def credential_forms(value: str) -> list[str]:
    """The value and its parts, plain, wrapped and in base64, for `redact`."""
    values: list[str] = []
    for part in _credential_parts(value):
        values.append(part)
        if part != value:
            values.append(json.dumps(part)[1:-1])
        minimum = 4 if part.lstrip().startswith("-----BEGIN ") else 16
        values.extend(line for line in part.splitlines() if len(line) >= minimum)
        forms = [part]
        for encode in (base64.b64encode, base64.urlsafe_b64encode):
            encoded = encode(part.encode()).decode()
            forms.extend((encoded, encoded.rstrip("=")))
        for form in forms:
            values.append(form)
            values.extend(
                form[i : i + width]
                for width in (64, 76)
                for i in range(0, len(form), width)
                if len(form[i : i + width]) >= 4
            )
    return values


def answer_forms(value: str) -> list[str]:
    """`credential_forms`, and how an answer may hold the value inside other text:
    in hex, escaped for HTML, or somewhere in a longer base64 text."""
    raw = value.encode()
    values = [
        *credential_forms(value),
        html.escape(value),
        raw.hex(),
        raw.hex().upper(),
    ]
    if len(raw) < 8:
        # The sure part of so short a value is a few letters, which any text has.
        return values
    for before in range(3):
        # Three bytes are four letters. The first and last letter of the value also
        # hold bits of its neighbours, so only the letters between are sure.
        first = -(-before * 8 // 6)
        last = (before + len(raw)) * 8 // 6
        for encode in (base64.b64encode, base64.urlsafe_b64encode):
            values.append(encode(b"\0" * before + raw).decode()[first:last])
    return values
