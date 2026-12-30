"""Check the films: each is on a page with both cuts and its text, stays small,
and loads nothing but its still until a visitor plays it. A story is a film too:
its file in src/films/ names the page that opens with it.
"""

import json
import re
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from editions_support import DIST, on_last_day
from playwright.sync_api import Browser

SITE = Path(__file__).parents[2]
FILMS = SITE / "public/films"
# Each film's own page first, then the others that show it.
PAGES = {
    "check-a-number": [
        "ask/",
        "glossary/net-sales/",
        "glossary/semantic-layer/",
    ],
    "why-it-moved": ["read/", "glossary/average-order-value/"],
    "order-in-an-app": [
        "read/data-apps/",
        "glossary/writeback/",
    ],
    "caught-by-a-check": ["build/checks/", "build/", "glossary/bi-as-code/"],
    "where-a-miss-starts": ["read/goals/", "plan/"],
    "emails-stay-masked": ["govern/masking/", "govern/"],
    "what-to-reorder": ["read/data-apps/", "glossary/weeks-of-stock-cover/"],
    "a-number-in-the-terminal": ["ask/cli/", "glossary/headless-bi/"],
    "a-project-in-three-commands": ["build/templates/"],
    "the-tour": [
        "",
        "compare/power-bi/",
        "compare/tableau/",
        "compare/data-stack/",
    ],
    "connect-your-agent": [
        "ask/mcp/",
        "glossary/mcp-server/",
    ],
    "where-shoppers-leave": [
        "glossary/conversion-rate/",
        "glossary/cart-abandonment-rate/",
    ],
    "two-return-rates": ["read/catalog/", "glossary/return-rate/"],
    "ask-for-a-change": ["build/review/"],
    "where-each-euro-goes": [
        "read/guides/",
        "glossary/contribution-margin/",
        "glossary/gross-margin/",
    ],
    "what-ads-really-return": [
        "glossary/roas/",
        "glossary/marketing-efficiency-ratio/",
    ],
    "ask-in-search": ["ask/"],
}
STORIES = {
    file.stem: json.loads(file.read_text())["page"].strip("/") + "/"
    for file in sorted((SITE / "src/films").glob("*.json"))
}
PAGES |= {story: [page] for story, page in STORIES.items()}
SHOWN = [(film, path) for film, paths in PAGES.items() for path in paths]
# The repository keeps every version of a film for good.
LARGEST = 4 * 1024 * 1024
LARGEST_STORY = 600 * 1024


def test_every_film_has_both_cuts_and_a_page() -> None:
    names = {file.name for file in FILMS.iterdir()}
    assert names == {
        f"{film}-{cut}.{kind}"
        for film in PAGES
        for cut in ("wide", "tall")
        for kind in ("av1.mp4", "mp4", "webp")
        if not (film in STORIES and kind == "av1.mp4")
    }
    for file in FILMS.iterdir():
        story = file.stem.removesuffix("-wide").removesuffix("-tall") in STORIES
        assert file.stat().st_size <= (LARGEST_STORY if story else LARGEST), file.name
    for film in FILMS.glob("*.mp4"):
        # The index stands before the picture, so it plays while it loads.
        head = film.read_bytes()
        assert head.index(b"moov") < head.index(b"mdat"), film.name


@pytest.mark.parametrize(("film", "path"), SHOWN)
def test_a_film_says_what_it_shows_in_words(film: str, path: str) -> None:
    html = on_last_day(DIST / path / "index.html").read_text()
    for cut in ("wide", "tall"):
        every = html.index(f"/films/{film}-{cut}.mp4?v=")
        if film not in STORIES:
            small = html.index(f"/films/{film}-{cut}.av1.mp4?v=")
            assert small < every, "the small one first"
        assert f"/films/{film}-{cut}.webp?v=" in html
    words = re.search(r'<div id="[\w-]+-words" hidden[^>]*>(.*?)</div>', html, re.S)
    assert words and words[1].count("<li") >= 3, "read aloud, not on screen"
    blocks = re.findall(
        r'<script type="application/ld\+json"[^>]*>(.*?)</script>', html, re.S
    )
    videos = [
        data for data in map(json.loads, blocks) if data.get("@type") == "VideoObject"
    ]
    mine = [each for each in videos if f"/films/{film}-" in each["contentUrl"]]
    if path != PAGES[film][0]:
        assert not mine, "search engines get a film's data on its own page only"
        return
    [video] = mine
    assert video["contentUrl"].endswith(f"/films/{film}-wide.mp4")
    assert video["contentUrl"].startswith("https://metricsbook.io/")


@pytest.mark.parametrize(("width", "cut"), [(1280, "wide"), (375, "tall")])
def test_a_film_plays_and_loads_only_when_asked(
    browser: Browser, site: str, width: int, cut: str
) -> None:
    asked: list[str] = []
    with browser.new_context(
        base_url=site, viewport={"width": width, "height": 900}
    ) as context:
        page = context.new_page()
        page.on("request", lambda request: asked.append(request.url))
        page.goto("/ask/")
        page.locator("#check").scroll_into_view_if_needed()
        page.wait_for_load_state("networkidle")
        assert not [url for url in asked if ".mp4" in url]
        video = page.locator("#check video:visible")
        assert video.count() == 1
        stills = {Path(urlsplit(url).path).name for url in asked if "/films/" in url}
        # The page's other film may load its still early, in the same shape only.
        shown = {f"{film}-{cut}.webp" for film, on in PAGES.items() if "ask/" in on}
        assert f"check-a-number-{cut}.webp" in stills
        assert stills <= shown
        play = page.locator("#check button:visible")
        assert not video.evaluate("video => video.controls")
        with page.expect_request(
            re.compile(rf"/films/check-a-number-{cut}\.(av1\.)?mp4\?v=")
        ):
            play.press("Enter")
        assert video.evaluate("video => video.controls")
        assert play.count() == 0


def test_without_javascript_the_browser_controls_show(
    browser: Browser, site: str
) -> None:
    with browser.new_context(base_url=site, java_script_enabled=False) as context:
        page = context.new_page()
        page.goto("/ask/")
        assert page.locator("#check video[controls]:visible").count() == 1
        assert page.locator("#check button:visible").count() == 0
