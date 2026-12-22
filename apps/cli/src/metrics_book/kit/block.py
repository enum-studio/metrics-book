"""The kit block: the core's kit.css (packages/kit), written by mb fmt into each
report after the look block, between `/* kit <version>: ... */` and `/* kit end */`
(design kit, K2).

kit.css is static and the core's, so a span between kit markers counts as the kit
block only when it is exactly the block of this core, or of an earlier core that
shipped one (EARLIER). Any other text between kit markers is the report's own CSS:
the colour scan reads it and the template lock hashes it.
"""

import hashlib
import re
from functools import cache

import yaml

from metrics_book.assets import ASSETS

KIT_START = "/* kit "
KIT_END = "/* kit end */"
BLOCK_INDENT = "      "
NOTE = "written by mb fmt from the core's kit; change the brand, not this block"
# The marker line of a kit block exactly as mb fmt writes it, of any version.
MARKER = re.compile(
    re.escape(BLOCK_INDENT)
    + r"/\* kit \d{1,3}\.\d{1,3}\.\d{1,3}: "
    + re.escape(NOTE)
    + r" \*/"
)
# The sha256 of the lines between the markers of each kit block an earlier core
# wrote, so a report from before an upgrade holds a stale block, which mb fmt
# replaces, and not CSS of its own.
EARLIER: frozenset[str] = frozenset(
    {
        # 0.1.0, shipped in core 0.1.2.
        "e984056b1475aabc1831b59b6e9263ff79e9798d0642923c1ccd5e611d192418",
        # 0.2.0, shipped in core 0.3.0.
        "d1ce4d4d94d7991de5121eac2a4138221ad68e1a6a100dd7ce134a55c8df42fb",
        # 0.3.0, shipped in core 0.3.2 only; core 0.3.0 and 0.3.1 carry kit 0.2.0.
        "2388d233646b36a1f6e51033ddc6c6d0591b1dba586a02e49c346f72097fe1cb",
        # 0.4.0, the status chip, on main between core 0.3.2 and the next release.
        "d04dc850eb1761174b7a13e888fb3a68e1f9f1443d2f03bb3f62a9575ef2c2e4",
        # 0.5.0, before segmented controls drew their focus ring inside.
        "14678a9f9b3f3865620030ec1b251715b01d6e7521dc7c30d4907e72fbf29657",
        # 0.5.1, before the chart text classes.
        "080ad7540d39e60980d676e6ba2d1df14509198fa3b224bd2864b0cb0a92ec2c",
        # 0.6.0, shipped from core 0.5.19, before the plan line was dotted.
        "bcbbe1bf112ff7b0a0c07a4f23a617c58726fa2cf7190ced47169766aef18e3b",
        # 0.6.1, before the look's bold tiles, filled choices and card tables.
        "40aba2cae0ece06ef0702e0ada1ccfb827be0cb2e8d201bee0b902c213e7026d",
        # 0.7.0, shipped from core 0.5.25, before a drawing's metric name.
        "cbb64f42ac806e2e48b4bb9d5cf0deae78bce7ea698c1332a65d5a5837ec42ea",
    }
)
# Copies of packages/kit, kept equal to it by apps/cli/scripts/sync_assets.py.
KIT = ASSETS / "kit"


@cache
def css() -> str:
    """The core's kit.css."""
    return (KIT / "kit.css").read_text()


@cache
def manifest() -> dict[str, object]:
    """packages/kit/components.yml: the version and every component."""
    loaded = yaml.safe_load((KIT / "components.yml").read_text())
    if not isinstance(loaded, dict):
        raise ValueError("components.yml is not a mapping")
    return loaded


def version() -> str:
    return str(manifest()["version"])


def _body(source: str) -> list[str]:
    """kit.css's lines indented to sit inside a report's <style>, as prettier
    indents them there; a blank line stays empty."""
    return [BLOCK_INDENT + line if line else "" for line in source.splitlines()]


@cache
def block() -> str:
    """The kit block of a report, with no final newline."""
    return "\n".join(
        [
            f"{BLOCK_INDENT}{KIT_START}{version()}: {NOTE} */",
            *_body(css()),
            f"{BLOCK_INDENT}{KIT_END}",
        ]
    )


def spans(lines: list[str]) -> list[tuple[int, int]]:
    """The first and last line index of each span between kit markers."""
    found: list[tuple[int, int]] = []
    start: int | None = None
    for index, line in enumerate(lines):
        text = line.strip()
        if text == KIT_END and start is not None:
            found.append((start, index))
            start = None
        elif text.startswith(KIT_START) and text != KIT_END:
            start = index
    return found


def _digest(lines: list[str]) -> str:
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def _line(line: str) -> str:
    """A line as split with or without its end, less a final newline only: a
    carriage return, form feed or Unicode line separator stays, so a span holding
    one is never a block a core wrote, though Python splits lines there."""
    return line[:-1] if line.endswith("\n") else line


def is_kit(lines: list[str], first: int, last: int) -> bool:
    """Whether the span from first to last is a kit block a core wrote: this core's
    exactly, or an earlier one's, its marker whole and its lines a known digest."""
    span = [_line(line) for line in lines[first : last + 1]]
    if "\n".join(span) == block():
        return True
    return (
        bool(MARKER.fullmatch(span[0]))
        and span[-1] == BLOCK_INDENT + KIT_END
        and _digest(span[1:-1]) in EARLIER
    )


def is_current(lines: list[str], first: int, last: int) -> bool:
    span = [_line(line) for line in lines[first : last + 1]]
    return "\n".join(span) == block()
