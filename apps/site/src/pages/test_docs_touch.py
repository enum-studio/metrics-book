"""Hold the built docs to a phone's touch targets.

Each page opens 375 pixels wide, once on an emulated touch phone and once
with a mouse: as it loads, with the sidebar drawer open and with the "On this
page" list open. Every visible control must be at least 44 pixels tall and
wide (the tokens' --tap). A link inside running text, a sentence in a
paragraph, list item or table cell of the page's prose, is left out: it is
part of the line it sits in. No page scrolls sideways; a wide table or code
block scrolls inside its own box.
"""

import functools
import threading
from collections.abc import Iterator
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from playwright.sync_api import Page, sync_playwright

DIST = Path(__file__).parents[2] / "dist"
PAGES = [
    "/docs/",
    "/docs/quickstart/",
    "/docs/reference/warehouse-settings/",
    "/docs/guides/service-accounts/",
    "/docs/reference/cli/commands/",
]
TAP = 44

# Every control the page shows, its size, and whether it sits in running text.
SMALL_CONTROLS = """
(tap) => {
  const controls = document.querySelectorAll([
    "a[href]", "button", "summary", "input", "select", "textarea",
    '[role="button"]', '[tabindex]:not([tabindex="-1"])',
  ].join(", "));
  const small = [];
  for (const el of controls) {
    const shown = { checkOpacity: true, checkVisibilityCSS: true };
    if (!el.checkVisibility(shown)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    // Screen-reader-only, such as the skip link before it has focus.
    if (getComputedStyle(el).clip === "rect(0px, 0px, 0px, 0px)") continue;
    // The skip link waits off the screen until it has focus.
    if (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= 0) continue;
    const text = el.closest("p, li, td, th, dd");
    const prose =
      text !== null &&
      text.closest(".sl-markdown-content") !== null &&
      text.closest(".not-content") === null;
    const inText = text !== null && (text.tagName === "P" || prose);
    const inline = getComputedStyle(el).display === "inline";
    if (el.tagName === "A" && inline && inText) continue;
    if (r.height + 0.5 < tap || r.width + 0.5 < tap) {
      const label = el.getAttribute("aria-label") || el.textContent || el.tagName;
      const name = label.trim().slice(0, 40);
      small.push(`${name} (${Math.round(r.width)}x${Math.round(r.height)})`);
    }
  }
  return small;
}
"""


class _Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_: object) -> None:
        pass


@pytest.fixture(scope="module")
def site() -> Iterator[str]:
    assert (DIST / "docs/index.html").exists(), "Build the site first."
    handler = functools.partial(_Quiet, directory=str(DIST))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture(scope="module", params=["touch", "mouse"])
def phone(request: pytest.FixtureRequest) -> Iterator[Page]:
    touch = request.param == "touch"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(
            viewport={"width": 375, "height": 812},
            is_mobile=touch,
            has_touch=touch,
            device_scale_factor=2,
        )
        yield context.new_page()
        browser.close()


def small_controls(page: Page) -> list[str]:
    return page.evaluate(SMALL_CONTROLS, TAP)


@pytest.mark.parametrize("path", PAGES)
def test_every_control_is_a_thumb_wide_as_the_page_loads(
    site: str, phone: Page, path: str
) -> None:
    phone.goto(site + path, wait_until="networkidle")
    assert small_controls(phone) == []


@pytest.mark.parametrize("path", PAGES[:2])
def test_every_control_in_the_open_drawer_is_a_thumb_wide(
    site: str, phone: Page, path: str
) -> None:
    phone.goto(site + path, wait_until="networkidle")
    phone.click("button.sl-menu-button")
    phone.wait_for_selector("#starlight__sidebar:popover-open")
    assert small_controls(phone) == []


def test_every_link_in_the_open_contents_list_is_a_thumb_wide(
    site: str, phone: Page
) -> None:
    phone.goto(site + "/docs/quickstart/", wait_until="networkidle")
    phone.click("mobile-starlight-toc summary")
    phone.wait_for_selector("mobile-starlight-toc details[open]")
    assert small_controls(phone) == []


@pytest.mark.parametrize("path", PAGES)
def test_no_page_scrolls_sideways(site: str, phone: Page, path: str) -> None:
    phone.goto(site + path, wait_until="networkidle")
    width = phone.evaluate("document.scrollingElement.scrollWidth")
    assert width <= 375
