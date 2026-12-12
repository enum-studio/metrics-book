"""The shared page.goto refuses to hand a test a page whose own stylesheet
failed to load, naming it, unless the test blocked it on purpose. Needs the
site build; conftest.py holds the wrapper."""

import re

import pytest
from playwright.sync_api import Browser, Page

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
    page.route(CSS, lambda route: route.abort("blockedbyclient"))

    page.goto(f"{site}/")
