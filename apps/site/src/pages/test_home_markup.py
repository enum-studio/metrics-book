"""Check the rendered home page's markup after the site build.

The tabs' captions, the licence links in the open-source section and the
switch that keeps the project's own repository unlinked until it is public.
"""

import re
from html import unescape
from pathlib import Path

import pytest

SITE = Path(__file__).parents[2]
HTML = (SITE / "dist/index.html").read_text()
MISSING = (SITE / "dist/404.html").read_text()
SOURCE = (SITE / "src/links.ts").read_text()
LINKS = dict(re.findall(r'(\w+):\s*"([^"]+)"', SOURCE))
[GITHUB] = re.findall(r'export const GITHUB = "([^"]+)"', SOURCE)
[PUBLIC] = re.findall(r"export const REPOSITORY_PUBLIC = (true|false);", SOURCE)


def text(html: str) -> str:
    return " ".join(unescape(re.sub(r"<[^>]+>", "", html)).split())


def tab_roots() -> list[str]:
    # Each tab group is the markup from a data-tabs element to its section's end.
    parts = re.split(r"<[a-z]+\b[^>]*\sdata-tabs[\s>]", HTML)[1:]
    return [part.split("</section>")[0] for part in parts]


def test_each_tab_group_has_one_caption_outside_its_tabs() -> None:
    roots = tab_roots()
    assert len(roots) == 3
    captioned = 0
    for root in roots:
        captions = re.findall(r"<[a-z]+\b[^>]*\sdata-caption[\s>=][^>]*>", root)
        assert len(captions) <= 1
        for tag in captions:
            assert 'role="tab"' not in tag
            captioned += 1
    assert captioned == 2


@pytest.mark.parametrize(
    ("tool", "key", "licence"),
    [
        ("dlt", "dltLicence", "Apache-2.0"),
        ("dbt Core", "dbtLicence", "Apache-2.0"),
        ("DuckDB", "duckdbLicence", "MIT"),
        ("anfra", "anfraLicence", "Apache-2.0"),
        ("Cerbos", "cerbosLicence", "Apache-2.0"),
    ],
)
def test_licence_links_go_to_each_licence(tool: str, key: str, licence: str) -> None:
    oss = HTML.split('id="oss"')[1].split("</section>")[0]
    rows = {
        # The name as read out: its logo or letter tile is aria-hidden.
        text(
            re.sub(
                r'<span[^>]*aria-hidden="true"[^>]*>.*?</span>', "", name, flags=re.S
            )
        ): row
        for row, name in re.findall(
            r'(<div class="line".*?<a class="name"[^>]*>(.*?)</a>.*?</span>)',
            oss,
            re.S,
        )
    }
    assert len(rows) == 5
    links = re.findall(
        r'<span class="by"[^>]*>.*?<a href="([^"]+)"[^>]*>([^<]+)</a>', rows[tool], re.S
    )
    assert links == [(LINKS[key], licence)]


@pytest.mark.parametrize("page", ["index", "404"])
def test_repository_is_linked_only_once_public(page: str) -> None:
    html = HTML if page == "index" else MISSING
    linked = f'href="{GITHUB}' in html
    assert linked == (PUBLIC == "true")


def test_closing_panel_offers_the_docs_while_the_repository_is_private() -> None:
    panel = HTML.split('id="final-h"')[1].split("</section>")[0]
    if PUBLIC == "true":
        assert "See the code on GitHub" in text(panel)
    else:
        assert re.search(r'href="/docs/"[^>]*>Read the docs</a>', panel)
        assert "GitHub" not in text(panel)
