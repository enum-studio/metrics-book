from datetime import date
from io import BytesIO
from zipfile import ZipFile

import pytest
from PIL import Image
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

from metrics_book_runner import page_powerpoint as export
from metrics_book_runner.page_powerpoint_capture import (
    Block,
    Look,
    RenderedPage,
    Section,
    Tile,
)


def test_deck_has_title_native_table_kpis_images_and_project_look() -> None:
    image = BytesIO()
    Image.new("RGB", (400, 200), "red").save(image, format="PNG")
    page = RenderedPage(
        "Sales overview",
        Look("Acme Sans", "Acme Display", "112233", "F1F2F3", "CC4422"),
        (
            Section(
                "Sales",
                (
                    Block(
                        "table",
                        (0, 0, 500, 250),
                        cells=(("Country", "Net sales"), ("Denmark", "€123.45")),
                        more_rows=True,
                        csv="/api/v1/query-results/result.csv",
                        title="All dates",
                    ),
                    Block(
                        "kpi_tiles",
                        (520, 0, 500, 250),
                        tiles=(Tile("Orders", "123", "↑ 12 better"),),
                        title="Scale",
                        note="Orders is not filtered by Country.",
                    ),
                ),
            ),
            Section(
                "Trend",
                (Block("trend", (0, 0, 400, 200), png=image.getvalue()),),
            ),
        ),
        "Customer: Acme",
    )
    data = export.powerpoint(
        page,
        {"date_range": {"from": "2026-01-01", "to": "2026-11-25"}, "country": ["DK"]},
        exported_on=date(2026, 11, 25),
    )
    deck = Presentation(BytesIO(data))
    assert len(deck.slides) == 3
    title = deck.slides[0]
    assert title.background.fill.fore_color.rgb == tuple(bytes.fromhex("F1F2F3"))
    assert title.shapes[0].text == "Sales overview"
    paragraph = title.shapes[0].text_frame.paragraphs[0]
    assert paragraph.font.name == "Acme Display"
    assert paragraph.font.color.rgb == tuple(bytes.fromhex("112233"))
    assert title.shapes[1].fill.fore_color.rgb == tuple(bytes.fromhex("CC4422"))
    assert "Date range: From: 2026-01-01; To: 2026-11-25" in title.shapes[2].text
    assert "Customer: Acme" in title.shapes[2].text
    assert "2026-11-25" in title.shapes[2].text
    assert "not embedded" in title.notes_slide.notes_text_frame.text
    table = next(shape.table for shape in deck.slides[1].shapes if shape.has_table)
    assert [[cell.text for cell in row.cells] for row in table.rows] == [
        ["Country", "Net sales"],
        ["Denmark", "€123.45"],
    ]
    assert table.cell(1, 1).text_frame.paragraphs[0].font.name == "Acme Sans"
    words = {s.text for s in deck.slides[1].shapes if s.has_text_frame}
    assert {"Scale", "All dates", "Orders is not filtered by Country."} <= words
    assert any(
        shape.text == "Orders\n123\n↑ 12 better"
        for shape in deck.slides[1].shapes
        if shape.has_text_frame
    )
    assert (
        "/api/v1/query-results/result.csv"
        in deck.slides[1].notes_slide.notes_text_frame.text
    )
    assert any(
        shape.shape_type == MSO_SHAPE_TYPE.PICTURE for shape in deck.slides[2].shapes
    )
    with ZipFile(BytesIO(data)) as archive:
        assert archive.read("ppt/media/image1.png") == image.getvalue()
        assert not any("fonts/" in name for name in archive.namelist())


def test_size_cap_refuses_instead_of_returning_partial_deck(monkeypatch) -> None:
    monkeypatch.setattr(export, "MAX_POWERPOINT_BYTES", 1024)
    page = RenderedPage(
        "Sales", Look("Arial", "Arial", "112233", "FFFFFF", "0000FF"), ()
    )
    with pytest.raises(ValueError, match=r"^too_large$"):
        export.powerpoint(page, {}, exported_on=date(2026, 11, 25))


def test_native_table_bound_includes_header() -> None:
    look = Look("Arial", "Arial", "112233", "FFFFFF", "0000FF")
    block = Block("table", (0, 0, 400, 500), cells=(("Total",),) * 202)
    page = RenderedPage("Sales", look, (Section("Sales", (block,)),))
    with pytest.raises(ValueError, match=r"^too_large$"):
        export.powerpoint(page, {}, exported_on=date(2026, 11, 25))


def test_a_table_with_open_rows_is_cut_and_says_so() -> None:
    look = Look("Arial", "Arial", "112233", "FFFFFF", "0000FF")
    rows = (("Category", "Sales"), *((f"    Part {n}", "1") for n in range(300)))
    block = Block("table", (0, 0, 400, 500), cells=rows, opened=True)
    page = RenderedPage("Sales", look, (Section("Sales", (block,)),))
    deck = Presentation(
        BytesIO(export.powerpoint(page, {}, exported_on=date(2026, 11, 25)))
    )
    table = next(shape.table for shape in deck.slides[1].shapes if shape.has_table)
    assert len(table.rows) == 201
    assert table.cell(1, 0).text == "    Part 0"
    assert table.cell(200, 0).text == "101 more lines do not fit on this slide."
    assert table.cell(200, 0).is_merge_origin


def test_a_full_table_keeps_its_total_and_the_line_about_its_closed_rows() -> None:
    look = Look("Arial", "Arial", "112233", "FFFFFF", "0000FF")
    rows = (("Category", "Sales"), *((f"Row {n}", "1") for n in range(200)))
    total = ("Total", "900")
    said = ("Parts by city are not shown.",)
    for cells, opened, closing in (
        ((*rows, said), False, 1),
        ((*rows, total), False, 1),
        ((*rows, *rows[1:], said), True, 1),
        ((*rows, *rows[1:], total, said), True, 2),
    ):
        lines = 201 + closing
        block = Block("table", (0, 0, 400, 500), cells, opened=opened, closing=closing)
        page = RenderedPage("Sales", look, (Section("Sales", (block,)),))
        deck = Presentation(
            BytesIO(export.powerpoint(page, {}, exported_on=date(2026, 11, 25)))
        )
        table = next(shape.table for shape in deck.slides[1].shapes if shape.has_table)
        assert len(table.rows) == lines
        kept = [table.cell(line, 0).text for line in range(201, lines)]
        assert kept == [row[0] for row in cells[-closing:]]
        assert (
            table.cell(200, 0).text == "201 more lines do not fit on this slide."
        ) == (opened)


def test_title_uses_resolved_default_filters_from_the_rendered_page() -> None:
    page = RenderedPage(
        "Sales",
        Look("Arial", "Arial", "112233", "FFFFFF", "0000FF"),
        (),
        filter_summary=(
            "Month to date: 2026-11-01 to 2026-11-25; Compare: Previous year"
        ),
    )
    deck = Presentation(
        BytesIO(export.powerpoint(page, {}, exported_on=date(2026, 11, 25)))
    )
    assert page.filter_summary in deck.slides[0].shapes[2].text
    assert "Page default filters" not in deck.slides[0].shapes[2].text
