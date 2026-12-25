"""The kit render's measuring script, run in a real browser on planted cases.

Each render check of K6 layer 2 gets one failing case and one that passes, so
a finding is proved to come from what it names and a clean page stays clean.
"""

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from playwright.sync_api import Browser, sync_playwright

from metrics_book.kit.render import shot_findings
from metrics_book.palettes.colour import contrast
from metrics_book_runner.jobs.kit_preview import (
    SCRIPT,
    measure_frames,
    settle,
    zoom_frames,
)

STEP_CHART = (
    Path(__file__).resolve().parents[4] / "templates/ecommerce/blocks/step_chart.js"
)
ROLES = {
    "page": "#f8f9fa",
    "surface": "#ffffff",
    "ink": "#171b1e",
    "ink-secondary": "#444d54",
    "ink-muted": "#59636b",
    "accent-soft": "#e5efe9",
    "border": "#dde2e6",
    "chart-grid": "#e8ebee",
    "chart-axis": "#8a949c",
    "chart-text": "#59636b",
    **{f"cat-{n}": f"#{n:02x}{(n * 29) % 256:02x}a0" for n in range(1, 10)},
}
STYLE = """
<style>
  :root { --mb-type-ui: 13px; --mb-leading-ui: 18px; --mb-leading-display: 1.1; }
  body { margin: 0; background: #ffffff; color: #171b1e; font: 14px/1.4 sans-serif; }
  .ui { font-size: var(--mb-type-ui); line-height: var(--mb-leading-ui); }
</style>
"""
CLEAN = """
<main>
  <h1>Net sales</h1>
  <p>Up 4% on last month, from the shop's own orders.</p>
  <p>Totals <span style="overflow:hidden">include tax</span>.</p>
  <button style="min-width:44px;min-height:44px">Export</button>
  <figure>
    <svg role="img" aria-label="Net sales by month" width="300" height="160">
      <polyline points="0,10 300,150" fill="none" stroke="#01" />
    </svg>
    <figcaption>Net sales rose every month this year.</figcaption>
  </figure>
  <button disabled style="color:#dddddd;min-height:44px;min-width:44px">Off</button>
</main>
"""


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as playwright:
        launched = playwright.chromium.launch()
        try:
            yield launched
        finally:
            launched.close()


def measured(
    browser: Browser,
    body: str,
    width: int = 1280,
    height: int = 800,
    roles: dict[str, str] = ROLES,
) -> list[dict[str, Any]]:
    script = SCRIPT.read_text()
    context = browser.new_context(viewport={"width": width, "height": height})
    try:
        page = context.new_page()
        page.set_content(STYLE + body)
        frames = measure_frames(page, script)
        zoomed: list[dict[str, Any]] = []
        if (width, height) == (1280, 800):
            zoom_frames(page, script)
            settle(page)
            zoomed = measure_frames(page, script)
    finally:
        context.close()
    found = shot_findings(frames, roles, width, height, "light", zoomed=zoomed)
    return [each.to_json() for each in found]


def codes_of(found: list[dict[str, Any]]) -> list[str]:
    return sorted(str(each["code"]) for each in found)


def test_a_clean_page_has_no_finding_at_any_size(browser: Browser) -> None:
    for width, height in ((1920, 1080), (1280, 800), (768, 1024), (375, 812)):
        assert measured(browser, CLEAN, width, height) == [], (width, height)


def test_low_contrast_text_is_named_by_role_with_a_passing_role(
    browser: Browser,
) -> None:
    found = measured(
        browser,
        '<div style="background:#e5efe9;padding:8px">'
        '<span style="color:#8a949c">Muted on soft</span></div>',
    )
    assert codes_of(found) == ["kit.render.contrast"]
    assert found[0]["value"] == round(contrast("#8a949c", "#e5efe9"), 2)
    assert "chart-axis on accent-soft" in found[0]["rule"]
    assert "#" not in found[0]["rule"]
    assert found[0]["suggestion"].startswith("ink-muted for chart-axis")


def test_large_text_needs_three_to_one_only(browser: Browser) -> None:
    large = '<h2 style="font-size:24px;color:#8a949c">Large</h2>'
    assert measured(browser, large) == []
    small = '<p style="font-size:16px;color:#8a949c">Small</p>'
    assert codes_of(measured(browser, small)) == ["kit.render.contrast"]


