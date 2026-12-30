"""Check the shared product parts on every product page, after the site build.

A product page ends the same way: Foundations, then the questions. Foundations
is two lines: the names this part works with, from works-with.ts, and the guard
rails, each a link. A file a reader rarely needs is folded under its result
(Behind). FeatureRows put words and visual
side by side from 1024px, swapping sides every other row, and stack them
below. A group page's ItemRows link every item to a page of its own.
test_phone.py holds the targets and text sizes; test_links.py the links.
"""

import re
from pathlib import Path

import pytest
from playwright.sync_api import Browser

DIST = Path(__file__).parents[2] / "dist"
KIT = Path(__file__).parents[1] / "components/product"
WORKS_WITH = (KIT / "works-with.ts").read_text()
NAMES = set(re.findall(r'^  "([\w ]+)",$', WORKS_WITH, flags=re.M))

# Every product page: a group page or an item page.
PAGES = [
    "/build/",
    "/read/",
    "/read/data-apps/",
    "/read/goals/",
    "/read/catalog/",
    "/read/guides/",
    "/build/project-format/",
    "/build/standards/",
    "/build/templates/",
    "/build/checks/",
    "/build/review/",
    "/govern/access/",
    "/govern/audit/",
    "/govern/masking/",
    "/govern/server/",
    "/plan/",
    "/plan/budgets/",
    "/plan/notes/",
    "/ask/",
    "/ask/mcp/",
    "/ask/cli/",
    "/ask/api/",
    "/ask/frontend/",
    "/ask/syncs/",
]
SECURITY = ["/govern/access/", "/govern/masking/", "/govern/audit/", "/govern/server/"]


def html(path: str) -> str:
    return (DIST / path.strip("/") / "index.html").read_text()


def test_the_names_list_is_read() -> None:
    assert {"dlt", "dbt Core", "Claude Code", "GitHub"} <= NAMES


@pytest.mark.parametrize("path", PAGES)
def test_a_product_page_ends_with_works_with_security_and_faq(path: str) -> None:
    page = html(path)
    order = [page.find(f'id="{id}"') for id in ("works-with", "security", "faq")]
    assert -1 not in order, order
    assert order == sorted(order)


@pytest.mark.parametrize("path", PAGES)
def test_works_with_shows_only_its_own_names(path: str) -> None:
    shown = re.findall(r'data-works-with="([^"]+)"', html(path))
    assert shown
    assert set(shown) <= NAMES
    line = html(path).split('id="works-with"')[1].split('id="security"')[0]
    assert 'href="/integrations/"' in line


@pytest.mark.parametrize("path", PAGES)
def test_the_guard_rails_link_to_their_pages(path: str) -> None:
    line = html(path).split('id="security"')[1].split("</section>")[0]
    links = re.findall(r'href="([^"]+)"', line)
    assert links == [*SECURITY, "/govern/"]


ROWS = """() => [...document.querySelectorAll("[data-feature-rows] > .row")]
.map(row => {
  const words = row.querySelector('.words').getBoundingClientRect();
  const show = row.querySelector('.show').getBoundingClientRect();
  if (words.bottom <= show.top) return "stacked";
  if (show.width <= words.width) return "narrow visual";
  return words.left < show.left ? "left" : "right";
})"""


@pytest.mark.parametrize("path", PAGES)
def test_feature_rows_swap_sides_from_1024_and_stack_below(
    site: str, browser: Browser, path: str
) -> None:
    for width, want in ((1280, None), (1024, None), (768, "stacked"), (375, "stacked")):
        page = browser.new_page(viewport={"width": width, "height": 900})
        page.goto(site + path)
        rows = page.evaluate(ROWS)
        page.close()
        if want:
            assert set(rows) <= {want}, (width, rows)
        else:
            sides = [("left", "right")[i % 2] for i in range(len(rows))]
            assert rows == sides, (width, rows)


@pytest.mark.parametrize("path", PAGES)
def test_item_rows_link_each_item_to_its_own_page(path: str) -> None:
    for href in re.findall(r'data-item="([^"]+)"', html(path)):
        assert re.fullmatch(r"/[a-z]+/[a-z-]+/", href), href


@pytest.mark.parametrize("path", PAGES)
def test_a_page_ends_in_two_short_lines(site: str, browser: Browser, path: str) -> None:
    # The same words end every product page, so they take half a phone's screen at most.
    page = browser.new_page(viewport={"width": 375, "height": 900})
    page.goto(site + path)
    high = page.locator(".foundations .panel").bounding_box()
    page.close()
    assert high and high["height"] <= 450


FOLDED = [
    "/plan/budgets/",
    "/plan/notes/",
    "/read/goals/",
    "/read/guides/",
    "/read/catalog/",
    "/read/data-apps/",
]


@pytest.mark.parametrize("path", FOLDED)
def test_a_result_stands_above_its_folded_file(
    site: str, browser: Browser, path: str
) -> None:
    page = browser.new_page(viewport={"width": 1280, "height": 900})
    page.goto(site + path)
    files = page.locator("details.behind")
    assert files.count() >= 2
    assert not files.locator("pre:visible").count()
    first = files.first
    first.locator("summary").focus()
    page.keyboard.press("Enter")
    assert first.locator("pre").first.is_visible()
    page.close()
