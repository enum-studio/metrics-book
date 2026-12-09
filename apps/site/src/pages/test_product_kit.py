"""Check the shared product parts on every product page, after the site build.

A product page ends the same way: WorksWith, then SecurityGrid, then the
questions. WorksWith shows names only, from its own list. SecurityGrid has
the same six tiles everywhere, each a link. FeatureRows put words and visual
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
NAMES = set(re.findall(r'^\s+"?([\w ]+?)"?: "', WORKS_WITH, flags=re.M))

# Every product page: a group page or an item page.
PAGES = [
    "/build/",
    "/read/",
    "/read/dashboards/",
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
    "/ask/apps/",
    "/ask/frontend/",
    "/ask/syncs/",
]
SECURITY = [
    "Your server",
    "Cerbos on every request",
    "Audit log",
    "Masking",
    "Signed-in sessions",
    "Reviewed changes",
]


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
    section = html(path).split('id="works-with"')[1].split("</section>")[0]
    assert "<img" not in section


@pytest.mark.parametrize("path", PAGES)
def test_security_grid_has_its_six_linked_tiles(path: str) -> None:
    grid = html(path).split('id="security"')[1].split("</section>")[0]
    tile = r'<a class="panel tile[^"]*" href="(/[^"]*)"[^>]*>.*?<b[^>]*>([^<]+)</b>'
    titles = re.findall(tile, grid, flags=re.S)
    assert [title for _, title in titles] == SECURITY
    assert all(href.startswith(("/govern/", "/build/")) for href, _ in titles)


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


WORKS_WITH_ROWS = """() => {
  const rows = {};
  for (const tile of document.querySelectorAll("#works-with li")) {
    const top = Math.round(tile.getBoundingClientRect().top);
    rows[top] = (rows[top] || 0) + 1;
  }
  return Object.values(rows);
}"""


@pytest.mark.parametrize("path", PAGES)
def test_works_with_leaves_no_tile_alone(
    site: str, browser: Browser, path: str
) -> None:
    for width in (1280, 768, 375):
        page = browser.new_page(viewport={"width": width, "height": 900})
        page.goto(site + path)
        rows = page.evaluate(WORKS_WITH_ROWS)
        page.close()
        lone = len(rows) > 1 and rows[-1] == 1 and max(rows) > 1
        assert not lone, (width, rows)
