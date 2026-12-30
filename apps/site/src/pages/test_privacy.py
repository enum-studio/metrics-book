"""The visitor counter and the page that explains it, after the site build.

Every page of the site and its docs carries the counter's inline script once
(COUNTER in src/links.ts). It loads Umami's script on metricsbook.io alone, so
nothing here reaches the real counter: the browser is given the built site as
metricsbook.io, and an address that answers for the counter.
"""

import json
from collections.abc import Iterator
from pathlib import Path

import pytest
from editions_support import last_pages
from playwright.sync_api import Browser, Page, Route

SITE = Path(__file__).parents[2]
DIST = SITE / "dist"
HOST = "https://metricsbook.io"
SCRIPT = "https://stats.metricsbook.io/script.js"
# What Umami's script does with the value the switch stores, and the site's id.
STAND_IN = """
window.__counter = localStorage.getItem("umami.disabled")
  ? "off" : document.currentScript.dataset.websiteId;
"""


def pages() -> dict[Path, Path]:
    """Every page of this build, those of a later day too, and the file each is
    read from. A released docs archive stays as it was."""
    archives = [
        DIST / "docs" / release["version"]
        for release in json.loads((SITE / "docs-versions.json").read_text())
    ]
    current = {
        place: page
        for place, page in last_pages().items()
        if not any(place.is_relative_to(archive) for archive in archives)
    }
    assert len(current) > 100
    return current


def test_every_page_carries_the_counter_once() -> None:
    wrong = [
        str(place.relative_to(DIST))
        for place, page in pages().items()
        if page.read_text().count(SCRIPT) != 1
    ]
    assert wrong == []


def test_the_server_keeps_no_log_of_visits() -> None:
    """The Privacy page says so."""
    assert "\n    access_log off;\n" in (SITE / "nginx.conf").read_text()


@pytest.fixture
def visit(browser: Browser) -> Iterator[Page]:
    """The built site under its real address, with a stand-in for the counter."""

    def answer(route: Route) -> None:
        path = route.request.url.removeprefix(HOST).split("?")[0].lstrip("/")
        file = DIST / path
        file = file / "index.html" if file.is_dir() else file
        if file.is_file():
            route.fulfill(path=file)
        else:
            route.fulfill(status=404)

    context = browser.new_context()
    context.route(f"{HOST}/**", answer)
    context.route(
        SCRIPT,
        lambda route: route.fulfill(content_type="text/javascript", body=STAND_IN),
    )
    yield context.new_page()
    context.close()


def test_the_switch_turns_the_counter_off_on_the_site_and_the_docs(visit: Page) -> None:
    visit.goto(HOST + "/privacy/")
    visit.wait_for_function("window.__counter?.length === 36")
    switch = visit.get_by_role("button", name="Do not count my visits")
    assert switch.get_attribute("aria-pressed") == "false"
    switch.click()
    assert switch.get_attribute("aria-pressed") == "true"
    assert "not counted" in visit.get_by_role("status").inner_text()

    for path in ("/", "/docs/", "/privacy/"):
        visit.goto(HOST + path)
        visit.wait_for_function("window.__counter === 'off'")
    visit.get_by_role("button", name="Do not count my visits").click()
    visit.goto(HOST + "/docs/")
    visit.wait_for_function("window.__counter?.length === 36")


def test_a_copy_at_another_address_never_loads_it(browser: Browser, site: str) -> None:
    page = browser.new_page()
    asked: list[str] = []
    page.on("request", lambda request: asked.append(request.url))
    for path in ("/", "/docs/"):
        page.goto(site + path, wait_until="networkidle")
    assert asked and not [url for url in asked if not url.startswith(site)]
    page.close()
