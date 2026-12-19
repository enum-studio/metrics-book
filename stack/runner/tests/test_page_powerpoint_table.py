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
    Tile,
)
from metrics_book_runner.page_powerpoint_table import (
    LINE_HEIGHT,
    _width,
    fit_table,
)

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


# Widths measured in Inter, the kit's own font, as regular and bold text. Its
# figures and hyphens are the widest of the fonts a machine falls back to.
@pytest.mark.parametrize(
    ("text", "regular", "bold"),
    [
        ("-", 0.46, 0.47),
        ("2024-04-04", 5.83, 6.16),
        ("4400440044", 6.39, 6.85),
        ("142,813.18 €", 6.57, 6.89),
        ("(GHOWM)", 4.8, 5.06),
        ("number", 3.65, 3.83),
    ],
)
def test_text_is_estimated_at_least_as_wide_as_inter_draws_it(
    text: str, regular: float, bold: float
) -> None:
    assert _width(text, bold=False) >= regular
    assert _width(text, bold=True) >= bold


def test_a_column_as_wide_as_its_text_keeps_it_on_one_line() -> None:
    rows = tuple((f"2026-01-{day:02}", "Fine", "843,752 €") for day in range(1, 25))
    remark = ("2026-01-31", "A remark of many words. " * 13, "7")
    fit = fit_table((("Day", "Remark", "Net sales"), *rows, remark), 5, 2, margin=0.08)
    assert max(fit.heights[:-1]) == pytest.approx(min(fit.heights))
    # Counted as two lines by a rounding error, the dates would halve the text.
    assert fit.size > 4


def test_tiles_above_a_tall_table_keep_text_that_can_be_read() -> None:
    tiles = tuple(Tile(name, "1,234", "+5 %") for name in ("Orders", "Sales", "Rate"))
    slide = _slide(
        Block("kpi_tiles", (0, 0, 1150, 120), tiles=tiles, title="Last month"),
        Block("table", (0, 140, 1150, 800), SALES),
        Block("table", (0, 960, 1150, 300), ORDERS),
    )
    sizes = {
        shape.text: shape.text_frame.paragraphs[0].runs[0].font.size.pt
        for shape in slide.shapes
        if shape.has_text_frame and shape.text
    }
    assert sizes["Last month"] > 8
    assert sizes["Orders\n1,234\n+5 %"] > 8


def test_a_row_with_fewer_cells_leaves_none_at_the_default_size() -> None:
    table = next(
        shape.table
        for shape in _slide(
            Block("table", (0, 0, 1150, 400), (("A", "B", "C"), ("a", "b"), ()))
        ).shapes
        if shape.has_table
    )
    for row in table.rows:
        for cell in row.cells:
            assert cell.margin_top == cell.margin_bottom == 0
            assert cell.text_frame.paragraphs[0].line_spacing is not None


def test_a_place_too_short_for_its_rows_still_gives_a_file() -> None:
    rows = (SALES[0], (), *SALES[1:] * 9)
    slide = _slide(
        Block("table", (0, 0, 1150, 8000), rows),
        Block("table", (0, 8020, 1150, 8000), rows),
        Block("table", (0, 16040, 1150, 40), (("Word",), ("x" * 50_000,))),
    )
    tables = [shape for shape in slide.shapes if shape.has_table]
    for shape in tables:
        assert sum(row.height for row in shape.table.rows) <= shape.height + len(rows)


def test_a_long_title_stays_on_its_side_of_the_line() -> None:
    def size(title: str) -> float:
        page = RenderedPage(
            "Sales", LOOK, (Section(title, (Block("table", (0, 0, 9, 9), ORDERS),)),)
        )
        deck = export.powerpoint(page, {}, exported_on=date(2026, 12, 19))
        shape = next(iter(Presentation(BytesIO(deck)).slides[1].shapes))
        return shape.text_frame.paragraphs[0].runs[0].font.size.pt

    assert size("Where sales grow and fall") == 28
    # Two lines of it fit the title's 0.65 inches.
    two = size("Where sales grow and fall, by product and market " * 2)
    assert 2 * two * LINE_HEIGHT / 72 <= 0.65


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
