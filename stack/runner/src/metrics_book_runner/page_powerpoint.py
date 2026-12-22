"""Assemble a PowerPoint from the authorized, settled page renderer's DOM."""

from collections.abc import Buffer, Callable
from datetime import UTC, date, datetime
from io import BytesIO

from playwright.sync_api import Page
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.dml.fill import FillFormat
from pptx.presentation import Presentation as PresentationDocument
from pptx.slide import Slide
from pptx.text.text import TextFrame
from pptx.util import Inches, Pt

from metrics_book_runner.page_powerpoint_capture import (
    MAX_POWERPOINT_BYTES,
    Block,
    Look,
    RenderedPage,
    capture_page,
)
from metrics_book_runner.page_powerpoint_table import LINE_HEIGHT, fit_table, fit_text

# The page format permits 200 rows per table page, plus its header.
MAX_TABLE_ROWS = 201
# The space left and right of a cell's text, in inches.
CELL_MARGIN = 0.04
# The smallest text a file can hold, in points.
SMALLEST_TEXT = 1.0

# python-pptx 1.0.2 leaves these public library methods unannotated.
_color: Callable[[str], RGBColor] = RGBColor.from_string


def _fill(fill: FillFormat, color: str) -> None:
    solid: Callable[[], None] = fill.solid
    solid()
    fill.fore_color.rgb = _color(color)


def capture_powerpoint(
    page: Page,
    filters: dict[str, object] | None = None,
    *,
    exported_on: date | None = None,
) -> bytes:
    """Capture after settlement inside the existing renderer, with scale factor 2."""
    return powerpoint(
        capture_page(page),
        filters or {},
        exported_on=exported_on or datetime.now(UTC).date(),
    )


def _style(frame: TextFrame, look: Look, size: float, *, title: bool = False) -> None:
    frame.word_wrap = True
    for paragraph in frame.paragraphs:
        # PowerPoint reads the text's own properties, not its paragraph's defaults.
        for font in (paragraph.font, *(run.font for run in paragraph.runs)):
            font.name = look.display_font if title else look.text_font
            font.size = Pt(max(SMALLEST_TEXT, size))
            font.color.rgb = _color(look.ink)
        paragraph.space_after = Pt(0)


def _text(
    slide: Slide,
    text: str,
    box: tuple[float, float, float, float],
    look: Look,
    size: float,
    *,
    title: bool = False,
) -> None:
    shape = slide.shapes.add_textbox(*(Inches(value) for value in box))
    shape.text = text
    # A low box has no height to spare; a text box keeps 0.1 inch at each side.
    shape.text_frame.margin_top = shape.text_frame.margin_bottom = Inches(0)
    _, _, width, height = box
    size = fit_text(text, max(0.1, width - 0.2), height, size)
    _style(shape.text_frame, look, size, title=title)


def _slide(deck: PresentationDocument, look: Look, title: str) -> Slide:
    slide: Slide = deck.slides.add_slide(deck.slide_layouts[6])
    _fill(slide.background.fill, look.surface)
    _text(slide, title, (0.55, 0.3, 12.2, 0.65), look, 28, title=True)
    rule = slide.shapes.add_textbox(Inches(0.6), Inches(1), Inches(12.1), Inches(0.04))
    _fill(rule.fill, look.accent)
    return slide


def _notes(slide: Slide, text: str) -> None:
    frame = slide.notes_slide.notes_text_frame
    if frame is None:
        raise ValueError("powerpoint_notes_missing")
    frame.text = text


def _words(value: object) -> str:
    if isinstance(value, dict):
        return "; ".join(
            f"{str(key).replace('_', ' ').capitalize()}: {_words(item)}"
            for key, item in value.items()
        )
    if isinstance(value, list):
        return ", ".join(_words(item) for item in value)
    if value is None:
        return "None"
    return str(value).replace("_", " ")


class _BoundedOutput(BytesIO):
    def write(self, data: Buffer) -> int:
        if self.tell() + memoryview(data).nbytes > MAX_POWERPOINT_BYTES:
            raise ValueError("too_large")
        return super().write(data)


