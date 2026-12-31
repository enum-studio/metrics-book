"""Hold the built site to what search engines read, so none of it comes undone:
compression and one address for each page (nginx.conf), schema.org data that
parses, a title and one h1 of each page's own, sitemap dates that are real, the
blog's feed and the shared pictures. The pages are those of the last scheduled
day, so a page to come is held to it before its day. The feed and the sitemap
are today's.

The released docs under /docs/<version>/ were built by their release, so they
are left out.
"""

import json
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path

from editions_support import DIST, SITE, is_live, last_pages, on_last_day

NGINX = (SITE / "nginx.conf").read_text()
ORIGIN = "https://metricsbook.io"
VERSIONS = json.loads((SITE / "docs-versions.json").read_text())
RELEASED = tuple(f"docs/{release['version']}/" for release in VERSIONS)
ATOM = "{http://www.w3.org/2005/Atom}"


class Head(HTMLParser):
    """A page's title, h1 count, meta tags and JSON-LD, as a parser reads them:
    a "<h1>" inside a script or an attribute is no heading."""

    def __init__(self, html: str) -> None:
        super().__init__()
        self.title = ""
        self.h1 = 0
        self.meta: dict[str, str] = {}
        self.data: list[str] = []
        self.inside: str | None = None
        self.feed(html)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {name: value or "" for name, value in attrs}
        if tag == "h1":
            self.h1 += 1
        elif tag == "meta":
            key = values.get("property") or values.get("name", "")
            self.meta[key] = values.get("content", "")
        elif tag == "title" and not self.title:
            self.inside = "title"
        elif tag == "script" and values.get("type") == "application/ld+json":
            self.inside = "data"
            self.data.append("")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("title", "script"):
            self.inside = None

    def handle_data(self, data: str) -> None:
        if self.inside == "title":
            self.title += data
        elif self.inside == "data":
            self.data[-1] += data


def address(file: Path) -> str:
    return "/" + file.relative_to(DIST).as_posix().removesuffix("index.html")


PAGES = {
    address(page): Head(file.read_text())
    for page, file in last_pages().items()
    if page.name == "index.html"
    and not page.relative_to(DIST).as_posix().startswith(RELEASED)
}


def types(page: Head) -> set[str]:
    """The kinds of thing a page's JSON-LD names. It raises on data that does
    not parse."""
    found = set()
    for text in page.data:
        data = json.loads(text)
        assert data["@context"] == "https://schema.org"
        found |= {thing["@type"] for thing in data.get("@graph", [data])}
    return found


def test_nginx_compresses_the_text_it_serves() -> None:
    for line in ("gzip on;", "gzip_vary on;", "gzip_proxied any;"):
        assert line in NGINX
    [kinds] = re.findall(r"gzip_types\s+([^;]+);", NGINX)
    # text/html is compressed whether named or not.
    assert set(kinds.split()) >= {
        "text/plain",
        "text/css",
        "text/markdown",
        "text/xml",
        "application/javascript",
        "application/json",
        "image/svg+xml",
    }
    assert not set(kinds.split()) & {"video/mp4", "image/png", "image/avif"}
    # A type written with its charset is not among gzip_types.
    assert not re.search(r'default_type\s+"[^"]*charset', NGINX)


def place(name: str) -> str:
    """What nginx.conf writes between the braces of one location."""
    [body] = re.findall(
        rf"^    location {re.escape(name)} {{\n(.*?)^    }}", NGINX, re.M | re.S
    )
    return body


def test_a_page_goes_live_from_the_edition_and_every_other_from_today() -> None:
    """The image is not built here, so this holds the lines that the routing of
    scheduled pages stands on: without one of them a page answers 404 on its day."""
    for name in ("/", "@new_folder", "~ ^/(docs/)?_astro/"):
        assert "root $edition;" in place(name), name
    assert "try_files $uri ${uri}index.html @today;" in place("/")
    assert "try_files $uri $uri/ @new_folder;" in place("@today")
    assert "try_files $uri @today_astro;" in place("~ ^/(docs/)?_astro/")
    image = (SITE / "Dockerfile").read_text()
    script = (SITE / "scripts/editions.mjs").read_text()
    for made, name in (("dist", "TODAY"), ("editions", "EDITIONS")):
        [folder] = re.findall(rf'^const {name} = "(.+)";$', script, re.M)
        assert f"COPY --from=build /repo/apps/site/{made} {folder}\n" in image
    assert "editions/editions.conf /etc/nginx/conf.d/editions.conf\n" in image
    assert "\nENV TZ=UTC\n" in image


