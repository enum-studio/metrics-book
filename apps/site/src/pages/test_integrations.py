"""Check /integrations/ after pnpm --filter @metrics-book/site build.

src/data/integrations.json is written from the pinned dlt, so a dlt upgrade
fails here until scripts/integrations.py runs again. The page renders every
entry in that file and every warehouse and project in src/lib/stack.ts,
credits each of dlt's to dlt and links it to dlt's page, gives dlt's
destinations no Metrics Book status and tells syncs apart from them, keeps the
warehouses' real status and links the repository nowhere while it is
private. In a browser at 375 wide nothing scrolls sideways, no control in the
page is under 44px tall or nearer than 8px to the next, no text is under 12px,
and the filter works from the keyboard.
"""

import json
import re
import tomllib
from collections.abc import Iterator
from html import unescape
from itertools import chain, pairwise
from pathlib import Path

import pytest
from playwright.sync_api import Browser, Page

ROOT = Path(__file__).resolve().parents[4]
SITE = ROOT / "apps/site"
DIST = SITE / "dist"
DATA = json.loads((SITE / "src/data/integrations.json").read_text())
SOURCE = (SITE / "src/links.ts").read_text()
[PUBLIC] = re.findall(r"export const REPOSITORY_PUBLIC = (true|false);", SOURCE)
STACK = (SITE / "src/lib/stack.ts").read_text()
WAREHOUSES = dict(re.findall(r'type: "(\w+)",\s*name: "([^"]+)"', STACK))
TOOLS = dict(re.findall(r'name: "([^"]+)",\s*repo: "([^"]+)"', STACK))
VIA_DLT = "via dlt"


def page_html() -> str:
    page = DIST / "integrations/index.html"
    assert page.is_file(), (
        "build the site first: pnpm --filter @metrics-book/site build"
    )
    return page.read_text()


def text(html: str) -> str:
    html = re.sub(r"<(script|style)\b.*?</\1>", "", html, flags=re.S)
    return " ".join(unescape(re.sub(r"<[^>]+>", "", html)).split())


def cards(html: str, group: str) -> list[str]:
    return re.findall(rf'<li\b[^>]*data-card="{group}"[^>]*>.*?</li>', html, re.S)


def card_for(html: str, group: str, href: str) -> str:
    link = f'class="name" href="{href}"'
    found = [card for card in cards(html, group) if link in card]
    assert len(found) == 1, f"{group}: one card links {href}, found {len(found)}"
    return found[0]


def statuses(card: str) -> list[str]:
    found = re.findall(r'<span class="(?:tag|waiting)"[^>]*>(.*?)</span>', card, re.S)
    return [text(tag) for tag in found]


def status(card: str) -> str:
    [tag] = statuses(card)
    return tag


def section(html: str, anchor: str) -> str:
    return html.split(f'id="{anchor}"')[1].split("</section>")[0]


@pytest.mark.parametrize(
    "pyproject", ["apps/cli/pyproject.toml", "stack/runner/pyproject.toml"]
)
def test_the_file_is_from_the_pinned_dlt(pyproject: str) -> None:
    project = tomllib.loads((ROOT / pyproject).read_text())["project"]
    pins = {
        found[1]
        for requirement in chain(
            project["dependencies"], *project.get("optional-dependencies", {}).values()
        )
        if (found := re.fullmatch(r"dlt(?:\[[^\]]*\])?==(\S+)", requirement))
    }
    assert pins == {DATA["dlt"]["version"]}, (
        f"{pyproject} pins dlt {pins} and integrations.json was written from "
        f"{DATA['dlt']['version']}: run uv run python apps/site/scripts/integrations.py"
    )
    assert DATA["dlt"]["source"].endswith(f"/tree/{DATA['dlt']['version']}")
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", DATA["dlt"]["read"])


def test_every_dlt_source_is_credited_and_linked_to_dlt() -> None:
    html = page_html()
    sources = DATA["dlt"]["sources"]
    assert len(sources) >= 30
    assert {"rest_api", "sql_database", "filesystem"} <= {
        source["id"] for source in sources
    }
    assert len(cards(html, "sources")) == len(sources)
    for source in sources:
        assert source["href"].startswith(
            ("https://dlthub.com/docs/", "https://github.com/dlt-hub/")
        )
        card = card_for(html, "sources", source["href"])
        assert source["name"] in text(card) and source["line"] in text(card)
        assert status(card) == VIA_DLT


