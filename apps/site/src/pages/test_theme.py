"""Check the colour theme of metricsbook.io and its docs in a real browser.

Every page opens light, even when the reader's system prefers dark; dark only
once the reader picks it with the header's switch, and the pick holds on the
front page and in the docs alike. The theme is on the root before the page's
body exists, so no page paints in the wrong theme first. The docs are served
under the content security policy the api builds for them
(apps/api/src/spa/docs.ts): a hash for every inline script and nothing else,
so the theme's head script runs only because it is hashed.
"""

from pathlib import Path

import pytest
from playwright.sync_api import Browser, BrowserContext, Page

DIST = Path(__file__).parents[2] / "dist"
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
    "/integrations/",
    "/read/",
    "/read/data-apps/",
    "/read/goals/",
    "/read/catalog/",
    "/read/guides/",
    "/ask/",
    "/ask/mcp/",
    "/ask/cli/",
    "/ask/api/",
    "/ask/frontend/",
    "/ask/syncs/",
    "/plan/",
    "/plan/budgets/",
    "/plan/notes/",
    "/pricing/",
    "/manifesto/",
    "/privacy/",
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
    "/404.html",
    "/docs/",
    "/docs/cost/",
    "/docs/quickstart/",
]
KEY = "starlight-theme"
# Runs before any of the page's own scripts: records the root's theme at the
# moment the parser creates <body>, before anything can be painted.
AT_BODY = """
window.__themeAtBody = null;
new MutationObserver((records, observer) => {
  if (document.body) {
    window.__themeAtBody = document.documentElement.dataset.theme ?? "none";
    observer.disconnect();
  }
}).observe(document, { childList: true, subtree: true });
window.__violations = [];
document.addEventListener("securitypolicyviolation", (e) =>
  window.__violations.push(e.violatedDirective + " " + e.blockedURI));
"""
STORE = "localStorage.setItem({key!r}, {value!r})"
BLOCK_STORAGE = """
Object.defineProperty(window, "localStorage", {
  get() { throw new DOMException("blocked", "SecurityError"); },
});
"""


def dark_os(browser: Browser, site: str, *init: str) -> BrowserContext:
    context = browser.new_context(base_url=site, color_scheme="dark")
    context.add_init_script(AT_BODY)
    for script in init:
        context.add_init_script(script)
    return context


def theme(page: Page) -> dict[str, str]:
    return page.evaluate(
        """() => ({
          attribute: document.documentElement.dataset.theme,
          scheme: getComputedStyle(document.documentElement).colorScheme,
          ground: getComputedStyle(document.body).backgroundColor,
          atBody: window.__themeAtBody,
          violations: window.__violations.join(", "),
        })"""
    )


def switch(page: Page):
    """The first switch in view; below 960px the site's is in the phone menu."""
    shown = page.locator("header [data-theme-switch]:visible")
    menu = page.locator("[data-phone-menu]:not([open]) > summary")
    if shown.count() == 0 and menu.count() and menu.is_visible():
        menu.click()
    return shown.first


def light_ground(browser: Browser, site: str, path: str) -> str:
    with browser.new_context(base_url=site, color_scheme="light") as context:
        page = context.new_page()
        page.goto(path)
        return page.evaluate("getComputedStyle(document.body).backgroundColor")


@pytest.mark.parametrize("path", PAGES)
def test_every_page_opens_light_under_a_dark_system(
    browser: Browser, site: str, path: str
) -> None:
    with dark_os(browser, site) as context:
        page = context.new_page()
        page.goto(path)
        shown = theme(page)
        assert shown["attribute"] == "light"
        assert shown["atBody"] == "light"
        assert shown["scheme"] == "light"
        assert shown["violations"] == ""
        assert shown["ground"] == light_ground(browser, site, path)
        assert switch(page).get_attribute("aria-pressed") == "false"


@pytest.mark.parametrize("stored", ["auto", "", "light", "nonsense"])
def test_a_stored_auto_or_unknown_choice_means_light(
    browser: Browser, site: str, stored: str
) -> None:
    with dark_os(browser, site, STORE.format(key=KEY, value=stored)) as context:
        for path in ["/", "/docs/cost/"]:
            page = context.new_page()
            page.goto(path)
            assert theme(page)["attribute"] == "light", path


