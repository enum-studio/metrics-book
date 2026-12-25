from datetime import date
from io import BytesIO

import pytest
from PIL import Image
from playwright.sync_api import sync_playwright
from pptx import Presentation

from metrics_book_runner.page_powerpoint import powerpoint
from metrics_book_runner.page_powerpoint_capture import Look, Tile, capture_page


def test_capture_reads_visible_blocks_native_cells_and_2x_images() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            context = browser.new_context(device_scale_factor=2)
            context.route("**/*", lambda route: route.abort())
            page = context.new_page()
            page.set_content("""<html style="--font-text: 'Acme Sans', sans-serif;
                --font-display: 'Acme Display', serif; --mb-ink:#112233;
                --mb-surface:#f1f2f3; --mb-accent:#cc4422">
                <style>body {line-height:20px} h1,h2,h3,p {margin:0}</style>
                <body><main><div><div><header><div><h1>Rendered page</h1></div>
                <span hidden data-export-filters>
                  Month to date: 2026-11-01 to 2026-11-25
                </span></header>
                <div class="block-stack">
                <section hidden><div><div data-block="trend">Hidden</div>
                </div></section>
                <section><h2>Metrics</h2><div>
                  <div data-block="trend" hidden>Hidden block</div>
                  <div data-block="table"><h3 data-block-title>By country</h3>
                    <p data-table-dates>All dates</p>
                    <table><thead><tr>
                    <th>Country</th><th><span class="data-heading">Total</span>
                    <span class="data-heading-text" hidden>Total</span></th>
                    <th>Actions</th></tr></thead>
                    <tbody><tr><td>Denmark</td><td>12.30</td>
                    <td class="data-actions">Edit</td></tr></tbody></table>
                    <button>Next</button><a download
                    href="/api/v1/query-results/stored.csv">CSV</a>
                    <p data-live-note>Live columns from Ads are not in this file.</p>
                  </div>
                  <div data-block="kpi_tiles"><h3 data-block-title>Scale</h3>
                  <div data-kpi-tile><p>Orders</p>
                    <p data-kpi-value>42</p><p data-kpi-change>↑ 2</p></div>
                  <p data-tiles-left-out>Doesn't apply here: Visits</p>
                  <div data-reach-note><p>Orders is not filtered by Country.</p>
                    <p>Visits is not limited to the period.</p></div>
                  <p data-live-note>Live columns from Ads are not in this file.</p>
                  </div>
                  <div data-block="trend"
                    style="width:200px;height:100px;background:#cc4422">Trend</div>
                </div></section></div></div></div></main></body></html>""")
            result = capture_page(page)
            assert result.title == "Rendered page"
            assert result.filter_summary == "Month to date: 2026-11-01 to 2026-11-25"
            assert result.look == Look(
                "Acme Sans", "Acme Display", "112233", "f1f2f3", "cc4422"
            )
            assert len(result.sections) == 1
            section = result.sections[0]
            assert section.title == "Metrics"
            assert len(section.blocks) == 3
            table, tiles, trend = section.blocks
            assert table.cells == (("Country", "Total"), ("Denmark", "12.30"))
            assert table.more_rows
            assert table.title == "By country · All dates"
            assert table.csv == "/api/v1/query-results/stored.csv"
            assert table.note == "Live columns from Ads are not in this file."
            assert tiles.tiles == (Tile("Orders", "42", "↑ 2"),)
            assert tiles.title == "Scale"
            assert tiles.note == (
                "Doesn't apply here: Visits\n"
                "Orders is not filtered by Country.\n"
                "Visits is not limited to the period.\n"
                "Live columns from Ads are not in this file."
            )
            assert table.png == tiles.png == b""
            with Image.open(BytesIO(trend.png)) as image:
                assert image.size == (400, 200)
                assert image.format == "PNG"
            assert not table.opened
            # An open row's parts are set in under it.
            page.locator('[data-block="table"] tbody').evaluate(
                "body => body.insertAdjacentHTML('beforeend',"
                " '<tr class=\"data-part\"><td>Aarhus</td><td>4.10</td><td></td></tr>')"
            )
            opened = capture_page(page).sections[0].blocks[0]
            assert opened.opened
            assert opened.cells[-1] == ("    Aarhus", "4.10")
            assert opened.closing == 0
            page.locator("tr.data-part").evaluate(
                'row => row.outerHTML = \'<tr class="data-note">'
                '<td colspan="3" data-parts-left>Parts are not shown.</td></tr>\''
            )
            closed = capture_page(page).sections[0].blocks[0]
            assert closed.closing == 1
            assert not closed.opened
            assert closed.cells[-1] == ("Parts are not shown.",)
            # The Total stands before that line, as the page marks it either way.
            for marked in ("data-table-total", 'class="table-total"'):
                page.locator("tr.data-note").evaluate(
                    "(note, marked) => { document.querySelectorAll('.added')"
                    ".forEach(row => row.remove()); note.insertAdjacentHTML("
                    "'beforebegin', `<tr ${marked}><td>Total</td><td>16.40</td>"
                    "<td></td></tr>`); note.previousSibling.classList.add('added') }",
                    marked,
                )
                both = capture_page(page).sections[0].blocks[0]
                assert both.closing == 2
                assert both.cells[-2][0] == "Total"
            page.locator("tr.added").evaluate("row => row.remove()")
            # Drawn by a script over its Total, the block is one picture.
            page.locator('[data-block="table"]').evaluate(
                "block => block.insertAdjacentHTML('afterbegin',"
                " '<iframe data-custom-settled=\"passed\"></iframe>')"
            )
            drawn = capture_page(page).sections[0].blocks[0]
            assert drawn.cells == ()
            assert drawn.png.startswith(b"\x89PNG")
            # Capturing an empty/failure tile retains its visible state as an image.
            page.locator('[data-block="kpi_tiles"]').evaluate(
                "block => block.innerHTML = '<div data-kpi-tile>No value</div>'"
            )
            tiles = capture_page(page).sections[0].blocks[1]
            assert tiles.tiles == ()
            assert tiles.png.startswith(b"\x89PNG")
            assert result.parameter == ""
            page.locator("header > div").evaluate(
                """top => top.insertAdjacentHTML('beforeend', `
                  <p class="page-crumb">Product details</p>
                  <span data-page-status>In season</span>
                  <dl data-page-facts><div><dt>Brand</dt><dd>Fjord</dd></div>
                  <div><dt>Net sales</dt><dd>48,200</dd></div></dl>`)"""
            )
            assert capture_page(page).parameter == (
                "Product details\nIn season; Brand: Fjord; Net sales: 48,200"
            )
            page.locator("header").evaluate(
                """top => top.insertAdjacentHTML('afterend', `
                  <div data-reach-note><p>Net sales is not filtered by Brand.</p>
                  </div>`)"""
            )
            assert capture_page(page).parameter.splitlines()[-1] == (
                "Net sales is not filtered by Brand."
            )
            one_x = browser.new_page(device_scale_factor=1)
            one_x.set_content("<main></main>")
            with pytest.raises(ValueError, match=r"^powerpoint_requires_2x$"):
                capture_page(one_x)
            # A page built another way fails, whichever part moved; an empty
            # page is still a page.
            block = "<div data-block='trend'>Trend</div>"
            for body in (
                f"<p>No title</p>{block}",
                f"<header><h1>A</h1></header>{block}",
            ):
                page.set_content(f"<main>{body}</main>")
                with pytest.raises(ValueError, match=r"^preview_page_not_read$"):
                    capture_page(page)
            page.set_content("<main><header><h1>Empty</h1></header></main>")
            assert capture_page(page).sections == ()
        finally:
            browser.close()


