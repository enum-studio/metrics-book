"""Hold every page of the site to the checks, after the site build.

The browser checks name their pages by hand. So a page added under
src/pages fails here until the phone checks (test_phone.py) and the theme
checks (test_theme.py) list it and the header links it.
"""

import ast
import re
from pathlib import Path

SITE = Path(__file__).parents[2]
PAGES_DIR = SITE / "src/pages"
HOME = (SITE / "dist/index.html").read_text()


def listed(test_file: str) -> set[str]:
    """The paths a test file's PAGES list names, read without importing it."""
    tree = ast.parse((PAGES_DIR / test_file).read_text())
    for node in tree.body:
        names = [t.id for t in getattr(node, "targets", []) if isinstance(t, ast.Name)]
        if isinstance(node, ast.Assign) and "PAGES" in names:
            return set(ast.literal_eval(node.value))
    raise AssertionError(f"{test_file} has no PAGES list")


def page_path(page: Path) -> str:
    """A page's path from its file: index.astro is /, x.astro and x/index.astro
    are /x/, and x/y.astro is /x/y/."""
    parts = list(page.relative_to(PAGES_DIR).with_suffix("").parts)
    if parts[-1] == "index":
        parts.pop()
    return "/" + "".join(f"{part}/" for part in parts)


def site_pages() -> set[str]:
    """Each page's path, from every .astro file under src/pages but the 404."""
    pages = PAGES_DIR.rglob("*.astro")
    return {page_path(page) for page in pages if page.stem != "404"}


def header_links() -> set[str]:
    [header] = re.findall(r"<header\b.*?</header>", HOME, flags=re.S)
    return set(re.findall(r'href="(/[^"#]*)"', header))


def test_the_site_has_pages() -> None:
    assert {"/", "/build/", "/govern/", "/plan/", "/plan/budgets/"} <= site_pages()


def test_a_page_in_a_folder_has_the_folders_path() -> None:
    assert page_path(PAGES_DIR / "index.astro") == "/"
    assert page_path(PAGES_DIR / "build.astro") == "/build/"
    assert page_path(PAGES_DIR / "build/index.astro") == "/build/"
    assert page_path(PAGES_DIR / "build/checks.astro") == "/build/checks/"


def test_the_phone_checks_list_every_page() -> None:
    assert site_pages() - listed("test_phone.py") == set()


def test_the_theme_checks_list_every_page() -> None:
    assert site_pages() - listed("test_theme.py") == set()


def test_the_header_links_every_page() -> None:
    assert site_pages() - {"/"} - header_links() == set()