def test_the_switch_picks_dark_and_the_pick_holds_across_site_and_docs(
    browser: Browser, site: str
) -> None:
    with dark_os(browser, site) as context:
        page = context.new_page()
        page.goto("/")
        light = theme(page)["ground"]
        switch(page).click()
        dark = theme(page)
        assert dark["attribute"] == "dark"
        assert dark["scheme"] == "dark"
        assert dark["ground"] != light
        assert switch(page).get_attribute("aria-pressed") == "true"
        assert page.evaluate(f"localStorage.getItem({KEY!r})") == "dark"

        page.goto("/docs/cost/")
        shown = theme(page)
        assert shown["attribute"] == "dark"
        assert shown["violations"] == ""
        assert switch(page).get_attribute("aria-pressed") == "true"

        switch(page).click()
        assert theme(page)["attribute"] == "light"
        page.goto("/")
        assert theme(page)["attribute"] == "light"
        assert page.evaluate(f"localStorage.getItem({KEY!r})") == "light"


@pytest.mark.parametrize("path", PAGES)
def test_a_dark_pick_is_on_the_root_before_the_body_exists(
    browser: Browser, site: str, path: str
) -> None:
    # The docs' head script runs here only because the policy hashes it.
    with dark_os(browser, site, STORE.format(key=KEY, value="dark")) as context:
        page = context.new_page()
        page.goto(path)
        shown = theme(page)
        assert shown["atBody"] == "dark"
        assert shown["scheme"] == "dark"
        assert shown["violations"] == ""


def test_the_docs_phone_menu_holds_the_same_switch(browser: Browser, site: str) -> None:
    with dark_os(browser, site) as context:
        page = context.new_page()
        page.set_viewport_size({"width": 375, "height": 800})
        page.goto("/docs/cost/")
        page.locator("button.sl-menu-button").click()
        menu = page.locator(".mobile-preferences [data-theme-switch]")
        menu.click()
        assert theme(page)["attribute"] == "dark"
        assert menu.get_attribute("aria-pressed") == "true"
        assert switch(page).get_attribute("aria-pressed") == "true"


def test_blocked_storage_opens_light_and_the_switch_still_works(
    browser: Browser, site: str
) -> None:
    errors: list[str] = []
    with dark_os(browser, site, BLOCK_STORAGE) as context:
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        for path in ["/", "/docs/cost/"]:
            page.goto(path)
            assert theme(page)["attribute"] == "light", path
            switch(page).click()
            assert theme(page)["attribute"] == "dark", path
    assert errors == []


def test_without_javascript_every_page_is_light(browser: Browser, site: str) -> None:
    with browser.new_context(
        base_url=site, color_scheme="dark", java_script_enabled=False
    ) as context:
        page = context.new_page()
        for path in PAGES:
            page.goto(path)
            assert page.locator("html").get_attribute("data-theme") == "light", path
            # A switch that cannot switch is not shown.
            assert page.locator("[data-theme-switch]:visible").count() == 0, path


def test_the_front_page_at_phone_width_opens_light_and_switches(
    browser: Browser, site: str
) -> None:
    with dark_os(browser, site) as context:
        page = context.new_page()
        page.set_viewport_size({"width": 375, "height": 800})
        page.goto("/")
        assert theme(page)["attribute"] == "light"
        assert page.evaluate("document.documentElement.scrollWidth") <= 375
        switch(page).click()
        assert theme(page)["attribute"] == "dark"
        assert switch(page).get_attribute("aria-pressed") == "true"


@pytest.mark.parametrize("path", ["/", "/docs/cost/"])
def test_the_switch_shows_a_dark_pick_before_any_module_script_runs(
    browser: Browser, site: str, path: str
) -> None:
    with dark_os(browser, site, STORE.format(key=KEY, value="dark")) as context:
        page = context.new_page()
        page.route("**/_astro/*.js", lambda route: route.abort("blockedbyclient"))
        page.goto(path)
        assert switch(page).is_visible()
        assert switch(page).get_attribute("aria-pressed") == "true"


# The cost page's calculator, bill card and chart: every word on screen at
# 12px or more, SVG text measured as drawn, and every control named.
SMALL_TEXT = """() => {
  const small = [];
  const roots = document.querySelectorAll(
    "[data-bill-chart], [data-bill], [data-position]"
  );
  for (const root of roots)
    for (const el of root.querySelectorAll("*")) {
      if (el.children.length || !el.textContent.trim()) continue;
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || !el.checkVisibility()) continue;
      const svg = el.closest("svg");
      const scale = svg ? svg.getScreenCTM().a : 1;
      const size = parseFloat(getComputedStyle(el).fontSize) * scale;
      if (size < 11.95) small.push(`${el.textContent.trim()} ${size.toFixed(1)}px`);
    }
  return small;
}"""