def powerpoint(
    page: RenderedPage, filters: dict[str, object], *, exported_on: date
) -> bytes:
    """Write native tables/KPIs and captured PNGs, or refuse above 50 MiB."""
    deck = Presentation()
    deck.slide_width = Inches(13.333333)
    deck.slide_height = Inches(7.5)
    deck.core_properties.title = page.title
    deck.core_properties.author = "Metrics Book"
    title = _slide(deck, page.look, page.title)
    summary = "\n".join(
        part
        for part in (
            page.parameter,
            page.filter_summary or _words(filters) or "Page default filters",
            exported_on.isoformat(),
        )
        if part
    )
    _text(title, summary, (0.6, 1.8, 12.1, 4.5), page.look, 22)
    font_note = (
        f"Fonts: {page.look.text_font} (text), {page.look.display_font} (display). "
        "Fonts are named but not embedded. "
        "Install the project fonts to preserve the look."
    )
    _notes(title, font_note)
    for section in page.sections:
        slide = _slide(deck, page.look, section.title)
        notes = [font_note]
        if section.blocks:
            left = min(block.box[0] for block in section.blocks)
            top = min(block.box[1] for block in section.blocks)
            width = max(block.box[0] + block.box[2] for block in section.blocks) - left
            height = max(block.box[1] + block.box[3] for block in section.blocks) - top
            scale = min(12.1 / max(1, width), 5.8 / max(1, height))
            # Text can use the width a tall section leaves free beside a table.
            # A picture keeps its shape.
            across = (
                12.1 / max(1, width)
                if any(_native_table(block) for block in section.blocks)
                else scale
            )
            for block in section.blocks:
                x, y, w, h = block.box
                box = (
                    0.6 + (x - left) * across,
                    1.25 + (y - top) * scale,
                    max(0.01, w * (scale if block.png else across)),
                    max(0.01, h * scale),
                )
                _block(slide, block, box, page.look)
                if block.more_rows:
                    notes.append(
                        "Table shows its first page. "
                        + (
                            f"Download CSV: {block.csv}"
                            if block.csv
                            else "CSV is disabled for this table."
                        )
                    )
        _notes(slide, "\n".join(notes))
    output = _BoundedOutput()
    deck.save(output)
    return output.getvalue()


def _native_table(block: Block) -> bool:
    return block.kind == "table" and bool(block.cells)


def _block(
    slide: Slide, block: Block, box: tuple[float, float, float, float], look: Look
) -> None:
    x, y, width, height = box
    if block.title and (block.cells or block.tiles):
        # A row's own heading, or the dates a table covers, keeps a strip above it.
        strip = min(0.3, height / 4)
        _text(slide, block.title, (x, y, width, strip), look, 11)
        y, height = y + strip, height - strip
    if block.note and (block.cells or block.tiles):
        # A picture of a block holds its note already.
        strip = min(0.25 * len(block.note.splitlines()), height / 4)
        height -= strip
        _text(slide, block.note, (x, y + height, width, strip), look, 11)
    if _native_table(block):
        # A cut table keeps its Total and the line on the parts it leaves out.
        own = len(block.cells) - block.closing
        cells, closing = block.cells[:own], block.cells[own:]
        if len(cells) > MAX_TABLE_ROWS:
            # A table's own rows never pass the bound; what open rows add can.
            if not block.opened:
                raise ValueError("too_large")
            left = len(cells) - MAX_TABLE_ROWS + 1
            cells = (
                *cells[: MAX_TABLE_ROWS - 1],
                (f"{left} more lines do not fit on this slide.",),
            )
        cells = (*cells, *closing)
        columns = max(len(row) for row in cells)
        table = slide.shapes.add_table(
            len(cells),
            columns,
            *(Inches(value) for value in (x, y, width, height)),
        ).table
        fit = fit_table(cells, width, height, margin=2 * CELL_MARGIN)
        for index, inches in enumerate(fit.widths):
            table.columns[index].width = Inches(inches)
        for index, inches in enumerate(fit.heights):
            table.rows[index].height = Inches(inches)
        for row_index, row in enumerate(cells):
            if len(row) == 1 and columns > 1:
                # A line about the rows above it runs across the table.
                table.cell(row_index, 0).merge(table.cell(row_index, columns - 1))
            for column_index in range(columns):
                cell = table.cell(row_index, column_index)
                # A cell left as it is made would hold its row at 18 points.
                cell.text = row[column_index] if column_index < len(row) else ""
                _fill(cell.fill, look.surface)
                cell.margin_top = cell.margin_bottom = Inches(0)
                cell.margin_left = cell.margin_right = Inches(CELL_MARGIN)
                _style(cell.text_frame, look, fit.size)
                for paragraph in cell.text_frame.paragraphs:
                    # An exact height, so no font's own spacing adds to a row.
                    paragraph.line_spacing = Pt(fit.size * LINE_HEIGHT)
                    if row_index == 0:
                        for font in (
                            paragraph.font,
                            *(run.font for run in paragraph.runs),
                        ):
                            font.bold = True
        # Theme table styles must not override explicit project colours.
        table.first_row = False
        table.horz_banding = False
    elif block.kind == "kpi_tiles" and block.tiles:
        count = len(block.tiles)
        for index, tile in enumerate(block.tiles):
            _text(
                slide,
                "\n".join((tile.label, tile.value, tile.change)),
                (x + width * index / count, y, width / count, height),
                look,
                min(22, max(8, width * 72 / count / 10)),
            )
    elif block.png:
        slide.shapes.add_picture(BytesIO(block.png), *(Inches(value) for value in box))
    else:
        raise ValueError("powerpoint_block_missing")