def test_a_browser_asks_again_for_a_page_and_a_list() -> None:
    """Without this a browser may show last week's blog list for hours."""
    [rule] = re.findall(r'"~(\S+)" no-cache;', NGINX)
    for kind in ("text/html", "text/xml", "text/plain", "text/markdown"):
        assert re.search(rule, kind), kind
    for kind in ("image/webp", "text/css", "video/mp4"):
        assert not re.search(rule, kind), kind
    headers = (SITE / "nginx-headers.inc").read_text()
    assert "\nadd_header Cache-Control $ask_again;\n" in headers


def test_an_index_file_is_sent_to_its_folder_and_never_off_the_site() -> None:
    [written] = re.findall(r'if \(\$request_uri ~ "(.+)"\)', NGINX)
    rule = re.compile(written.replace("\\\\", "\\"), re.ASCII)

    def answer(request: str) -> str | None:
        match = rule.search(request)
        return f"/{match[1]}{match[2] or ''}" if match else None

    assert answer("/index.html") == "/"
    assert answer("/docs/cost/index.html?a=1") == "/docs/cost/?a=1"
    assert answer("//example.com/index.html") == "/example.com/"
    assert answer("/\\example.com/index.html") is None
    assert answer("/docs/cost/") is None
    assert answer("/docs/404.html") is None


def test_every_page_says_what_it_is_in_data_that_parses() -> None:
    for path, page in PAGES.items():
        found = types(page)
        if path == "/":
            assert found >= {"Organization", "WebSite", "SoftwareApplication"}
            continue
        assert "BreadcrumbList" in found, path
        if path.startswith("/docs/"):
            assert "TechArticle" in found, path
        for text in page.data:
            data = json.loads(text)
            if data.get("@type") == "BlogPosting":
                assert data["image"] == page.meta["og:image"], path


def test_every_page_has_a_title_and_one_h1_of_its_own() -> None:
    titles = [page.title for page in PAGES.values()]
    assert sorted({title for title in titles if titles.count(title) > 1}) == []
    for path, page in PAGES.items():
        assert page.h1 == 1, path
        assert not (len(page.title) > 60 and page.title.endswith("| Metrics Book")), (
            path
        )


def test_the_sitemap_dates_posts_only_and_from_the_post() -> None:
    """A date is the post's own. No other page knows when it last changed, and
    the build's time would be false."""
    found = ET.parse(DIST / "sitemap.xml").getroot()
    space = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
    for url in found.iter(f"{space}url"):
        path = (url.findtext(f"{space}loc") or "").removeprefix(ORIGIN)
        dated = url.findtext(f"{space}lastmod")
        post = SITE / "src/content/blog" / f"{path.split('/')[-2]}.mdx"
        if not (path.startswith("/blog/") and post.is_file()):
            assert dated is None, path
            continue
        head = post.read_text().split("---\n", 2)[1]
        days = dict(re.findall(r"^(published|updated): ([\d-]+)", head, re.M))
        assert dated == days.get("updated", days["published"]), path


def test_the_feed_lists_every_live_post_and_the_blog_links_it() -> None:
    channel = ET.parse(DIST / "blog/rss.xml").getroot().find("channel")
    assert channel is not None and channel.find(f"{ATOM}link") is not None
    links = [item.findtext("link", "") for item in channel.iter("item")]
    posts = filter(is_live, (SITE / "src/content/blog").glob("*.mdx"))
    assert sorted(links) == sorted(f"{ORIGIN}/blog/{post.stem}/" for post in posts)
    blog = (DIST / "blog/index.html").read_text()
    assert 'type="application/rss+xml"' in blog
    assert re.search(r'<a [^>]*href="/blog/rss.xml"', blog)


def test_every_shared_picture_is_there() -> None:
    """A written page shows its own picture once one is drawn
    (apps/cli/scripts/site_social.py), and the site's until then."""
    for path, page in PAGES.items():
        picture = page.meta.get("og:image", "").removeprefix(ORIGIN)
        assert picture and (DIST / picture.lstrip("/")).is_file(), path
        own = f"og{path.rstrip('/')}.png"
        if (SITE / "public" / own).is_file():
            assert picture == f"/{own}", path


def test_no_post_or_term_hangs_on_one_link() -> None:
    inward: dict[str, set[str]] = {path: set() for path in PAGES}
    for path in PAGES:
        html = on_last_day(DIST / path.lstrip("/") / "index.html").read_text()
        for to in re.findall(r'<a\b[^>]*?\shref="(/[^"#?]*)', html):
            if to in inward and to != path:
                inward[to].add(path)
    written = re.compile(r"/(blog|glossary)/.+")
    assert [p for p in PAGES if written.fullmatch(p) and len(inward[p]) < 3] == []
