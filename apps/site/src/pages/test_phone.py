"""Check the site on a phone in a real browser, after the site build.

At 375px with a touch screen every visible control is at least 44 by 44px,
except a link inside a sentence, with every source fold open and shut. Text
is at least 12px on every page. A source fold's summary is a 44px target and
opens on a tap, and a command in a source stays on one line. The phone menu
holds every link of the header, keeps focus inside while open and closes on
Escape. At 320px, the reflow width, no page scrolls sideways and the header
keeps its menu and demo. Read's and Ask's code samples show whole lines at
every width and never split a word or number. The server and browser come
from conftest.py.
"""

from collections.abc import Iterator
from pathlib import Path

import pytest
from playwright.sync_api import Browser, Page

PAGES = [
    "/",
    "/build/",
    "/build/project-format/",
    "/build/standards/",
    "/build/templates/",
    "/build/checks/",
    "/build/review/",
    "/govern/",
    "/govern/access/",
    "/govern/audit/",
    "/govern/masking/",
    "/govern/server/",
    "/read/",
    "/read/data-apps/",
    "/read/goals/",
    "/read/catalog/",
    "/read/guides/",
    "/ask/",
    "/plan/",
    "/plan/budgets/",
    "/plan/notes/",
    "/pricing/",
    "/manifesto/",
    "/privacy/",
    "/integrations/",
    "/ask/mcp/",
    "/ask/cli/",
    "/ask/api/",
    "/ask/frontend/",
    "/ask/syncs/",
    "/compare/",
    "/compare/power-bi/",
    "/compare/tableau/",
    "/compare/data-stack/",
    "/blog/",
    "/blog/access-test-passes-on-a-typo/",
    "/blog/ai-agent-approval-what-was-approved/",
    "/blog/ask-company-numbers-from-claude-code/",
    "/blog/bi-as-code-tools/",
    "/blog/cerbos-opa-cedar-openfga/",
    "/blog/cli-hangs-when-an-agent-runs-it/",
    "/blog/clickhouse-duckdb-postgres-dashboards/",
    "/blog/csv-download-cut-short/",
    "/blog/daily-limit-two-clicks/",
    "/blog/dashboard-filter-does-nothing/",
    "/blog/dashboard-to-pdf-playwright/",
    "/blog/data-diff-dbt-pull-request/",
    "/blog/dbt-core-fusion-sqlmesh/",
    "/blog/dbt-state-modified-misses/",
    "/blog/dbt-tests-which-catches-what/",
    "/blog/dlt-child-tables-or-json/",
    "/blog/dlt-duckdb-memory/",
    "/blog/dlt-empty-source/",
    "/blog/docker-build-cache-fills-disk/",
    "/blog/drill-down-rows-dont-add-up/",
    "/blog/drizzle-migration-skipped/",
    "/blog/dry-run-you-can-trust/",
    "/blog/duckdb-memory-limit-oom-killed/",
    "/blog/duckdb-one-parquet-file-one-thread/",
    "/blog/duckdb-tables-or-parquet-views/",
    "/blog/duckdb-two-databases-temp-directory/",
    "/blog/ducklake-iceberg-or-parquet/",
    "/blog/echarts-chartjs-recharts-vega-lite/",
    "/blog/full-join-loses-total/",
    "/blog/hover-a-word-see-what-it-means/",
    "/blog/json-decimal-loses-cents/",
    "/blog/last-year-line-wrong-month/",
    "/blog/llm-wrong-numbers-return-ids/",
    "/blog/mcp-server-asks-to-sign-in-again/",
    "/blog/mcp-tool-response-too-large/",
    "/blog/month-to-date-behind-plan/",
    "/blog/node-webassembly-memory-oom/",
    "/blog/open-source-data-catalogs/",
    "/blog/open-source-fivetran-alternatives/",
    "/blog/playwright-err-network-changed/",
    "/blog/postgres-connection-crashes-node/",
    "/blog/postgres-has-anything-changed/",
    "/blog/postgres-jit-slow-query/",
    "/blog/powerpoint-table-runs-off-slide/",
    "/blog/prefetch-on-hover/",
    "/blog/prometheus-alert-target-gone/",
    "/blog/pypi-version-not-found-after-release/",
    "/blog/retry-timeout-duplicate-orders/",
    "/blog/row-level-security-bi-tools/",
    "/blog/run-dbt-on-a-schedule/",
    "/blog/same-total-on-every-row/",
    "/blog/semantic-layer-for-ai-agents/",
    "/blog/share-duckdb-with-a-team/",
    "/blog/shorten-large-numbers-in-a-table/",
    "/blog/split-yearly-target-into-months/",
    "/blog/sqlglot-column-lineage-slow/",
    "/blog/street-map-tiles-in-postgres/",
    "/blog/swap-duckdb-file-while-reading/",
    "/blog/total-row-doesnt-add-up/",
    "/blog/two-right-numbers-one-wrong-query/",
    "/glossary/",
    "/news/",
    "/news/december-2026/",
    "/glossary/gmroi/",
    "/glossary/mcp-server/",
    "/glossary/net-sales/",
]
PHONE = {
    "viewport": {"width": 375, "height": 812},
    "is_mobile": True,
    "has_touch": True,
    "reduced_motion": "reduce",
}

