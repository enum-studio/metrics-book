"""Check the docs as the site build copies them to dist/docs/.

Every docs page wears the site's own header and footer, and no docs page
links the project's repository while src/links.ts says it is private: not
the header, not Starlight's GitHub icon or edit link, not the pages' text.
"""

import re
from pathlib import Path

SITE = Path(__file__).parents[2]
DOCS = SITE / "dist/docs"
PAGES = sorted(DOCS.rglob("*.html"))
SOURCE = (SITE / "src/links.ts").read_text()
[GITHUB] = re.findall(r'export const GITHUB = "([^"]+)"', SOURCE)
[PUBLIC] = re.findall(r"export const REPOSITORY_PUBLIC = (true|false);", SOURCE)
# The repository itself or anything under it, not a sibling such as
# metrics-book-jobs.
REPOSITORY_HREF = re.compile(rf"""href=["']?{re.escape(GITHUB)}(?:[/.#?"'\s>]|$)""")


def test_the_build_copied_every_docs_page() -> None:
    assert len(PAGES) > 40
    assert DOCS / "index.html" in PAGES


def test_every_docs_page_wears_the_site_header_and_footer() -> None:
    for page in PAGES:
        html = page.read_text()
        assert "data-menus" in html, page
        assert 'aria-label="Footer"' in html, page


def test_docs_link_the_repository_only_once_it_is_public() -> None:
    linked = [page for page in PAGES if REPOSITORY_HREF.search(page.read_text())]
    if PUBLIC == "true":
        # The header's Resources menu links it from every page.
        assert linked == PAGES
    else:
        assert linked == []