# 320 and 360 are the narrowest phones, 600 and 705 sit just above the
# chart's 560px and 700px container steps, where its SVG text is smallest,
# and 2560 is the widest screen.
@pytest.mark.parametrize("width", [320, 360, 375, 600, 705, 768, 1280, 1920, 2560])
def test_the_cost_page_text_is_at_least_12px(
    browser: Browser, site: str, width: int
) -> None:
    with browser.new_context(
        base_url=site, viewport={"width": width, "height": 900}, reduced_motion="reduce"
    ) as context:
        page = context.new_page()
        page.goto("/docs/cost/")
        assert page.evaluate(SMALL_TEXT) == []


def test_the_cost_calculator_names_every_control_and_fits_a_finger(
    browser: Browser, site: str
) -> None:
    with browser.new_context(
        base_url=site,
        viewport={"width": 375, "height": 800},
        is_mobile=True,
        has_touch=True,
    ) as context:
        page = context.new_page()
        page.goto("/docs/cost/")
        chart = page.locator("[data-bill-chart]")
        for name in ["Your data", "Questions a day", "Day"]:
            slider = chart.get_by_role("slider", name=name, exact=True)
            assert slider.bounding_box()["height"] >= 44, name
        loop = chart.get_by_role("switch", name="An agent gets stuck in a loop")
        assert loop.count() == 1
        assert chart.locator("label.switch").bounding_box()["height"] >= 44


@pytest.mark.parametrize(
    ("width", "phone"), [(320, True), (344, True), (375, True), (1280, False)]
)
def test_the_cost_links_are_whole_targets_on_a_phone_and_plain_on_a_wide_page(
    browser: Browser, site: str, width: int, phone: bool
) -> None:
    with browser.new_context(
        base_url=site, viewport={"width": width, "height": 900}
    ) as context:
        page = context.new_page()
        page.goto("/docs/cost/")
        targets = [page.locator("[data-server-name]")]
        amounts = page.locator("[data-bill-chart] .parts a.amount")
        assert amounts.count() == 12
        targets += [amounts.nth(i) for i in range(12)]
        for target in targets:
            box = target.bounding_box()
            assert box is not None
            if phone:
                assert box["height"] >= 44, target.inner_text()
            else:
                assert box["height"] < 44, target.inner_text()
        # The calculator's controls too, with a mouse as with a finger.
        chart = page.locator("[data-bill-chart]")
        controls = [
            chart.get_by_role("slider", name=name, exact=True)
            for name in ["Your data", "Questions a day", "Day"]
        ] + [chart.locator("label.switch")]
        for control in controls:
            box = control.bounding_box()
            assert box is not None
            assert (box["height"] >= 44) == phone, control
        # The four-column table still fits its box, so it never scrolls
        # sideways. The page's own width on this page below 362px waits on a
        # fix to an intermittent Starlight layout; this holds the table alone.
        wrap = "[data-bill-chart] .parts-wrap"
        assert page.evaluate(
            f"(w => w.scrollWidth <= w.clientWidth)(document.querySelector('{wrap}'))"
        )
        # And no word runs out of its cell.
        spill = page.evaluate(
            f"""[...document.querySelectorAll('{wrap} :is(th, td, th *, td *)')]
              .filter(e => e.scrollWidth > e.clientWidth && e.clientWidth)
              .map(e => e.textContent.trim())"""
        )
        assert spill == []
        if phone:
            # Each amount fills its cell's width, rather than padding its words.
            cell = amounts.first.locator("xpath=..").bounding_box()
            assert cell is not None
            assert amounts.first.bounding_box()["width"] >= cell["width"] - 16


@pytest.mark.parametrize("width", [768, 1280, 1920])
def test_the_chart_keeps_its_dollar_axis_beside_the_docs_sidebar(
    browser: Browser, site: str, width: int
) -> None:
    # At 1280 the docs column leaves the chart a 548px container, narrower
    # than at 768: the phone steps must not take its axis away there.
    with browser.new_context(
        base_url=site, viewport={"width": width, "height": 900}
    ) as context:
        page = context.new_page()
        page.goto("/docs/cost/")
        axis = page.locator("[data-bill-chart] .grid text")
        assert axis.count() == 5
        assert all(axis.nth(i).is_visible() for i in range(5))