def test_dlt_destinations_carry_no_metrics_book_status() -> None:
    html = page_html()
    destinations = DATA["dlt"]["destinations"]
    assert len(cards(html, "destinations")) == len(destinations) > 0
    for destination in destinations:
        assert destination["href"].startswith("https://dlthub.com/docs/")
        card = card_for(html, "destinations", destination["href"])
        assert destination["name"] in text(card)
        assert statuses(card) == [], destination["id"]
        assert "dlt destination" in text(card)
    words = text(section(html, "destinations"))
    assert "Where dlt writes" in words
    # Three are also Metrics Book warehouses; the group says so and links there.
    assert "are also the warehouses above" in words
    assert 'href="#warehouses"' in section(html, "destinations")
    for name in WAREHOUSES.values():
        assert name in words.split("are also the")[0], name
    # A sync is an HTTPS upsert adapter to one tool's API, never a dlt
    # destination (docs/decisions/reverse_etl.md), and none ships yet.
    assert "as idempotent upserts over HTTPS, through a reviewed adapter" in words
    assert "None ships yet." in words
    page = text(html)
    for wrong in ("once an adapter is added", "still to come"):
        assert wrong not in page, wrong
    adapters = (ROOT / "apps/cli/src/metrics_book/project/sync_adapters.py").read_text()
    assert re.search(r"^ADAPTERS[^=]*=\s*\(\)\s*$", adapters, re.M), (
        "an adapter ships now: name it on the page instead of 'None ships yet.'"
    )


def test_warehouses_keep_their_real_status() -> None:
    html = page_html()
    decisions = (ROOT / "docs/decisions/warehouses.md").read_text()
    expected = {"duckdb": "Supported"}
    for name in ("bigquery", "snowflake"):
        recorded = f"## Real account run: {name}" in decisions
        expected[name] = "Supported" if recorded else "Planned"
    rendered = cards(html, "warehouses")
    assert len(rendered) == len(WAREHOUSES) == 3
    by_name = {name: kind for kind, name in WAREHOUSES.items()}
    for card in rendered:
        name = re.search(r'class="name"[^>]*>(.*?)<span', card, re.S)
        assert name
        kind = by_name[text(name[1])]
        assert status(card) == expected[kind], kind
        if expected[kind] != "Supported":
            assert 'class="tag' not in card


def test_the_page_renders_every_agent_way_out_and_project() -> None:
    html = page_html()
    ours = DATA["ours"]
    rendered = cards(html, "agents")
    items = ours["agents"] + ours["ways_out"]
    assert len(rendered) == len(items)
    words = " ".join(text(card) for card in rendered)
    for item in items:
        assert item["name"] in words and item["line"] in words, item["id"]
    projects = cards(html, "built-on")
    assert len(projects) == len(TOOLS) == 5
    for name, repo in TOOLS.items():
        card = card_for(html, "built-on", f"https://github.com/{repo}")
        assert name in text(card)
        assert re.search(r'href="https://github.com/[^"]+/LICENSE[^"]*"', card)


def test_every_link_name_is_told_apart() -> None:
    html = page_html()
    names = [
        text(name) for name in re.findall(r'<a class="name"[^>]*>(.*?)</a>', html, re.S)
    ]
    assert len(names) == len(set(names)), sorted(
        name for name in names if names.count(name) > 1
    )
    assert "DuckDB, warehouse" in names and "DuckDB, dlt destination" in names


def test_docs_links_of_ours_are_site_links() -> None:
    # links.test.ts proves each LINKS docs page exists; these must be among them.
    links = set(re.findall(r':\s*"(/docs/[^"]+)"', SOURCE))
    for item in DATA["ours"]["agents"] + DATA["ours"]["ways_out"]:
        if item["href"].startswith("/docs/"):
            assert item["href"] in links, item["id"]


def test_the_first_state_needs_no_script() -> None:
    html = page_html()
    total = (
        len(DATA["dlt"]["sources"])
        + len(DATA["dlt"]["destinations"])
        + len(WAREHOUSES)
        + len(DATA["ours"]["agents"])
        + len(DATA["ours"]["ways_out"])
        + len(TOOLS)
    )
    count = re.search(r"data-count[^>]*>([^<]*)<", html)
    assert count and count[1] == f"{total} integrations"
    nav = html.split('aria-label="Integration groups"')[1].split("</nav>")[0]
    assert "aria-current" not in nav, "the script alone marks the chosen chip"