def test_text_under_eleven_and_paragraphs_under_twelve(browser: Browser) -> None:
    found = measured(
        browser,
        '<span style="font-size:9px">Tiny label</span>'
        '<p style="font-size:11.5px">A small paragraph.</p>'
        '<span style="font-size:11px">Label</span>',
    )
    assert codes_of(found) == ["kit.render.min_size", "kit.render.min_size"]
    assert sorted(each["value"] for each in found) == [9, 11.5]
    assert {each["suggestion"] for each in found} == {"font-size: var(--mb-type-meta)"}


def test_a_wide_table_overflows_the_page_and_names_its_block(
    browser: Browser,
) -> None:
    found = measured(
        browser,
        '<section class="wide"><table style="width:1800px"><tr><td>Cell</td></tr>'
        "</table></section>",
        375,
        812,
    )
    overflow = [each for each in found if each["code"] == "kit.render.overflow"]
    assert len(overflow) == 1
    assert overflow[0]["value"] == 1800 - 375
    assert "table" in overflow[0]["field"]


def test_text_cut_without_an_ellipsis_is_clipped(browser: Browser) -> None:
    cut = (
        '<div style="width:80px;overflow:hidden;white-space:nowrap">'
        "A label far too long for its box</div>"
    )
    ellipsis = cut.replace(
        "white-space:nowrap", "white-space:nowrap;text-overflow:ellipsis"
    )
    assert "kit.render.clipped" in codes_of(measured(browser, cut))
    assert measured(browser, ellipsis) == []


def test_an_unlabeled_chart_is_found_and_an_icon_is_not(browser: Browser) -> None:
    found = measured(
        browser,
        '<svg width="300" height="160"><rect width="300" height="160" fill="#01"/>'
        "</svg>"
        '<button><svg width="300" height="160"></svg></button>'
        '<svg aria-hidden="true" width="300" height="160"></svg>'
        '<svg width="24" height="24"></svg>',
    )
    assert codes_of(found) == ["kit.render.chart_label"]
    assert found[0]["rule"] == (
        "The chart has no accessible name and no visible summary or table."
    )
    assert 'data-mb-chart, or role="img", with an aria-label' in found[0]["suggestion"]


def test_a_kit_chart_counts_at_any_size(browser: Browser) -> None:
    found = measured(
        browser, '<div data-mb-chart style="width:60px;height:40px"></div>'
    )
    assert codes_of(found) == ["kit.render.chart_label"]


def test_a_thirty_pixel_button_fails_at_375_only(browser: Browser) -> None:
    button = '<button style="width:30px;height:30px;padding:0">+</button>'
    found = measured(browser, button, 375, 812)
    assert codes_of(found) == ["kit.render.tap"]
    assert found[0]["value"] == 30
    assert measured(browser, button, 1280, 800) == []


def test_nine_series_are_more_than_eight(browser: Browser) -> None:
    lines = "".join(
        f'<polyline points="0,{n * 10} 300,{n * 12}" fill="none" '
        f'stroke="{ROLES[f"cat-{n}"]}"/>'
        for n in range(1, 10)
    )
    chart = (
        f'<figure><svg role="img" aria-label="Sales by market" width="300" '
        f'height="160">{lines}</svg><figcaption>Nine markets.</figcaption></figure>'
    )
    found = measured(browser, chart)
    assert codes_of(found) == ["kit.render.series"]
    assert found[0]["value"] == 9
    eight = chart.replace(lines, lines.rsplit("<polyline", 1)[0])
    assert measured(browser, eight) == []


def test_doubled_type_tokens_find_a_fixed_height(browser: Browser) -> None:
    fixed = (
        '<div class="ui" style="width:300px;height:18px;overflow:hidden">'
        "Orders this week</div>"
    )
    found = measured(browser, fixed)
    assert codes_of(found) == ["kit.render.zoom"]
    assert "height" in found[0]["suggestion"]
    grows = fixed.replace("height:18px;", "")
    assert measured(browser, grows) == []


def test_grid_lines_and_ticks_are_not_series(browser: Browser) -> None:
    rules = "".join(
        f'<path d="M0 {y} H300" fill="none" stroke="#0a7f3f"/>'
        f'<path d="M{y} 150 V160" fill="none" stroke="#0a7f3f"/>'
        for y in range(10, 160, 10)
    )
    two = (
        '<polyline points="0,10 300,150" fill="none" stroke="#01020a"/>'
        '<polyline points="0,150 300,10" fill="none" stroke="#01020a"/>'
    )
    chart = (
        f'<figure><svg role="img" aria-label="Net sales" width="300" '
        f'height="160">{rules}{two}</svg><figcaption>Two lines.</figcaption>'
        "</figure>"
    )
    assert measured(browser, chart) == []


