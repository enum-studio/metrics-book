"""Fit text into its place on a slide.

PowerPoint makes a table's row taller when its text wraps, and the table then
runs into the block below it. So the text's size, the columns and the rows are
worked out here, from how wide the text is at most: the reader's machine may
draw it in another font than the page's.
"""

import math
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass

# The height of a line of text, as a multiple of its size.
LINE_HEIGHT = 1.2
LARGEST = 16.0

Cells = tuple[tuple[str, ...], ...]


@dataclass(frozen=True)
class TableFit:
    """A text size in points, with each column's width and row's height in inches."""

    size: float
    widths: tuple[float, ...]
    heights: tuple[float, ...]


def _character(character: str) -> float:
    """A character's width, about the widest of Inter, Arial, Verdana and Georgia."""
    if character in " .,'!ijlI·\u00a0":
        return 0.42
    if character in ':;|tfr()[]/-"\u202f':
        return 0.5
    if (
        character in "mwMW%@æÆœŒ…—―‰¼½¾жшщюыфЖШЩЮЫФМ"
        or unicodedata.east_asian_width(character) in "WF"
        or unicodedata.category(character).startswith("S")
    ):
        return 1.02
    return 0.82 if character.isupper() else 0.65


def _width(text: str, *, bold: bool) -> float:
    """The most room a text takes on one line, as a multiple of its size."""
    return sum(map(_character, text)) * (1.12 if bold else 1)


def _lines(text: str, room: float, *, bold: bool) -> int:
    """How many lines a text takes where `room` fits on one."""
    # A column as wide as its text holds it, whatever the rounding.
    room += 1e-6
    space = _width(" ", bold=bold)
    count = 0
    for paragraph in text.split("\n"):
        count += 1
        used = 0.0
        for index, word in enumerate(paragraph.split(" ")):
            needed = _width(word, bold=bold)
            before = space if index else 0.0
            if used + before + needed <= room:
                used += before + needed
                continue
            if used > 0:
                count += 1
            # A word wider than the cell breaks inside.
            over = max(0, math.ceil(needed / room) - 1)
            count += over
            used = needed - over * room
    return count


def _columns(natural: list[float], total: float) -> list[float]:
    """Share the width by what each column holds; only the widest ones give way."""
    if sum(natural) <= total:
        spare = total / sum(natural)
        return [width * spare for width in natural]
    left, room = sorted(natural), total
    while len(left) > 1 and left[0] * len(left) <= room:
        room -= left.pop(0)
    most = room / len(left)
    return [min(width, most) for width in natural]


def _largest(size: float, height: float, tall: Callable[[float], float]) -> float:
    """The largest size up to `size` with which what `tall` measures fits."""
    if tall(size) <= height:
        return size
    low, high = 0.001, size
    for _ in range(12):
        middle = (low + high) / 2
        if tall(middle) <= height:
            low = middle
        else:
            high = middle
    return low


def fit_text(text: str, width: float, height: float, size: float) -> float:
    """The text's size in points, up to `size`, with which it fits a box."""
    return _largest(
        size,
        height,
        lambda at: _lines(text, width * 72 / at, bold=False) * at * LINE_HEIGHT / 72,
    )


def fit_table(cells: Cells, width: float, height: float, *, margin: float) -> TableFit:
    """The largest text with which the rows fit `height`, wrapped lines included."""
    count = max(len(row) for row in cells)
    # A line of one cell runs across the table, so it says nothing of a column.
    rows = [row for row in cells if len(row) > 1 or count == 1]
    natural = [
        max(
            1.0,
            *(
                _width(row[column], bold=row is cells[0])
                for row in rows
                if column < len(row)
            ),
        )
        for column in range(count)
    ]

    def lay(size: float) -> tuple[list[float], list[float]]:
        each = margin * 72 / size
        total = width * 72 / size
        widths = _columns([text + each for text in natural], total)
        heights = []
        for index, row in enumerate(cells):
            across = len(row) == 1
            heights.append(
                max(
                    (
                        _lines(
                            text,
                            max(0.1, (total if across else widths[column]) - each),
                            bold=index == 0,
                        )
                        for column, text in enumerate(row)
                    ),
                    default=1,
                )
                * size
                * LINE_HEIGHT
                / 72
            )
        return [each * size / 72 for each in widths], heights

    size = _largest(
        min(LARGEST, height * 72 / LINE_HEIGHT / len(cells)),
        height,
        lambda at: sum(lay(at)[1]),
    )
    widths, heights = lay(size)
    # The rows share what is left, so a table still fills its place.
    spare = max(1.0, height / sum(heights))
    return TableFit(
        # A file holds hundredths of a point; rounded down, so the rows still fit.
        math.floor(size * 100) / 100,
        tuple(widths),
        tuple(each * spare for each in heights),
    )