def test_dlthub_context_names_the_skills_a_project_installs() -> None:
    """The panel says mb skills sync installs dltHub's own pipeline skills:
    skills.lock.yml must pin dltHub's REST API and SQL toolkits for a
    project's pipelines area, and the panel links dltHub Context."""
    lock = (ROOT / "skills.lock.yml").read_text()
    workbench = lock.split("repo: dlt-hub/dlthub-ai-workbench")[1].split("- repo:")[0]
    for toolkit in ("rest-api-pipeline", "sql-database-pipeline"):
        assert f"workbench/{toolkit}/skills/" in workbench, toolkit
    assert set(re.findall(r"area: (\w+)", workbench)) == {"pipelines"}
    html = page_html()
    panel = html.split("data-context")[1].split("</aside>")[0]
    assert re.search(r"<code[^>]*>mb skills sync</code>", panel)
    assert 'href="https://dlthub.com/context"' in panel
    assert "by dltHub's count" in text(panel)
    # Before the first category, so it leads the list of sources.
    sources = section(html, "sources")
    assert sources.index("data-context") < sources.index("data-block")
    empty = html.split("data-empty")[1].split("</p>")[0]
    assert 'href="https://dlthub.com/context"' in empty


def test_no_repository_link_while_private() -> None:
    html = page_html()
    if PUBLIC == "false":
        assert "enum-studio/metrics-book" not in html
        assert "enum-studio/metrics-book" not in json.dumps(DATA)


def test_links_go_somewhere_real() -> None:
    html = page_html()
    ids = re.findall(r'\bid="([^"]+)"', html)
    assert len(ids) == len(set(ids))
    for href in re.findall(r'href="([^"]+)"', html):
        if href.startswith("#"):
            assert href[1:] in ids, href
        elif href.startswith("/") and not href.startswith("/_astro/"):
            page, _, anchor = href.partition("#")
            target = (
                DIST / page.lstrip("/") / "index.html"
                if page.endswith("/")
                else DIST / page.lstrip("/")
            )
            assert target.exists(), href
            if anchor:
                assert f'id="{anchor}"' in target.read_text(), href


def test_search_and_filters_are_labelled_and_work_without_javascript() -> None:
    html = page_html()
    assert re.search(
        r'<label for="integration-search"[^>]*>Search integrations</label>', html
    )
    assert re.search(r'<input id="integration-search"[^>]* type="search"', html)
    assert '<form role="search"' in html
    nav = html.split('aria-label="Integration groups"')[1].split("</nav>")[0]
    chips = re.findall(r'<a class="chip" href="#([^"]+)" data-filter="([^"]+)"', nav)
    assert [target for target, _ in chips] == [
        "integrations",
        "sources",
        "warehouses",
        "agents",
        "destinations",
        "built-on",
    ]
    for target, _ in chips:
        assert f'id="{target}"' in html


def test_headings_go_in_order() -> None:
    levels = [
        int(level)
        for level in re.findall(
            r"<h([1-6])\b", page_html().split("<main")[1].split("</main>")[0]
        )
    ]
    assert levels[0] == 1 and levels.count(1) == 1
    for before, after in pairwise(levels):
        assert after <= before + 1, levels


# The site and browser fixtures are the shared ones in conftest.py.


@pytest.fixture
def phone(browser: Browser, site: str) -> Iterator[Page]:
    with browser.new_context(
        base_url=site, viewport={"width": 375, "height": 812}, has_touch=True
    ) as context:
        page = context.new_page()
        page.goto("/integrations/")
        yield page


# Every visible control in <main>, with its box; a link inside running text is
# exempt only when the paragraph wraps it, as on the rest of the site.
CONTROLS = """() => [...document.querySelectorAll(
    'main a, main button, main input, main summary')]
  .filter((el) => el.checkVisibility() && !el.closest('[hidden]'))
  .map((el) => {
    // A card's name link reaches over the whole card, so the card is its target.
    const target = el.classList.contains('name') ? el.closest('li') : el;
    const box = target.getBoundingClientRect();
    const name = el.textContent || el.getAttribute('aria-label') || el.id;
    return { name: name.trim().slice(0, 60), height: box.height,
             inline: !!el.closest("p.lede") };
  })"""