# Every visible control under 44 by 44px, leaving out a link that runs inside
# a sentence: an inline link in a paragraph, list item, caption or table cell
# with words of its own around it.
SMALL_CONTROLS = """
() => {
  const sentence = (el) => {
    if (getComputedStyle(el).display !== "inline") return false;
    const block = el.parentElement?.closest("p, li, figcaption, dd, td");
    if (!block) return false;
    const words = block.textContent.replace(el.textContent, "").trim();
    return words.length > 0;
  };
  const found = [];
  for (const el of document.querySelectorAll(
    "a[href], button, summary, input, select, [role=tab]",
  )) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if (!el.checkVisibility({ visibilityProperty: true })) continue; // a shut menu's
    if (rect.bottom + scrollY <= 0) continue; // the skip link, off screen
    if (sentence(el)) continue;
    if (rect.height < 44 || rect.width < 44) {
      const name = el.textContent.trim().slice(0, 40);
      const size = `${rect.width.toFixed(1)}x${rect.height.toFixed(1)}px`;
      found.push(`${el.tagName} "${name}" ${size}`);
    }
  }
  return found;
}
"""

# Visible text under 12px, leaving out drawings marked aria-hidden.
SMALL_TEXT = """
() => {
  const small = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!node.textContent.trim() || !el || el.closest("[aria-hidden=true]")) continue;
    if (!el.getClientRects().length) continue;
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size < 11.95) small.push(`${node.textContent.trim().slice(0, 30)} ${size}px`);
  }
  return [...new Set(small)];
}
"""


@pytest.fixture
def page(browser: Browser) -> Iterator[Page]:
    context = browser.new_context(**PHONE)
    opened = context.new_page()
    yield opened
    context.close()


def open_menu(page: Page) -> None:
    page.click("[data-phone-menu] > summary")
    for part in page.locator("[data-phone-menu] .part > summary").all():
        part.click()


def open_folds(page: Page) -> None:
    for fold in page.locator("details.source-fold > summary").all():
        fold.click()


@pytest.mark.parametrize("path", PAGES)
def test_every_control_is_a_44px_target(page: Page, site: str, path: str) -> None:
    page.goto(site + path)
    assert page.evaluate("matchMedia('(pointer: coarse)').matches")
    assert page.evaluate(SMALL_CONTROLS) == []
    open_folds(page)
    assert page.evaluate(SMALL_CONTROLS) == []
    open_menu(page)
    assert page.evaluate(SMALL_CONTROLS) == []


@pytest.mark.parametrize("path", PAGES)
def test_text_is_at_least_12px(page: Page, site: str, path: str) -> None:
    page.goto(site + path)
    assert page.evaluate(SMALL_TEXT) == []
    open_folds(page)
    assert page.evaluate(SMALL_TEXT) == []
    open_menu(page)
    assert page.evaluate(SMALL_TEXT) == []


