"""Every column of a wide block, read back from the files the export job makes.

On a screen a statement by month and a pivot scroll sideways; a file does not. A
PDF once left out every month, and a slide showed the first seven beside the
Total of twelve. The probe page, written by
apps/web/scripts/report-preview-server.ts, has a statement of a year, a pivot of
23 brands and a table of 13 columns. How the web app splits a block into parts is
tested in apps/web/src/pages/blocks/column-parts-browser.test.ts.
"""

import re
from collections.abc import Callable
from datetime import UTC, datetime
from io import BytesIO
from itertools import pairwise
from pathlib import Path

import pytest
from jobs.pdf_text import pdf_text, squash
from jobs.test_printed_statement import ROOT, export_file

CATALOG = ROOT / "templates/ecommerce/sample_data/sample_ecommerce/catalog.py"
MONTHS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sept",
    "Oct",
    "Nov",
    "Dec",
]
TITLES = ("Statement by month", "Pivot by brand", "Table with many metrics")
PART = re.compile(r"^(?P<first>.+?)(?: to (?P<last>.+))?, part (\d+) of (\d+)$")


def brands() -> list[str]:
    source = CATALOG.read_text()
    names = source.split("BRANDS: tuple[str, ...] = (", 1)[1].split(")", 1)[0]
    return sorted(re.findall(r'"([^"]+)"', names))


def test_a_pdf_and_a_powerpoint_show_every_column_of_a_wide_block(
    preview_stack: dict[str, object],
    monkeypatch: pytest.MonkeyPatch,
    image_render_child: Callable[..., bytes],
    tmp_path: Path,
) -> None:
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    # Twelve whole months, whatever day the test runs.
    year = datetime.now(UTC).year - 1
    months = [f"{month} {year}" for month in MONTHS]
    expected = {TITLES[0]: months, TITLES[1]: brands()}
    files = {
        form: export_file(
            preview_stack,
            monkeypatch,
            image_render_child,
            "wide_probe",
            {"period": "last_year"},
            form,
        )
        for form in ("pdf", "pptx")
    }
    for form, data in files.items():
        (tmp_path / f"wide.{form}").write_bytes(data)

    # What lies off the paper is not in the text of a PDF.
    text = squash("".join("".join(runs) for runs in pdf_text(files["pdf"])))
    for title, after in pairwise(TITLES):
        columns = [squash(column) for column in expected[title]]
        block = text.split(squash(title), 1)[1].split(squash(after), 1)[0]
        # Each part begins with its name and has its columns up to its Total.
        parts = re.split(r"part\d+of\d+", block)[1:]
        assert len(parts) > 1, block
        shown = []
        for part in parts:
            heading, total, _ = part.partition("Total")
            assert total, part
            shown += re.findall("|".join(map(re.escape, columns)), heading)
        assert shown == columns

    slides = [
        (slide.shapes[0].text, slide)
        for slide in Presentation(BytesIO(files["pptx"])).slides
    ]
    for title, columns in expected.items():
        named = [
            (PART.match(name.removeprefix(f"{title}: ")), slide)
            for name, slide in slides
            if name.startswith(title)
        ]
        assert len(named) > 1, [name for name, _ in slides]
        shown = []
        for part, slide in named:
            assert part is not None
            first, last = part["first"], part["last"] or part["first"]
            shown += columns[columns.index(first) : columns.index(last) + 1]
            pictures = [
                shape
                for shape in slide.shapes
                if shape.shape_type == MSO_SHAPE_TYPE.PICTURE
            ]
            assert len(pictures) == 1
        assert shown == columns
    # A table is a real one on its slide, with a column for every metric.
    (table,) = [
        shape.table
        for name, slide in slides
        if name == TITLES[2]
        for shape in slide.shapes
        if shape.has_table
    ]
    assert len(table.columns) == 13
