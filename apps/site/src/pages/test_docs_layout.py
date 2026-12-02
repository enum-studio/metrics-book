"""Check the docs' own layout as the site build copies them to dist/docs/.

Every page opens with its title and description, the front page opens with
the ways in, and no page offers to edit itself in the repository while
src/links.ts says the repository is private.
"""

import re
from pathlib import Path

SITE = Path(__file__).parents[2]
DOCS = SITE / "dist/docs"
PAGES = sorted(DOCS.rglob("*.html"))
CONTENT = SITE.parent / "docs/src/content/docs"
SOURCE = (SITE / "src/links.ts").read_text()
[PUBLIC] = re.findall(r"export const REPOSITORY_PUBLIC = (true|false);", SOURCE)
# Starlight's edit link, by its words and by where it points.
EDIT_LINK = re.compile(r"Edit page|/edit/main/apps/docs/")
# The docs' own pages, not Starlight's 404 or a released version's archive.
OWN_PAGES = [
    DOCS / page.relative_to(CONTENT).with_suffix("") / "index.html"
    if page.stem != "index"
    else DOCS / page.parent.relative_to(CONTENT) / "index.html"
    for page in sorted(CONTENT.rglob("*.md*"))
]


def test_every_docs_page_was_built() -> None:
    missing = [page for page in OWN_PAGES if not page.exists()]
    assert missing == []


def test_no_page_offers_an_edit_link_while_the_repository_is_private() -> None:
    edits = [page for page in PAGES if EDIT_LINK.search(page.read_text())]
    if PUBLIC == "true":
        assert edits != []
    else:
        assert edits == []


def test_every_page_opens_with_its_title_in_the_page_head() -> None:
    for page in OWN_PAGES:
        html = page.read_text()
        assert re.search(r'class="page-head[^"]*"[^>]*>\s*<h1 id="_top"', html), page


def test_the_front_page_opens_with_the_ways_in() -> None:
    html = (DOCS / "index.html").read_text()
    assert 'class="page-head home' in html
    for way in (
        "Quickstart",
        "Set up Metrics Book",
        "Metrics Book for agents",
        "Metrics Book for readers",
        "Do the common jobs",
    ):
        assert f">{way}<" in html, way
    # The front page is no Starlight splash: the sidebar stays.
    assert "data-has-sidebar" in html
    assert "data-has-hero" not in html


def test_code_blocks_take_their_colours_from_the_tokens() -> None:
    tokens = (SITE.parent.parent / "packages/tokens/tokens.css").read_text()
    [light_accent] = re.findall(r"^\s*--accent:\s*(#[0-9a-f]{6});", tokens, re.M)[:1]
    html = (DOCS / "guides/service-accounts/index.html").read_text()
    assert f":{light_accent.upper()}" in html.upper()