def test_source_folds_open_on_a_tap(page: Page, site: str) -> None:
    page.goto(site + "/")
    summaries = page.locator("details.source-fold > summary")
    assert summaries.count() == 2
    for summary in summaries.all():
        box = summary.bounding_box()
        assert box and box["height"] >= 44 and box["width"] >= 44, box
        items = summary.locator("xpath=..").locator("li")
        assert items.first.is_hidden()
        summary.tap()
        assert items.first.is_visible()
    commands = page.locator("details.source-fold code")
    assert commands.count() > 0
    for command in commands.all():
        assert command.evaluate("e => e.getClientRects().length") == 1, (
            command.inner_text()
        )


@pytest.mark.parametrize("path", PAGES)
def test_the_phone_menu_holds_every_header_link(
    page: Page, site: str, path: str
) -> None:
    page.goto(site + path)
    menu = page.locator("[data-phone-menu]")
    assert page.locator("nav.site").is_hidden()
    assert menu.locator(":scope > summary").is_visible()
    box = menu.locator(":scope > summary").bounding_box()
    assert box and box["width"] >= 44 and box["height"] >= 44
    desktop = set(
        page.locator("nav.site a[href]").evaluate_all(
            "els => els.map(e => e.getAttribute('href'))"
        )
    )
    phone = set(
        menu.locator(".sheet a[href]").evaluate_all(
            "els => els.map(e => e.getAttribute('href'))"
        )
    )
    # The demo button stays in the header's end, beside the menu button.
    ends = set(
        page.locator("[data-menus] .end > a[href]").evaluate_all(
            "els => els.map(e => e.getAttribute('href'))"
        )
    )
    assert desktop and desktop - ends <= phone, desktop - ends - phone
    for href in ("/build/", "/read/", "/ask/", "/govern/", "/pricing/", "/docs/"):
        assert href in phone
    open_menu(page)
    for href in sorted(phone):
        assert menu.locator(f'.sheet a[href="{href}"]').first.is_visible(), href


def test_the_phone_menu_keeps_focus_and_closes_on_escape(page: Page, site: str) -> None:
    page.goto(site + "/read/")
    button = page.locator("[data-phone-menu] > summary")
    button.focus()
    page.keyboard.press("Enter")
    assert page.locator("[data-phone-menu]").get_attribute("open") is not None
    # Focus cycles inside: Shift+Tab from the button lands on the menu's last
    # control, and Tab from there comes back to the button.
    page.keyboard.press("Shift+Tab")
    inside = "document.activeElement.closest('[data-phone-menu]') !== null"
    assert page.evaluate(inside)
    page.keyboard.press("Tab")
    assert page.evaluate(
        "document.activeElement.matches('[data-phone-menu] > summary')"
    )
    for _ in range(6):
        page.keyboard.press("Tab")
        assert page.evaluate(inside)
    page.keyboard.press("Escape")
    assert page.locator("[data-phone-menu]").get_attribute("open") is None
    assert page.evaluate(
        "document.activeElement.matches('[data-phone-menu] > summary')"
    )


def test_the_phone_menu_opens_without_javascript(browser: Browser, site: str) -> None:
    context = browser.new_context(**PHONE, java_script_enabled=False)
    page = context.new_page()
    page.goto(site + "/pricing/")
    page.click("[data-phone-menu] > summary")
    assert page.locator('[data-phone-menu] .sheet a.row[href="/docs/"]').is_visible()
    context.close()


# Each article table: how it is drawn, and whether it fits its own column.
TABLES = """
() => [...document.querySelectorAll("table.cells")].map((table) => ({
  narrow: table.classList.contains("narrow"),
  display: getComputedStyle(table).display,
  over: table.getBoundingClientRect().right
    - table.parentElement.getBoundingClientRect().right,
}))
"""


@pytest.mark.parametrize("width", [320, 375])
def test_a_small_table_stays_a_table_and_fits(
    browser: Browser, site: str, width: int
) -> None:
    """A wide table is a card per row. One with short cells stays a table, also
    on the narrowest phone, so a column of figures reads as a column."""
    seen = set()
    with browser.new_context(
        **{**PHONE, "viewport": {"width": width, "height": 700}}
    ) as context:
        page = context.new_page()
        for path in PAGES:
            if not path.startswith(("/blog/", "/glossary/", "/compare/")):
                continue
            page.goto(site + path)
            for table in page.evaluate(TABLES):
                seen.add(table["narrow"])
                want = "table" if table["narrow"] else "block"
                assert table["display"] == want, (path, table)
                assert table["over"] < 1, (path, table)
    assert seen == {True, False}


