"""Names of test containers, networks and namespaces that fit where they are used."""

import hashlib
import re
from pathlib import Path

DNS_LABEL = 63
"""Docker resolves container names and network aliases as hosts, and a DNS
label holds 63 characters."""


def checkout_id(root: Path, separator: str = "_") -> str:
    """A checkout as the first 12 characters of its folder name and a digest of
    its path.

    The test VM names each checkout by its full 40-character commit, so a name
    built from the whole folder name passes a DNS label; the digest keeps two
    checkouts with the same first 12 characters apart.
    """
    slug = re.sub(r"[^a-z0-9]+", separator, root.name.lower())[:12]
    digest = hashlib.sha256(str(root).encode()).hexdigest()[:8]
    return f"{slug}{separator}{digest}"


def label(*parts: str, separator: str = "_", limit: int = DNS_LABEL) -> str:
    """Join parts into one name, refused when it passes the limit."""
    name = separator.join(parts)
    if len(name) > limit:
        raise ValueError(f"{name} has {len(name)} characters; the limit is {limit}")
    return name
