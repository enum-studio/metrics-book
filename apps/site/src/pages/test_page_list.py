"""Hold every page of the site to the checks, after the site build.

The browser checks name their pages by hand. So a page added under
src/pages fails here until the phone checks (test_phone.py) and the theme
checks (test_theme.py) list it and the header links it.

robots.txt, sitemap.xml and llms.txt are written from the built pages
(scripts/page-files.mjs), so search engines and assistants find each one.
A comparison or a blog post is a file in src/content/, drawn by the [slug]
page of its folder. The header links every comparison, and /blog/ every post.
The footer links /privacy/, as readers expect.
Without a post there is no /blog/, and nothing links it.
A month of news is a file in src/content/news. The header links /news/, and that
page every month.
A post or a term scheduled for later is on no page yet, but the browser checks
list it already: they open the site of the last scheduled day.
A glossary term is one too. All terms share one page, so the browser checks name
a few: one with a sum, one with a table in its text and one with a command.
"""

import ast
import re
from pathlib import Path

import yaml
from editions_support import DIST, SITE, is_live

PAGES_DIR = SITE / "src/pages"
CONTENT = SITE / "src/content"
HOME = (DIST / "index.html").read_text()
ORIGIN = "https://metricsbook.io"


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


def written_pages(folder: str, *, coming: bool = False) -> set[str]:
    """The path of each comparison, post, term or month that is live, from its
    file in src/content, and with `coming` of each scheduled one too."""
    if folder == "news":
        return {f"/news/{page.stem}/" for page in (CONTENT / "news").glob("*.yml")}
    return {
        f"/{folder}/{page.stem}/"
        for page in (CONTENT / folder).glob("*.mdx")
        if coming or is_live(page)
    }


def site_pages(*, coming: bool = False) -> set[str]:
    """Each page's path, from every .astro file under src/pages but the 404,
    with the files of src/content in place of each folder's [slug] page."""
    pages = {page for page in PAGES_DIR.rglob("*.astro") if page.stem != "404"}
    slugs = {page for page in pages if page.stem == "[slug]"}
    front = PAGES_DIR / "blog/[...front].astro"
    pages.remove(front)
    paths = {page_path(page) for page in pages - slugs}
    if written_pages("blog", coming=coming):
        paths.add("/blog/")
    return paths.union(
        *(written_pages(page.parent.name, coming=coming) for page in slugs)
    )


def header_links() -> set[str]:
    [header] = re.findall(r"<header\b.*?</header>", HOME, flags=re.S)
    return set(re.findall(r'href="(/[^"#]*)"', header))


def test_the_site_has_pages() -> None:
    assert {"/", "/build/", "/govern/", "/plan/", "/plan/budgets/"} <= site_pages()
    assert written_pages("compare") and written_pages("glossary")
    written = map(written_pages, ("compare", "blog", "glossary"))
    assert set().union(*written) <= site_pages()


def test_a_page_in_a_folder_has_the_folders_path() -> None:
    assert page_path(PAGES_DIR / "index.astro") == "/"
    assert page_path(PAGES_DIR / "build.astro") == "/build/"
    assert page_path(PAGES_DIR / "build/index.astro") == "/build/"
    assert page_path(PAGES_DIR / "build/checks.astro") == "/build/checks/"


def test_the_phone_checks_list_every_page() -> None:
    names = listed("test_phone.py")
    terms = written_pages("glossary", coming=True)
    assert site_pages(coming=True) - terms - names == set()
    assert len(names & written_pages("glossary")) >= 3


def test_the_theme_checks_list_every_page() -> None:
    names = listed("test_theme.py")
    terms = written_pages("glossary", coming=True)
    assert site_pages(coming=True) - terms - names == set()
    assert len(names & written_pages("glossary")) >= 3


def test_the_header_links_every_page_but_posts_terms_and_privacy() -> None:
    [footer] = re.findall(r"<footer\b.*?</footer>", HOME, flags=re.S)
    assert 'href="/privacy/"' in footer
    listed_elsewhere = set().union(*map(written_pages, ("blog", "glossary", "news")))
    listed_elsewhere.add("/privacy/")
    assert site_pages() - {"/"} - listed_elsewhere - header_links() == set()


def test_the_blog_links_every_post() -> None:
    """Without a post there is no blog: no page, and no link in the header."""
    front, posts = DIST / "blog/index.html", written_pages("blog")
    assert front.exists() == bool(posts) == ("/blog/" in header_links())
    blog = front.read_text() if posts else ""
    assert posts - set(re.findall(r'href="([^"]+)"', blog)) == set()


def test_the_glossary_links_every_term() -> None:
    glossary = (DIST / "glossary/index.html").read_text()
    links = set(re.findall(r'href="([^"]+)"', glossary))
    assert written_pages("glossary") - links == set()


def test_the_news_links_every_month_and_names_only_releases_that_are_out() -> None:
    news = (DIST / "news/index.html").read_text()
    assert written_pages("news") - set(re.findall(r'href="([^"]+)"', news)) == set()
    changelog = SITE.parent / "docs/src/content/docs/changelog.md"
    out = set(re.findall(r"^## (\S+) \(", changelog.read_text(), re.M))
    for file in (CONTENT / "news").glob("*.yml"):
        month = yaml.safe_load(file.read_text())
        items = [*month["features"], *month["more"]]
        items += month.get("upgrade", {}).get("items", [])
        assert {item["release"] for item in items} <= out, file.name


def built(path: str) -> Path:
    """The built file an address of the site opens."""
    file = DIST / path.lstrip("/")
    return file / "index.html" if path.endswith("/") else file


def test_the_sitemap_lists_every_page_once() -> None:
    addresses = re.findall(r"<loc>([^<]+)</loc>", (DIST / "sitemap.xml").read_text())
    assert sorted(addresses) == sorted(ORIGIN + path for path in site_pages())


def test_robots_lets_every_crawler_in_and_names_both_sitemaps() -> None:
    lines = (DIST / "robots.txt").read_text().splitlines()
    assert "User-agent: *" in lines
    assert not [line for line in lines if line.startswith("Disallow")]
    sitemaps = [line.split()[1] for line in lines if line.startswith("Sitemap:")]
    assert sitemaps == [f"{ORIGIN}/sitemap.xml", f"{ORIGIN}/docs/sitemap-index.xml"]
    for address in sitemaps:
        assert built(address.removeprefix(ORIGIN)).is_file(), address


def test_llms_txt_lists_every_page_and_links_only_pages_that_exist() -> None:
    index = (DIST / "llms.txt").read_text()
    assert index.startswith("# Metrics Book\n\n> ")
    links = re.findall(rf"\]\({re.escape(ORIGIN)}(/[^)]*)\)", index)
    assert len(links) == len(set(links))
    assert set(links) >= site_pages() - {"/"}
    for path in links:
        assert built(path).is_file(), path
    # A title or description that kept its HTML would show as one of these.
    assert not re.search(r"&\w+;|&#|<", index)
