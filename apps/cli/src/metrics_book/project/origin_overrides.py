"""The name=origin entries of APP_ORIGINS and CONNECTION_ORIGINS."""

import re
from collections.abc import Collection
from typing import Final

from metrics_book.project import ProjectError

# Printable ASCII alone, so that both parsers call the same text whitespace.
ENTRY: Final = re.compile(r"([a-z0-9_]+)=([!-~]+)")
# Only these are trimmed; any other whitespace, or a BOM, is refused.
BLANKS: Final = " \t"
MAX_BYTES: Final = 8192


def refuse(at: str, message: str) -> ProjectError:
    # Never the address itself: a pasted one can hold a password.
    return ProjectError(f"{at} {message}", field=at)


def read_overrides(
    value: str,
    known: Collection[str],
    *,
    variable: str,
    unknown: str,
    example: str,
) -> dict[str, str]:
    """A variable's name=origin entries, or the entry that cannot be read."""
    found: dict[str, str] = {}
    if len(value.encode("utf-8", "surrogatepass")) > MAX_BYTES:
        raise ProjectError(f"{variable}: is over 8 KiB", field=variable)
    if not value.strip(BLANKS):
        return found
    for index, entry in enumerate(value.split(","), start=1):
        at = f"{variable}: entry {index}"
        parsed = ENTRY.fullmatch(entry.strip(BLANKS))
        if parsed is None:
            raise refuse(
                at, f"must be name=origin, such as {example}, with a comma between two"
            )
        name, origin = parsed.groups()
        if name not in known:
            raise refuse(at, unknown)
        if name in found:
            raise refuse(at, f"names {name} a second time")
        found[name] = origin
    return found
