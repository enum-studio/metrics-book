"""The shared page.goto reloads a page whose stylesheet failed to load, as
Chromium does when the host's network changes, and refuses to hand a test a
half-loaded page. Needs the site build; conftest.py holds the wrapper."""

import re

import pytest
from playwright.sync_api import Browser, Page, Route

CSS = re.compile(r"/_astro/.*\.css$")


@pytest.fixture
def page(browser: Browser) -> Page:
    context = browser.new_context()
    opened = context.new_page()
    yield opened
    context.close()


def styled(page: Page) -> bool:
    return page.evaluate(
        "() => [...document.styleSheets].some(s => s.cssRules.length > 0)"
    )


def test_a_failed_stylesheet_is_loaded_again(page: Page, site: str) -> None:
    aborted: list[str] = []

    def once(route: Route) -> None:
        if aborted:
            route.continue_()
        else:
            aborted.append(route.request.url)
            route.abort("internetdisconnected")

    page.route(CSS, once)
    page.goto(f"{site}/")

    assert len(aborted) == 1
    assert styled(page)


def test_a_stylesheet_that_keeps_failing_is_named(page: Page, site: str) -> None:
    page.route(CSS, lambda route: route.abort("internetdisconnected"))

    with pytest.raises(AssertionError) as raised:
        page.goto(f"{site}/")

    assert ".css" in str(raised.value)
    assert "ERR_INTERNET_DISCONNECTED" in str(raised.value)