def test_a_value_s_own_name_reaches_the_deck_as_written() -> None:
    """`value_names` takes any text: an ampersand must not read `&amp;`."""
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page(device_scale_factor=2)
            page.set_content("""<main><div><div><header><div><h1>Sales</h1></div>
                <span hidden data-export-filters>Category: Gifts &amp; Cards</span>
                </header><div class="block-stack"><section><h2>Sales</h2><div>
                <div data-block="table"><table><thead><tr><th>Category</th>
                <th>Orders</th></tr></thead><tbody><tr><td>Gifts &amp; Cards</td>
                <td>12</td></tr></tbody></table></div></div></section></div></div>
                </div></main>""")
            deck = powerpoint(capture_page(page), {}, exported_on=date(2026, 12, 16))
        finally:
            browser.close()
    title, sales = Presentation(BytesIO(deck)).slides
    assert "Category: Gifts & Cards" in title.shapes[2].text
    table = next(shape.table for shape in sales.shapes if shape.has_table)
    assert table.cell(1, 0).text == "Gifts & Cards"


def test_each_part_of_a_wide_table_is_a_slide_that_names_its_columns() -> None:
    part = """<div data-column-part="{name}" style="height:{height}px">
      <p data-column-part-name style="height:20px;margin:0">{name}</p>
      <table><tr><th>{name}</th></tr></table></div>"""
    parts = part.format(name="Jan to Jun, part 1 of 2", height=120) + part.format(
        name="Jul to Dec, part 2 of 2", height=220
    )
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_context(device_scale_factor=2).new_page()
            page.set_content(f"""<html style="--mb-ink:#112233;
                --mb-surface:#f1f2f3; --mb-accent:#cc4422">
                <style>body,h1,h2 {{margin:0}} h1,h2 {{height:20px}}</style>
                <body><main>
                <header><h1>Profit</h1></header><div class="block-stack">
                <section><h2>By month</h2><div>
                <div data-block="trend" style="height:50px">Before</div>
                <div data-block="profit_and_loss"
                  style="width:300px"><p style="height:30px;margin:0">Note</p>
                  {parts}</div>
                <div data-block="trend" style="height:60px">After</div>
                </div></section></div></main></body></html>""")
            result = capture_page(page)
            assert page.locator("[data-column-part]:visible").count() == 2
            assert page.locator("[data-column-part-name]:visible").count() == 2
        finally:
            browser.close()
    assert [section.title for section in result.sections] == [
        "By month",
        "By month: Jan to Jun, part 1 of 2",
        "By month: Jul to Dec, part 2 of 2",
        "By month",
    ]
    assert [len(section.blocks) for section in result.sections] == [1, 1, 1, 1]
    # What stands above the parts, such as a note, is on every one of the slides.
    for section, height in zip(result.sections[1:3], (150, 250), strict=True):
        (block,) = section.blocks
        assert block.kind == "profit_and_loss"
        assert block.box[2:] == (300, height)
        with Image.open(BytesIO(block.png)) as image:
            assert image.size == (600, 2 * height)
    deck = Presentation(BytesIO(powerpoint(result, {}, exported_on=date(2026, 11, 25))))
    assert [slide.shapes[0].text for slide in deck.slides] == [
        "Profit",
        *(section.title for section in result.sections),
    ]