# Every word of a code sample that wraps over two lines, measured as drawn.
# A name longer than LONG (lib/code.ts) may break after an underscore.
SPLIT_WORDS = """
(long) => {
  const split = [];
  for (const line of document.querySelectorAll("main .file pre .ln")) {
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const word of node.textContent.matchAll(/\\S+/g)) {
        if (word[0].length > long) continue;
        const range = document.createRange();
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        if (tops.size > 1) split.push(word[0]);
      }
    }
  }
  return split;
}
"""
LONG = 36  # lib/code.ts


SAMPLED = {
    "/read/data-apps/": 2,
    "/read/goals/": 1,
    "/read/catalog/": 1,
    "/read/guides/": 1,
    "/ask/": 2,
    "/ask/mcp/": 2,
    "/ask/api/": 2,
    "/ask/frontend/": 1,
}


@pytest.mark.parametrize("path", SAMPLED)
@pytest.mark.parametrize("width", [1920, 1440, 1280, 768, 390, 375])
def test_code_samples_show_whole_lines_and_whole_words(
    browser: Browser, site: str, path: str, width: int
) -> None:
    context = browser.new_context(viewport={"width": width, "height": 900})
    page = context.new_page()
    page.goto(site + path)
    samples = page.locator("main .file pre:has(.ln)")
    assert samples.count() >= SAMPLED[path]
    clipped = samples.evaluate_all(
        """els => els
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.getAttribute("aria-label"))"""
    )
    assert clipped == []
    assert page.evaluate(SPLIT_WORDS, LONG) == []
    context.close()


# 320 is the reflow width of WCAG 1.4.10: no page scrolls sideways there. The
# docs wear the site's header, so a few of their pages are held to it too.
DOCS = ["/docs/", "/docs/cost/", "/docs/reference/cli/commands/"]
REFLOW = [
    pytest.param(width, path, id=f"{width}-{path}")
    for width in (320, 375)
    for path in [*PAGES, "/404.html", *DOCS]
]


@pytest.mark.parametrize(("width", "path"), REFLOW)
def test_no_page_scrolls_sideways_at_320(
    browser: Browser, site: str, path: str, width: int
) -> None:
    viewport = {"width": width, "height": 700}
    context = browser.new_context(**{**PHONE, "viewport": viewport})
    page = context.new_page()
    page.goto(f"{site}{path}")
    assert page.evaluate("document.documentElement.scrollWidth") <= width
    bar = page.locator("header.top .bar")
    for control in bar.locator("a, button, summary").all():
        if control.is_visible():
            box = control.bounding_box()
            assert 0 <= box["x"] <= width - box["width"], control.text_content()
    if path not in DOCS:
        menu = bar.locator("[data-phone-menu] > summary").bounding_box()
        assert menu["width"] >= 44 and menu["height"] >= 44
        # The demo stays one tap away in the bar.
        assert bar.locator(".end > .btn").is_visible()
    context.close()


# A phone that lays a page out wider than its window keeps that width. The
# cost page's one code block comes late, after Expressive Code's stylesheet
# link in the body, and a layout before that stylesheet arrived once found its
# line at full width, 362px, on up to one load in three. One load proves
# little, so the page loads 30 times.
def test_the_cost_page_fits_320_on_every_load(browser: Browser, site: str) -> None:
    widths = []
    for _ in range(30):
        viewport = {"width": 320, "height": 700}
        context = browser.new_context(**{**PHONE, "viewport": viewport})
        page = context.new_page()
        page.goto(f"{site}/docs/cost/")
        widths.append(page.evaluate("document.documentElement.scrollWidth"))
        context.close()
    assert max(widths) <= 320, widths


def test_the_wrap_limit_matches_the_code() -> None:
    code = (Path(__file__).parents[1] / "lib/code.ts").read_text()
    assert f"export const LONG = {LONG};" in code
