"""A table keeps to its place on a slide, however its text wraps."""

from datetime import date
from io import BytesIO
from itertools import pairwise

import pytest
from PIL import Image, ImageFont
from pptx import Presentation

from metrics_book_runner import page_powerpoint as export
from metrics_book_runner.page_powerpoint_capture import (
    Block,
    Look,
    RenderedPage,
    Section,
)
from metrics_book_runner.page_powerpoint_table import LINE_HEIGHT, fit_table

LOOK = Look("Arial", "Arial", "112233", "FFFFFF", "0000FF")
SALES = (
    ("Category", "Net sales excl VAT", "Net sales excl VAT vs last year", "Share"),
    *(
        (f"Category {n}", "142,813.18 €", "↓ 15.9 % down, worse", "50.7 %")
        for n in range(22)
    ),
)
ORDERS = (
    ("Channel", "Number of orders", "Share of orders with discount code"),
    *((f"Channel {n}", "518", "5.5 %") for n in range(9)),
    ("Parts by category are not shown.",),
)
REMARKS = (
    ("Product", "Remark", "Net sales"),
    *(
        (f"Product {n}", "A remark that takes more than one line. " * (1 + n % 4), "7")
        for n in range(14)
    ),
    ("Unbroken", "x" * 400, "7"),
)


def _slide(*blocks: Block):
    page = RenderedPage("Sales", LOOK, (Section("Sales", blocks),))
    return Presentation(
        BytesIO(export.powerpoint(page, {}, exported_on=date(2026, 12, 19)))
    ).slides[1]


def _wrapped(text: str, font: ImageFont.FreeTypeFont, room: float) -> int:
    """The lines a text takes in a real font, broken as PowerPoint breaks it."""
    count, line = 1, ""
    for word in text.split(" "):
        longer = f"{line} {word}" if line else word
        if font.getlength(longer) <= room:
            line = longer
            continue
        count += bool(line)
        line = word
        while font.getlength(line) > room:
            fits = next(
                n for n in range(len(line), 0, -1) if font.getlength(line[:n]) <= room
            )
            line, count = line[fits:], count + 1
    return count


def _drawn(shape) -> float:
    """How tall the table is once each row has grown to hold its text, in EMU."""
    table, height = shape.table, 0
    for row in table.rows:
        lines = 1
        for cell, column in zip(row.cells, table.columns, strict=True):
            if cell.is_spanned:
                continue
            size = cell.text_frame.paragraphs[0].font.size
            # Pillow's own font at 100 pixels; a cell's room in the same measure.
            font = ImageFont.load_default(100)
            width = shape.width if cell.is_merge_origin else column.width
            room = (width - cell.margin_left - cell.margin_right) / size * 100
            lines = max(lines, _wrapped(cell.text, font, room))
        height += max(row.height, lines * size * LINE_HEIGHT)
    return height


@pytest.mark.parametrize(
    "blocks",
    [
        # One under the other, as a section of two tables stands on a page.
        (
            Block("table", (0, 0, 1150, 825), SALES),
            Block("table", (0, 850, 1150, 440), ORDERS),
        ),
        # Long texts in half the width, beside and above other tables.
        (
            Block("table", (0, 0, 560, 500), REMARKS),
            Block("table", (590, 0, 560, 240), ORDERS),
            Block("table", (590, 260, 560, 240), ORDERS, title="All dates"),
        ),
        # A first table of many rows.
        (
            Block("table", (0, 0, 1150, 4000), (SALES[0], *SALES[1:] * 9)),
            Block("table", (0, 4020, 1150, 440), ORDERS),
        ),
    ],
    ids=["stacked", "long texts", "many rows"],
)
def test_no_table_runs_into_the_block_below_it(blocks: tuple[Block, ...]) -> None:
    slide = _slide(*blocks)
    tables = [shape for shape in slide.shapes if shape.has_table]
    assert len(tables) == len(blocks)
    for shape in tables:
        # Rounding to whole EMU adds at most one a row.
        assert _drawn(shape) <= shape.height + len(shape.table.rows)
        assert sum(column.width for column in shape.table.columns) <= shape.width
    for left in {shape.left for shape in tables}:
        column = [shape for shape in tables if shape.left == left]
        for above, below in pairwise(column):
            assert above.top + above.height <= below.top
        assert column[-1].top + column[-1].height <= export.Inches(7.5)


def test_a_tall_section_gives_tables_its_width_and_pictures_their_shape() -> None:
    image = BytesIO()
    Image.new("RGB", (800, 400)).save(image, "PNG")
    slide = _slide(
        Block("table", (0, 0, 560, 1200), SALES),
        Block("trend", (600, 0, 400, 200), png=image.getvalue()),
    )
    table = next(shape for shape in slide.shapes if shape.has_table)
    picture = next(
        shape
        for shape in slide.shapes
        if not shape.has_text_frame and not shape.has_table
    )
    assert table.width / 914400 == pytest.approx(560 * 12.1 / 1000, abs=0.01)
    assert picture.width / picture.height == pytest.approx(2, abs=0.01)
    assert picture.left >= table.left + table.width


def test_a_table_whose_rows_fit_keeps_its_text_size() -> None:
    fit = fit_table((("Country", "Sales"), ("Denmark", "12")), 6, 1.2, margin=0.08)
    assert fit.size == 16
    assert sum(fit.heights) == pytest.approx(1.2)
    # The wider text has the wider column.
    assert fit.widths[0] > fit.widths[1]


def test_powerpoint_reads_the_look_from_the_text_itself() -> None:
    table = next(
        shape.table
        for shape in _slide(Block("table", (0, 0, 1150, 825), SALES)).shapes
        if shape.has_table
    )
    for row, bold in ((0, True), (1, None)):
        paragraph = table.cell(row, 0).text_frame.paragraphs[0]
        font = paragraph.runs[0].font
        assert font.size == paragraph.font.size
        assert (font.name, font.bold) == ("Arial", bold)
        assert font.color.rgb == export.RGBColor.from_string("112233")