def test_nothing_is_small_or_sideways_at_375(phone: Page) -> None:
    assert phone.evaluate("document.documentElement.scrollWidth") <= 375
    controls = phone.evaluate(CONTROLS)
    assert len(controls) > 60
    small = [c for c in controls if not c["inline"] and c["height"] < 44]
    assert not small, small[:5]
    tiny_text = phone.evaluate(
        """() => [...document.querySelectorAll('main *')]
          .filter((el) => el.checkVisibility() && [...el.childNodes]
            .some((n) => n.nodeType === 3 && n.textContent.trim()))
          .map((el) => [el.textContent.trim().slice(0, 40),
            parseFloat(getComputedStyle(el).fontSize)])
          .filter(([, size]) => size < 12)"""
    )
    assert not tiny_text, tiny_text[:5]


def test_controls_keep_8px_apart_at_375(phone: Page) -> None:
    chips = phone.evaluate(
        """() => [...document.querySelectorAll('[data-filter]')].map((el) => {
          const b = el.getBoundingClientRect();
          return [b.left, b.top, b.right, b.bottom]; })"""
    )
    for index, (left, top, right, bottom) in enumerate(chips):
        for other_left, other_top, other_right, other_bottom in chips[index + 1 :]:
            apart = max(
                other_left - right,
                left - other_right,
                other_top - bottom,
                top - other_bottom,
            )
            assert apart >= 8 - 0.5, (left, top, other_left, other_top)


def visible_groups(page: Page) -> list[str]:
    return page.evaluate(
        "() => [...document.querySelectorAll('[data-group]')]"
        ".filter((g) => !g.hidden).map((g) => g.id)"
    )


def test_the_filter_works_from_the_keyboard(phone: Page) -> None:
    assert phone.locator("[data-search]").is_visible()
    phone.locator('[data-filter="warehouses"]').focus()
    phone.keyboard.press("Enter")
    assert visible_groups(phone) == ["warehouses"]
    assert (
        phone.locator('[data-filter="warehouses"]').get_attribute("aria-current")
        == "true"
    )
    assert phone.evaluate("location.hash") == "#warehouses"
    assert (
        phone.locator("[data-count]").text_content()
        == f"{len(WAREHOUSES)} integrations"
    )
    assert phone.locator('[data-filter="all"]').get_attribute("aria-current") is None

    phone.locator('[data-filter="all"]').focus()
    phone.keyboard.press("Enter")
    phone.locator("#integration-search").focus()
    phone.keyboard.type("shopify")
    assert visible_groups(phone) == ["sources"]
    assert phone.locator("[data-card]:visible").count() == 1
    assert phone.locator("[data-count]").text_content() == "1 integration"
    assert not phone.locator("[data-context]").is_visible()

    phone.locator("#integration-search").fill("nothing by this name")
    assert visible_groups(phone) == []
    assert phone.locator("[data-empty]").is_visible()


def test_a_long_category_is_folded_on_a_phone_until_opened(phone: Page) -> None:
    more = phone.locator("[data-more]:visible")
    folded = more.count()
    assert folded > 0
    block = phone.locator("[data-block]", has=phone.locator("[data-more]")).first
    total = block.locator("[data-card]").count()
    assert block.locator("[data-card]:visible").count() == 3
    assert f"Show all {total}" in (more.first.text_content() or "")
    # No card is hidden where no button opens it.
    for other in phone.locator("[data-block]:not([data-folds]):visible").all():
        cards_in = other.locator("[data-card]")
        assert other.locator("[data-card]:visible").count() == cards_in.count()
    more.first.focus()
    phone.keyboard.press("Enter")
    assert block.locator("[data-card]:visible").count() == total
    assert more.count() == folded - 1
    # The keyboard stays where the reader was, on the first card that appeared.
    assert phone.evaluate(
        "document.activeElement.closest('li') ==="
        " document.activeElement.closest('ul').children[3]"
    )


def test_a_group_link_opens_on_its_group(browser: Browser, site: str) -> None:
    with browser.new_context(base_url=site) as context:
        page = context.new_page()
        page.goto("/integrations/#destinations")
        assert visible_groups(page) == ["destinations"]


def test_without_javascript_every_card_shows_and_the_search_hides(
    browser: Browser, site: str
) -> None:
    with browser.new_context(base_url=site, java_script_enabled=False) as context:
        page = context.new_page()
        page.goto("/integrations/")
        assert not page.locator("[data-search]").is_visible()
        assert page.locator("[data-card]:visible").count() == len(
            re.findall(r"<li\b[^>]*data-card=", page_html())
        )
        assert page.locator("[data-card]").count() > 70
