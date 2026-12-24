"""The shared page.goto refuses to hand a test a page whose own stylesheet
failed to load, naming it, unless the test blocked it on purpose. Needs the
site build; conftest.py holds the wrapper."""

import re

import pytest
from playwright.sync_api import Browser, Page, Request, Route

CSS = re.compile(r"/_astro/.*\.css$")


@pytest.fixture
def page(browser: Browser) -> Page:
    context = browser.new_context()
    opened = context.new_page()
    yield opened
    context.close()


def test_a_failed_stylesheet_is_named(page: Page, site: str) -> None:
    page.route(CSS, lambda route: route.abort("internetdisconnected"))

    with pytest.raises(AssertionError) as raised:
        page.goto(f"{site}/")

    assert ".css" in str(raised.value)
    assert "ERR_INTERNET_DISCONNECTED" in str(raised.value)


def test_a_stylesheet_blocked_on_purpose_is_no_failure(page: Page, site: str) -> None:
    blocked: list[str] = []

    def block(route: Route) -> None:
        blocked.append(route.request.url)
        route.abort("blockedbyclient")

    page.route(CSS, block)

    page.goto(f"{site}/")

    assert blocked


def test_a_request_of_the_page_left_behind_is_no_failure(page: Page, site: str) -> None:
    page.goto(f"{site}/")
    aborted: list[str] = []

    def failed(request: Request) -> None:
        aborted.append(request.url)

    page.on("requestfailed", failed)
    page.route("**/still-loading", lambda route: None)
    with page.expect_request("**/still-loading"):
        page.evaluate("() => { fetch('/still-loading').catch(() => {}); }")

    page.goto(f"{site}/docs/")

    assert aborted == [f"{site}/still-loading"]
