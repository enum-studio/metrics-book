"""The probe and the keyboard of mb shell preview, in a real browser.

A page stands in for the app: the box the navigation is in, the host's frame and the
project's sandboxed one inside it. Each rule of packages/parts/nav.yml that a browser
decides gets a drawing that fails it and one that passes.
"""

import html
import json
import time
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest
from playwright.sync_api import Browser, Page, sync_playwright

from metrics_book.kit.nav_render import OWN, Shot, nav_findings
from metrics_book_runner.jobs.kit_preview import SCRIPT, measure_frames
from metrics_book_runner.jobs.nav_preview import BESIDE, PROBE, Asked, NavDrawing

ORIGIN = "http://core.example"
COLOURS = {"page": "#ffffff", "surface": "#ffffff", "ink": "#171b1e"}
NAV = {
    "tools": [{"id": "search", "label": "Search", "href": "/search"}],
    "entries": [
        {"id": "home", "label": "Home", "href": "/", "current": "page"},
        {"id": "orders", "label": "Orders", "href": "/orders"},
        {
            "id": "stock",
            "label": "Stock",
            "open": False,
            "entries": [{"id": "returns", "label": "Returns", "href": "/returns"}],
        },
    ],
}
LINK = "display:block;min-height:44px;color:#171b1e"
DRAWN = f"""
<button style="{LINK}" onclick="go('/search')">Search</button>
<a style="{LINK}" data-mb-entry="home" aria-current="page" href="/">Home</a>
<a style="{LINK}" data-mb-entry="orders" href="/orders">Orders</a>
"""


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as playwright:
        launched = playwright.chromium.launch()
        try:
            yield launched
        finally:
            launched.close()


def host(drawing: str) -> str:
    """The app: a drawing's click goes to the top page as a message, as the host's
    does, and changes the address."""
    script = (
        f"var Anfra = {{nav: {json.dumps(NAV)}}};"
        "function go(href) { parent.parent.postMessage(href, '*'); }"
        "document.addEventListener('click', (event) => {"
        "  const link = event.target.closest('a[href]');"
        "  if (link) { event.preventDefault(); go(link.getAttribute('href')); }"
        "});"
    )
    inner = f"<body style='margin:0'><script>{script}</script>{drawing}</body>"
    outer = (
        "<body><iframe sandbox='allow-scripts' width='240' height='600' "
        f'srcdoc="{html.escape(inner)}"></iframe>'
    )
    filled = json.dumps(outer).replace("</", "<\\/")
    return f"""<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation">
<iframe data-nav-frame width="260" height="640"></iframe></aside>
<main><a href="/elsewhere">Elsewhere</a></main>
<script>
addEventListener("message", (event) => history.pushState(null, "", event.data));
document.querySelector("iframe").srcdoc = {filled};
</script></body>"""


def opened(browser: Browser, body: str) -> Page:
    page = browser.new_context(viewport={"width": 1280, "height": 800}).new_page()
    page.route(
        ORIGIN + "/**",
        lambda route: route.fulfill(content_type="text/html", body=body),
    )
    page.goto(ORIGIN + "/")
    return page


def shot_of(browser: Browser, drawing: str) -> tuple[dict[str, Any], list[str]]:
    """The facts of a drawing with the keys pressed, and the codes found."""
    page = opened(browser, host(drawing))
    try:
        page.frame_locator("iframe").frame_locator("iframe").locator("body").wait_for()
        nav = NavDrawing({"scene": OWN, "theme": "light", "width": 1280, "keys": True})
        nav.policy = SimpleNamespace(own=True)  # type: ignore[assignment]
        nav.drawn = "own"
        facts = nav.measure(page, SCRIPT.read_text())
    finally:
        page.context.close()
    found = nav_findings(
        Shot(OWN, 1280, 800, "light", COLOURS, "shell/rail.js"),
        facts["nav"],
        facts["frames"],
    )
    return facts, [each.code for each in found if each.owner == "project"]


def test_a_drawing_that_does_it_all_has_no_finding(browser: Browser) -> None:
    facts, codes = shot_of(browser, DRAWN)
    assert codes == []
    nav = facts["nav"]
    # What is folded is not asked for.
    assert [each["id"] for each in nav["wanted"]] == ["search", "home", "orders"]
    assert [each["stands"] for each in nav["stops"]] == [[0], [1], [2]]
    assert nav["opened"] == [True, True, True]
    assert nav["unfinished"] == 0


@pytest.mark.parametrize(
    ("before", "after", "code"),
    [
        # An entry the keyboard cannot reach.
        (
            'data-mb-entry="orders" href="/orders"',
            'data-mb-entry="orders" tabindex="-1" href="/orders"',
            "nav.every_entry_reachable",
        ),
        # A tool that Enter does nothing on.
        ("onclick=\"go('/search')\"", "", "nav.every_entry_reachable"),
        # Tab goes to the last one first.
        (
            'data-mb-entry="orders"',
            'tabindex="1" data-mb-entry="orders"',
            "nav.every_entry_reachable",
        ),
        ('aria-current="page"', "", "nav.current_marked"),
        ("color:#171b1e", "color:#dddddd", "nav.readable"),
        ("min-height:44px", "height:12px;font-size:9px", "nav.readable"),
    ],
)
def test_each_rule_finds_the_drawing_that_breaks_it(
    browser: Browser, before: str, after: str, code: str
) -> None:
    assert before in DRAWN
    _, codes = shot_of(browser, DRAWN.replace(before, after))
    assert codes == [code]


def test_ours_is_asked_for_its_links_and_the_screen_beside_it_is_not(
    browser: Browser,
) -> None:
    body = """<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation">
<a href="/" aria-current="page">Home</a><br><a href="/orders">Orders</a>
<a href="/settings" data-settings-link>Account</a></aside>
<main><a href="/elsewhere" style="font-size:9px;color:#eee">Elsewhere</a></main>"""
    page = opened(browser, body)
    asked = Asked(page, PROBE.read_text(), own=False, within=BESIDE)
    try:
        items = asked.items()
        assert [each["href"] for each in items] == ["/", "/orders"]
        assert items[0]["current"] == "page"
        stops = asked.walk(items)
        assert [each["stands"] for each in stops] == [[0], [1], []]
        (frame,) = measure_frames(page, SCRIPT.read_text(), within=BESIDE)
        assert "Elsewhere" not in json.dumps(frame["texts"])
        assert len(frame["texts"]) == 3
    finally:
        asked.close()
        page.context.close()


def test_a_drawing_that_goes_away_is_seen_as_ours(browser: Browser) -> None:
    body = """<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation">
<iframe data-nav-frame></iframe></aside><script>
sessionStorage.setItem("mb-nav-starting", "1");
setTimeout(() => {
  document.querySelector("aside").innerHTML = '<a href="/">Home</a>';
}, 400);
</script>"""
    page = opened(browser, body)
    try:
        nav = NavDrawing({"scene": OWN, "theme": "light", "width": 1280})
        nav.policy = SimpleNamespace(own=True)  # type: ignore[assignment]
        started = time.monotonic()
        assert nav.settled(page, float) == "ours"
        assert time.monotonic() - started < 30
    finally:
        page.context.close()