def test_another_charts_caption_is_not_this_charts_summary(browser: Browser) -> None:
    found = measured(
        browser,
        '<section><svg role="img" aria-label="Orders" width="300" height="160">'
        '</svg><figure><svg role="img" aria-label="Sales" width="300" '
        'height="160"></svg><figcaption>Sales rose.</figcaption></figure></section>',
    )
    assert codes_of(found) == ["kit.render.chart_label"]
    assert found[0]["field"] == "body > section > svg"


def chart_findings_of(found: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [each for each in found if each["code"] == "kit.render.chart_label"]


ECHARTS_CANVAS = (
    '<div style="position:relative;width:600px;height:288px">'
    '<canvas width="600" height="288" style="width:600px;height:288px"></canvas>'
    "</div>"
)


def test_a_canvas_inside_a_named_role_img_holder_is_that_holders_chart(
    browser: Browser,
) -> None:
    named = (
        '<div class="mb-card"><div role="img" aria-label="Net sales by month">'
        f"{ECHARTS_CANVAS}</div>"
        "<p data-mb-summary>Net sales rose every month.</p></div>"
    )
    assert measured(browser, named) == []
    unnamed = named.replace(' aria-label="Net sales by month"', "")
    (found,) = chart_findings_of(measured(browser, unnamed))
    assert found["field"] == "body > div.mb-card > div"
    assert found["rule"] == "The chart has no accessible name."
    assert "data-mb-chart" in found["suggestion"]
    assert 'role="img"' in found["suggestion"]


def test_the_apps_line_view_is_named_by_its_holder(browser: Browser) -> None:
    """apps/web/src/charts/line.tsx: a role="img" div with the aria-label, and
    ECharts' SVG renderer drawing inside it. The drawing is never a chart of
    its own, and the holder is the core's."""
    line_view = (
        '<div data-block="trend"><div class="relative min-w-0">'
        '<div role="img" aria-label="Net sales over the period." data-line-chart '
        'class="h-72 min-w-0" style="height:288px">'
        '<div style="position:relative;width:600px;height:288px">'
        '<svg width="600" height="288"><path d="M0 200 L100 150 L200 180" '
        'fill="none" stroke="#0a7f3f"/></svg></div></div></div>{caption}</div>'
    )
    with_caption = line_view.format(
        caption="<p data-mb-summary>Net sales rose four months in a row.</p>"
    )
    assert measured(browser, with_caption) == []
    (found,) = measured(browser, line_view.format(caption=""))
    assert found["code"] == "kit.render.chart_label"
    assert "svg" not in found["field"]
    assert found["rule"] == "The chart has no visible summary or table."
    assert (found["owner"], found["severity"]) == ("core", "info")


def test_a_chart_described_by_visible_text_has_its_summary(browser: Browser) -> None:
    described = (
        '<section><svg role="img" aria-label="Sales" aria-describedby="sales-note" '
        'width="300" height="160"></svg></section>'
        '<p id="sales-note">Sales rose in every market.</p>'
    )
    assert measured(browser, described) == []
    hidden = described.replace('<p id="sales-note"', '<p id="sales-note" hidden')
    (found,) = measured(browser, hidden)
    assert found["rule"] == "The chart has no visible summary or table."


def test_the_kit_charts_own_series_count_is_read_first(browser: Browser) -> None:
    lines = "".join(
        f'<polyline points="0,{n * 10} 300,{n * 12}" fill="none" '
        f'stroke="{ROLES[f"cat-{n}"]}"/>'
        for n in range(1, 10)
    )
    chart = (
        '<figure><div data-mb-chart data-mb-series="{count}" role="img" '
        'aria-label="Sales by market"><svg data-mb-series="2" width="300" '
        f'height="160">{lines}</svg></div><figcaption>Markets.</figcaption></figure>'
    )
    (found,) = measured(browser, chart.replace("{count}", "12"))
    assert (found["code"], found["value"]) == ("kit.render.series", 12)
    assert "data-mb-series" in found["suggestion"]
    # Nine line colours, declared as one series: not counted.
    assert measured(browser, chart.replace("{count}", "1")) == []


def test_bars_coloured_one_by_one_and_a_heatmap_are_not_series(
    browser: Browser,
) -> None:
    bars = "".join(
        f'<rect x="{n * 20}" y="20" width="16" height="140" '
        f'fill="#{n * 19:02x}{(n * 47) % 256:02x}80"/>'
        for n in range(12)
    )
    cells = "".join(
        f'<rect x="{(n % 10) * 30}" y="{(n // 10) * 16}" width="30" height="16" '
        f'fill="#{(n * 7) % 256:02x}{(n * 13) % 256:02x}{(n * 29) % 256:02x}"/>'
        for n in range(100)
    )
    for body in (bars, cells):
        chart = (
            '<figure><svg role="img" aria-label="Orders" width="300" height="160">'
            f"{body}</svg><figcaption>Orders by store.</figcaption></figure>"
        )
        assert measured(browser, chart) == []


def test_a_link_inside_a_sentence_is_not_a_tap_target(browser: Browser) -> None:
    inline = '<p>Read <a href="#notes">the notes</a> before you start.</p>'
    assert measured(browser, inline, 375, 812) == []
    alone = '<div><a href="#notes" style="font-size:12px">Notes</a></div>'
    assert codes_of(measured(browser, alone, 375, 812)) == ["kit.render.tap"]


def test_a_stretched_link_is_measured_by_the_card_it_covers(browser: Browser) -> None:
    card = (
        '<div style="position:relative;height:80px;border:1px solid">'
        '<a href="#m" style="font-size:14px" class="s">Net sales</a></div>'
    )
    stretched = "<style>.s::after{content:'';position:absolute;inset:0}</style>"
    assert measured(browser, stretched + card, 375, 812) == []
    assert codes_of(measured(browser, card, 375, 812)) == ["kit.render.tap"]


def test_a_link_whose_after_covers_nothing_is_measured_by_its_own_box(
    browser: Browser,
) -> None:
    card = (
        '<div style="position:relative;height:80px;border:1px solid">'
        '<a href="#m" style="font-size:14px" class="s">Net sales</a></div>'
    )
    icon = (
        "<style>.s::after{content:'';position:absolute;top:0;right:0;"
        "width:8px;height:8px}</style>"
    )
    inline = "<style>.s::after{content:' >'}</style>"
    assert codes_of(measured(browser, card, 375, 812)) == ["kit.render.tap"]
    assert codes_of(measured(browser, icon + card, 375, 812)) == ["kit.render.tap"]
    assert codes_of(measured(browser, inline + card, 375, 812)) == ["kit.render.tap"]


def test_an_after_that_takes_no_pointer_or_is_hidden_leaves_the_own_box(
    browser: Browser,
) -> None:
    card = (
        '<div style="position:relative;height:80px;border:1px solid">'
        '<a href="#m" style="font-size:14px" class="s">Net sales</a></div>'
    )
    cover = "content:'';position:absolute;inset:0;"
    for extra in ("pointer-events:none", "visibility:hidden"):
        css = f"<style>.s::after{{{cover}{extra}}}</style>"
        assert codes_of(measured(browser, css + card, 375, 812)) == ["kit.render.tap"]


def test_a_decorative_after_on_a_small_button_still_reports_it(
    browser: Browser,
) -> None:
    button = (
        '<div style="position:relative;height:80px">'
        '<button style="font-size:14px;padding:0" class="b">Go</button></div>'
    )
    css = "<style>.b::after{content:'';position:absolute;inset:0}</style>"
    assert codes_of(measured(browser, css + button, 375, 812)) == ["kit.render.tap"]


def test_a_select_is_measured_as_one_control_with_its_own_button(
    browser: Browser,
) -> None:
    select = (
        "<style>select,::picker(select){appearance:base-select}"
        "select>button{all:unset;display:block}</style>"
        '<select aria-label="Sort" style="min-height:44px;min-width:160px">'
        "<button><selectedcontent></selectedcontent></button>"
        "<option>Net sales</option></select>"
    )
    small = select.replace("min-height:44px", "height:20px")
    assert measured(browser, select, 375, 812) == []
    assert codes_of(measured(browser, small, 375, 812)) == ["kit.render.tap"]


def test_a_link_in_a_sentence_of_a_list_cell_or_quote_is_not_a_tap_target(
    browser: Browser,
) -> None:
    """WCAG 2.5.8's inline exception holds wherever the sentence is: a tight
    markdown list item, a table cell, a definition or a quote."""
    link = '<a href="#d">Net sales</a>'
    for holder in (
        f"<ul><li>{link} is not final yet.</li></ul>",
        f"<table><tr><td>See {link} for the total.</td></tr></table>",
        f"<dl><dt>Net</dt><dd>{link} after returns.</dd></dl>",
        f"<blockquote>Read {link} first.</blockquote>",
    ):
        assert measured(browser, holder, 375, 812) == [], holder


def test_a_list_item_cell_or_paragraph_that_is_only_links_is_measured(
    browser: Browser,
) -> None:
    link = '<a href="#d" style="font-size:12px">Net sales</a>'
    for holder in (
        f"<ul><li>{link}</li></ul>",
        f"<ul><li> {link} . </li></ul>",
        f"<table><tr><td>{link}</td></tr></table>",
        f"<p>{link} {link.replace('Net sales', 'Orders')}</p>",
        # A sentence in a nested list is not the outer item's own text.
        f"<ul><li>{link}<ul><li>Orders are not final yet.</li></ul></li></ul>",
        # Words a reader does not see are not a sentence.
        f'<ul><li>{link}<span style="position:absolute;width:1px;height:1px;'
        f'overflow:hidden;clip:rect(0 0 0 0)">current page</span></li></ul>',
        f'<ul><li>{link}<span style="position:absolute;width:1px;height:1px;'
        f'overflow:hidden;clip:rect(0 0 0 0)"><b>current</b> page</span></li></ul>',
        f'<ul><li>{link}<span style="position:absolute;left:-10000px">'
        "current page</span></li></ul>",
        f'<ul><li>{link}<svg width="40" height="20"><text y="15">Net</text>'
        "</svg></li></ul>",
        # A nav is never a sentence, whatever words sit beside its links.
        f"<nav><ul><li>Menu {link} {link}</li></ul></nav>",
        f'<div role="navigation"><ul><li>Menu {link} {link}</li></ul></div>',
    ):
        assert "kit.render.tap" in codes_of(measured(browser, holder, 375, 812)), holder


def test_a_button_or_a_link_acting_as_one_is_measured_inside_a_sentence(
    browser: Browser,
) -> None:
    """The inline exception is for links: a control in a sentence is still a
    target, and so is a link that says it is a button."""
    small = "font-size:12px;padding:0;border:0"
    for holder in (
        f'<p>Press <button style="{small}">go</button> to start.</p>',
        f'<table><tr><td>See <a href="#d" role="button" style="{small}">more</a>'
        " for the total.</td></tr></table>",
        f'<ul><li>Pick <span role="button" tabindex="0" style="{small}">one</span>'
        " of them.</li></ul>",
    ):
        assert "kit.render.tap" in codes_of(measured(browser, holder, 375, 812)), holder


def test_a_reports_text_is_measured_on_the_ground_behind_its_frame(
    browser: Browser,
) -> None:
    report = (
        '<div style="background:#171b1e;padding:8px">'
        '<iframe style="border:0;width:600px;height:200px" srcdoc="'
        "<body style='margin:0;color:#59636b;font:14px sans-serif'>"
        'Muted on the page behind</body>"></iframe></div>'
    )
    (found,) = measured(browser, report)
    assert found["code"] == "kit.render.contrast"
    assert found["rule"].startswith("ink-muted on ink is")
    assert found["owner"] == "project"


def test_the_owner_is_read_from_where_an_element_sits(browser: Browser) -> None:
    page = (
        '<nav><span style="font-size:9px">Shell</span></nav>'
        '<div data-block="prose"><p style="font-size:9px">Project text</p>'
        '<button style="width:30px;height:30px;padding:0">+</button></div>'
    )
    found = measured(browser, page, 375, 812)
    owners = {(each["code"], each["field"]): each["owner"] for each in found}
    assert owners == {
        ("kit.render.min_size", "body > nav > span"): "core",
        ("kit.render.min_size", "body > div > p"): "project",
        ("kit.render.tap", "body > div > button"): "core",
    }
    severity = {each["owner"]: each["severity"] for each in found}
    assert severity == {"core": "info", "project": "error"}


def test_a_translucent_ground_is_read_exactly_and_named_by_its_role(
    browser: Browser,
) -> None:
    """A canvas reads a see-through colour back premultiplied, a few steps off;
    the script reads the browser's own rgba() instead, so dark worse-soft over
    accent-soft is named worse-soft, as an agent can fix it."""
    dark = {
        "surface": "#191e22",
        "accent-soft": "#21332b",
        "ink": "#edf0f2",
        "border": "#2d353b",
        "worse": "#d98a80",
        "worse-soft": "#d98a801f",
    }
    (found,) = measured(
        browser,
        '<div style="background:#21332b;padding:8px">'
        '<span style="background:#d98a801f;color:#d98a80;font-size:12px">'
        "-4% on plan</span></div>",
        roles=dark,
    )
    assert found["code"] == "kit.render.contrast"
    assert found["rule"].startswith("worse on worse-soft is 4.15:1")


def test_a_link_a_core_block_draws_is_the_cores_and_a_prose_link_the_projects(
    browser: Browser,
) -> None:
    """A table block's CSV link and an alert block's metric link are the
    core's markup (apps/web/src/pages/blocks); a link in a prose block is the
    project's own markdown, which the project can fix."""
    small = 'style="display:inline-block;height:20px;padding:0"'
    page = (
        f'<div data-block="table"><a class="button" href="/x.csv" {small}>CSV</a>'
        "</div>"
        f'<div data-block="alerts"><ul><li><a href="/m" {small}>Net sales</a>'
        "</li></ul></div>"
        f'<div data-block="prose"><ul><li><a href="/g" {small}>Guide</a></li>'
        "</ul></div>"
    )
    found = measured(browser, page, 375, 812)
    owners = {
        each["field"]: each["owner"]
        for each in found
        if each["code"] == "kit.render.tap"
    }
    assert owners == {
        "body > div:nth-of-type(1) > a.button": "core",
        "body > div:nth-of-type(2) > ul > li > a": "core",
        "body > div:nth-of-type(3) > ul > li > a": "project",
    }


def test_the_templates_step_chart_names_its_lines_and_draws_no_sentence(
    browser: Browser,
) -> None:
    """Every new ecommerce project draws this block: with its key only inside
    the drawing, the first preview would refuse kit.render.chart_label. The key
    is the visible text; the sentence stays in the <desc>."""
    block = {
        "data": [
            {
                "label": "Net sales",
                "format": "[$€]#,##0",
                "current": [
                    {"date": "2026-11-01", "value": 1200},
                    {"date": "2026-11-02", "value": 1350},
                ],
                "previous": [
                    {"date": "2026-10-01", "value": 1100},
                    {"date": "2026-10-02", "value": 1000},
                ],
            }
        ],
        "filters": {
            "range": {"start": "2026-11-01"},
            "comparison": {"start": "2026-10-01"},
            "period": "month_to_date",
            "compare": "prior_period",
        },
        "inputs": {"grain": "day"},
    }
    page = (
        f"<body><script>window.Anfra = {{ block: {json.dumps(block)} }};</script>"
        f"<script>{STEP_CHART.read_text()}</script></body>"
    )
    found = measured(browser, page)
    assert "kit.render.chart_label" not in codes_of(found), found
    context = browser.new_context(viewport={"width": 1280, "height": 800})
    try:
        drawn = context.new_page()
        drawn.set_content(STYLE + page)
        names = drawn.locator("figcaption span").all_inner_texts()
        description = drawn.locator("desc").text_content() or ""
    finally:
        context.close()
    assert names == ["This period", "Previous period"]
    assert description.startswith(
        "Step chart for the selected period. "
        "A dashed line shows the comparison period. The latest value was "
    )


def band_of(browser: Browser, body: str) -> dict[str, Any] | None:
    context = browser.new_context(viewport={"width": 375, "height": 812})
    try:
        page = context.new_page()
        page.set_content(STYLE + body)
        band: dict[str, Any] | None = measure_frames(page, SCRIPT.read_text())[0][
            "band"
        ]
        return band
    finally:
        context.close()


def test_the_rows_over_a_block_are_measured_with_the_blocks_size(
    browser: Browser,
) -> None:
    band = band_of(
        browser,
        """
        <header data-mb-row="bar" style="height:52px"></header>
        <div data-mb-row="tabs" style="height:40px"></div>
        <div data-block="map" style="height:300px"></div>
        <div data-mb-row="below" style="height:40px"></div>
        """,
    )

    assert band is not None
    assert band["band"] == 92
    assert band["body"] == {"width": 375, "height": 300}
    assert [(row["name"], row["height"]) for row in band["rows"]] == [
        ("bar", 52),
        ("tabs", 40),
    ]


def test_a_block_with_no_row_over_it_has_no_band(browser: Browser) -> None:
    body = '<div data-block="map" style="height:300px"></div>'

    assert band_of(browser, body) is None
