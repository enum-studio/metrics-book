"""Draws the picture in a story's still: icons, tiles, arrows and marks.

The picture is a list of pieces on a stage of 640 by 460, back to front, each
["name", ...places and sizes, optional look]. The icons are Lucide's (ISC).
"""

from __future__ import annotations

import html
import json
import math
from pathlib import Path
from typing import Any

ICONS = json.loads((Path(__file__).parent / "icons.json").read_text())
INK, PAPER, GOOD, BAD, WARN, SOFT = (
    "#171b1e",
    "#ffffff",
    "#7fd6a8",
    "#ff8a75",
    "#ffd45e",
    "#9db8ab",
)
LOOKS = {"": PAPER, "good": GOOD, "bad": BAD, "warn": WARN, "soft": SOFT, "ink": INK}


def icon(name: str, x: float, y: float, size: float, look: str = "") -> str:
    """Centred on x, y."""
    scale = size / 24
    return (
        f'<g transform="translate({x - size / 2} {y - size / 2}) scale({scale})"'
        f' fill="none" stroke="{LOOKS[look]}" stroke-width="1.9"'
        f' stroke-linecap="round" stroke-linejoin="round">{ICONS[name]}</g>'
    )


def tile(name: str, x: float, y: float, size: float, look: str = "") -> str:
    """An icon on a rounded square, centred on x, y."""
    half = size / 2
    return (
        f'<rect x="{x - half}" y="{y - half}" width="{size}" height="{size}"'
        f' rx="{size * 0.22}" fill="{LOOKS[look]}"/>'
        + icon(name, x, y, size * 0.6, "ink")
    )


def text(
    words: str, x: float, y: float, size: float, look: str = "", at: str = "middle"
) -> str:
    return (
        f'<text x="{x}" y="{y}" font-size="{size}" text-anchor="{at}"'
        f' fill="{LOOKS[look]}">{html.escape(words)}</text>'
    )


def mono(
    words: str, x: float, y: float, size: float, look: str = "", at: str = "start"
) -> str:
    return text(words, x, y, size, look, at).replace("<text", '<text class="typed"')


def box(
    x: float, y: float, width: float, height: float, look: str = "", round_: float = 22
) -> str:
    return (
        f'<rect x="{x}" y="{y}" width="{width}" height="{height}" rx="{round_}"'
        f' fill="{LOOKS[look]}"/>'
    )


def outline(x: float, y: float, width: float, height: float, look: str = "warn") -> str:
    """A dashed frame: something that is missing or empty."""
    return (
        f'<rect x="{x}" y="{y}" width="{width}" height="{height}" rx="20"'
        f' fill="none" stroke="{LOOKS[look]}" stroke-width="6"'
        ' stroke-dasharray="16 13"/>'
    )


def ring(x: float, y: float, wide: float, high: float, look: str = "warn") -> str:
    """A hand-drawn loop around what to look at."""
    left, right, top, foot = x - wide, x + wide, y - high, y + high
    return (
        f'<path d="M{right - wide * 0.3} {top + high * 0.12}'
        f"C{x} {top - high * 0.16} {left - wide * 0.05} {top + high * 0.2}"
        f" {left} {y + high * 0.1}C{left + wide * 0.02} {foot + high * 0.1}"
        f" {x + wide * 0.5} {foot + high * 0.16} {right} {y + high * 0.25}"
        f"C{right + wide * 0.16} {y - high * 0.6} {x + wide * 0.4} {top - high * 0.12}"
        f' {x - wide * 0.1} {top + high * 0.02}" fill="none"'
        f' stroke="{LOOKS[look]}" stroke-width="9" stroke-linecap="round"/>'
    )


def arrow(
    x: float, y: float, to_x: float, to_y: float, look: str = "", bend: float = 0
) -> str:
    """From x, y to a point, bent to one side by so many units."""
    long = math.hypot(to_x - x, to_y - y)
    mid_x = (x + to_x) / 2 - (to_y - y) / long * bend
    mid_y = (y + to_y) / 2 + (to_x - x) / long * bend
    turn = math.atan2(to_y - mid_y, to_x - mid_x)
    wings = [
        (to_x - 26 * math.cos(turn + side), to_y - 26 * math.sin(turn + side))
        for side in (0.55, -0.55)
    ]
    head = f"M{wings[0][0]} {wings[0][1]}L{to_x} {to_y}L{wings[1][0]} {wings[1][1]}"
    return (
        f'<path d="M{x} {y}Q{mid_x} {mid_y} {to_x} {to_y}{head}" fill="none"'
        f' stroke="{LOOKS[look]}" stroke-width="9" stroke-linecap="round"'
        ' stroke-linejoin="round"/>'
    )


def circle(x: float, y: float, radius: float, look: str = "") -> str:
    return (
        f'<circle cx="{x}" cy="{y}" r="{radius}" fill="{LOOKS[look]}"'
        f' fill-opacity="0.22" stroke="{LOOKS[look]}" stroke-width="6"/>'
    )


def strike(x: float, y: float, to_x: float, to_y: float, look: str = "bad") -> str:
    return (
        f'<path d="M{x} {y}L{to_x} {to_y}" stroke="{LOOKS[look]}"'
        ' stroke-width="11" stroke-linecap="round"/>'
    )


def pointer(x: float, y: float, size: float) -> str:
    """A mouse pointer whose tip is at x, y."""
    scale = size / 24
    return (
        f'<g transform="translate({x - 4 * scale} {y - 2 * scale}) scale({scale})">'
        '<path d="M4 2l15.5 11.2-6.9 1.1 4 7.1-3 1.6-4-7.2L4.7 20.5z" fill="#171b1e"'
        ' stroke="#fff" stroke-width="1.7" stroke-linejoin="round"/></g>'
    )


PIECES = {
    piece.__name__: piece
    for piece in (
        icon, tile, text, mono, box, outline, ring, arrow, circle, strike, pointer
    )
}  # fmt: skip


def draw(pieces: list[list[Any]]) -> str:
    drawn = "".join(PIECES[name](*places) for name, *places in pieces)
    return f'<svg class="art" viewBox="0 0 640 460">{drawn}</svg>'
