"""Every internal link in the built site and docs reaches a page and anchor.

A link written as [text]({expression}) in MDX is not evaluated: the
expression lands in the href as text. This walks every built page, so that
and any other broken internal link or anchor fails here. The pages are those of
the last scheduled day, so a page to come is held to it before its day.
"""

from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlparse

from editions_support import DIST, last_pages, on_last_day

PAGES = last_pages()
SKIP = ("mailto:", "tel:", "data:", "javascript:")


class Page(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[str] = []
        self.ids: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        found = dict(attrs)
        if found.get("id"):
            self.ids.add(found["id"] or "")
        if tag == "a" and found.get("name"):
            self.ids.add(found["name"] or "")
        hint = tag == "link" and found.get("rel") in ("preconnect", "dns-prefetch")
        for key in ("href", "src"):
            value = found.get(key)
            if value and not hint:
                self.links.append(value)


def parse(page: Path) -> Page:
    parsed = Page()
    parsed.feed(page.read_text(encoding="utf-8"))
    return parsed


PARSED = {page: parse(file) for page, file in PAGES.items()}


def target(page: Path, link: str) -> tuple[Path | None, str]:
    url = urlparse(link)
    if url.scheme or url.netloc:
        return None, ""
    if not url.path:
        return page, unquote(url.fragment)
    base = DIST if url.path.startswith("/") else page.parent
    path = (base / unquote(url.path).lstrip("/")).resolve()
    if on_last_day(path).is_dir() or url.path.endswith("/"):
        path = path / "index.html"
    elif not on_last_day(path).exists() and path.with_suffix(".html").exists():
        path = path.with_suffix(".html")
    return path, unquote(url.fragment)


def test_the_build_has_the_site_and_the_docs() -> None:
    assert DIST / "index.html" in PAGES
    assert DIST / "docs/index.html" in PAGES


def test_every_internal_link_reaches_a_page_and_anchor() -> None:
    broken = []
    for page, parsed in PARSED.items():
        for link in parsed.links:
            if link.startswith(SKIP):
                continue
            path, fragment = target(page, link)
            if path is None:
                continue
            where = f"{page.relative_to(DIST)} -> {link}"
            if not on_last_day(path).exists():
                broken.append(f"missing {where}")
            elif fragment and path in PARSED and fragment not in PARSED[path].ids:
                broken.append(f"no anchor {where}")
    assert broken == []
