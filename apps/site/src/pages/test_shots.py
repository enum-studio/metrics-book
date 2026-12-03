"""Check that every product screenshot follows the page's theme.

Each capture of the demo comes in light and dark (scripts/capture-shots.py),
every page draws both, and only the one in the page's theme shows: a reader
on the dark theme never sees a bright screenshot, nor one on light a dark one.
"""

import re
from pathlib import Path

import pytest
from playwright.sync_api import Browser

SITE = Path(__file__).parents[2]
SHOTS = SITE / "public/shots"
DIST = SITE / "dist"
KEY = "starlight-theme"
# A page for each place that draws a screenshot: the front page's tour, a
# product page's Shot and the Read page's step chart.
PAGES = ["/", "/read/catalog/", "/read/dashboards/"]


def dark_twin(name: str) -> str:
    """overview-1280.webp is overview-dark-1280.webp in dark."""
    return re.sub(r"-(\d+)\.(webp|avif)$", r"-dark-\1.\2", name)


def test_every_capture_has_its_dark_twin() -> None:
    light = sorted(p.name for p in SHOTS.iterdir() if "-dark-" not in p.name)
    dark = sorted(p.name for p in SHOTS.iterdir() if "-dark-" in p.name)
    assert light
    assert sorted(dark_twin(name) for name in light) == dark


@pytest.mark.parametrize("path", PAGES)
def test_each_page_draws_both_themes(path: str) -> None:
    html = (DIST / path.lstrip("/") / "index.html").read_text()
    used = set(re.findall(r"/shots/([a-z-]+-\d+\.(?:webp|avif))", html))
    light = {name for name in used if "-dark-" not in name}
    assert light
    assert {dark_twin(name) for name in light} <= used
    assert html.count('class="for-light"') == html.count('class="for-dark"') > 0


@pytest.mark.parametrize("theme", ["light", "dark"])
@pytest.mark.parametrize("path", PAGES)
def test_only_the_page_theme_screenshot_shows(
    browser: Browser, site: str, path: str, theme: str
) -> None:
    with browser.new_context(base_url=site) as context:
        context.add_init_script(f"localStorage.setItem({KEY!r}, {theme!r})")
        page = context.new_page()
        page.goto(path)
        shown = page.evaluate(
            """() => [...document.querySelectorAll('picture')]
              .filter(each => each.querySelector('img[src^="/shots/"]'))
              .map(each => [each.className, getComputedStyle(each).display])"""
        )
        assert shown
        for name, display in shown:
            visible = name.startswith(f"for-{theme}")
            assert (display != "none") == visible, (path, theme, name)
