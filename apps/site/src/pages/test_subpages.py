"""Check the Build and Govern pages after pnpm --filter @metrics-book/site build.

Govern is a group page with one page per item: access, audit, masking and
server. The pages show their first state without JavaScript, link only to pages that
exist, keep the repository unlinked while it is private, and say that 0.1 is
not out. The front page's two buttons lead to them.
"""

import re
from html import unescape
from pathlib import Path

import pytest

SITE = Path(__file__).parents[2]
DIST = SITE / "dist"
PAGES = {
    "build": (DIST / "build/index.html").read_text(),
    "govern": (DIST / "govern/index.html").read_text(),
    **{
        f"govern/{item}": (DIST / "govern" / item / "index.html").read_text()
        for item in ("access", "audit", "masking", "server")
    },
}
HOME = (DIST / "index.html").read_text()
SOURCE = (SITE / "src/links.ts").read_text()
[PUBLIC] = re.findall(r"export const REPOSITORY_PUBLIC = (true|false);", SOURCE)


def text(html: str) -> str:
    html = re.sub(r"<(script|style)\b.*?</\1>", "", html, flags=re.S)
    return " ".join(unescape(re.sub(r"<[^>]+>", "", html)).split())


def section(html: str, anchor: str) -> str:
    return html.split(f'id="{anchor}"')[1].split("</section>")[0]


def test_the_front_page_buttons_lead_to_the_pages() -> None:
    for label, path in [
        ("See what your agent builds", "/build/"),
        ("See how access is governed", "/govern/"),
    ]:
        hrefs = re.findall(rf'<a\b[^>]*href="([^"]+)"[^>]*>\s*{label}\s*</a>', HOME)
        assert hrefs and set(hrefs) == {path}, label


@pytest.mark.parametrize("name", PAGES)
def test_links_go_somewhere_real(name: str) -> None:
    html = PAGES[name]
    ids = re.findall(r'\bid="([^"]+)"', html)
    assert len(ids) == len(set(ids))
    for href in re.findall(r'href="([^"]+)"', html):
        if href.startswith("#"):
            assert href[1:] in ids, href
        elif href.startswith("/") and not href.startswith(("/docs/", "/_astro/")):
            page, _, anchor = href.partition("#")
            target = (
                DIST / page.lstrip("/") / "index.html"
                if page.endswith("/")
                else DIST / page.lstrip("/")
            )
            assert target.exists(), href
            if anchor:
                assert f'id="{anchor}"' in target.read_text(), href
    if PUBLIC == "false":
        assert "enum-studio/metrics-book" not in html
        assert "See the code on GitHub" not in html


@pytest.mark.parametrize("name", PAGES)
def test_the_closing_panel_says_nothing_stale(name: str) -> None:
    # Releases have shipped since 0.1, so no page may say the first is missing.
    words = text(PAGES[name])
    assert "Open to anyone, with no sign-in and nothing to install." in words
    assert "isn't out yet" not in words
    assert "pip install" not in words
    assert not re.search(r"sign up|log in", words, re.I)


def test_build_shows_the_whole_stack_first() -> None:
    how = section(PAGES["build"], "how")
    tabs = re.findall(r'<button\b[^>]*role="tab"[^>]*>', how)
    assert len(tabs) == 5
    selected = [t for t in tabs if 'aria-selected="true"' in t]
    assert len(selected) == 1 and 'data-key="5"' in selected[0]
    assert all('aria-controls="how-panel"' in t for t in tabs)
    assert re.search(
        r'data-tabs[^>]*data-selected="5"|data-selected="5"[^>]*data-tabs', how
    )
    assert 'id="how-panel"' in how and 'role="tabpanel"' in how


def test_build_brand_tile_starts_on_the_default_palette() -> None:
    yours = section(PAGES["build"], "yours")
    pressed = re.findall(r'aria-label="(\w+) palette" aria-pressed="true"', yours)
    assert pressed == ["bottle"]
    assert re.search(r"palette: <b[^>]*>bottle</b>", yours)


def test_govern_lists_each_item_page() -> None:
    rows = section(PAGES["govern"], "govern")
    for item in ("access", "audit", "masking", "server"):
        assert f'href="/govern/{item}/"' in rows, item


def test_access_shows_sam_refused_first() -> None:
    gate = section(PAGES["govern/access"], "decide")
    pressed = [
        text(b)
        for b in re.findall(
            r'<button\b[^>]*aria-pressed="true"[^>]*>.*?</button>', gate, re.S
        )
    ]
    assert pressed == ["Sam, marketing", "Contribution profit"]
    words = text(gate)
    assert "deny The profit domain is restricted, which keeps viewer out." in words
    assert "No metric by that name is available to you." in words
    assert "audit_event 1 · person sam · mcp · ecommerce_profit · deny" in words
    assert "restricted in access/domains.yml. The sample restricts none." in words


def test_govern_says_only_what_access_changes_allow() -> None:
    for name in PAGES:
        if name.startswith("govern"):
            assert 'id="safe"' not in PAGES[name], name
            # An agent a person lets use their grant can change access: never deny it.
            words = text(PAGES[name])
            denied = re.search(r"agents? (can )?never|no agent can", words, re.I)
            assert not denied, name
    words = text(PAGES["govern/access"])
    assert "for at most one hour with no refresh" in words
    assert "works only in the browser, is read only" in words
    assert "ends after 15 minutes" in words


def test_build_rail_says_only_what_the_code_does() -> None:
    words = text(section(PAGES["build"], "how"))
    # Access is decided per domain, not per metric.
    assert "Its domain decides who may see it." in words
    assert "a rule for who may see it" not in words
    # Core ships no sync adapter yet (ADAPTERS is empty), so name none.
    synced = "Tables can sync back to another tool once a pinned adapter is added."
    assert synced in words
    assert "CRM" not in words
