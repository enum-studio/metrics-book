"""Every page of metricsbook.io and its docs links the filled tile three ways,
after the site build: the SVG for browsers that take it, the ICO for the rest,
and the touch icon for iOS. Each link names a file the build holds, so no tab
falls back to a missing /favicon.ico and shows a blank."""

import re
from pathlib import Path

import pytest

DIST = Path(__file__).parents[2] / "dist"
LINK = re.compile(r"<link\b[^>]*>")
ICONS = {
    "favicon.svg": r'rel="(?:shortcut )?icon"',
    "favicon.ico": r'rel="icon"',
    "apple-touch-icon.png": r'rel="apple-touch-icon"',
}
PAGES = ["index.html", "404.html", "pricing/index.html", "docs/index.html"]


@pytest.mark.parametrize("page", PAGES)
def test_every_page_links_the_tile_three_ways(page: str) -> None:
    html = (DIST / page).read_text()
    root = "/docs/" if page.startswith("docs/") else "/"
    links = LINK.findall(html.split("</head>")[0])
    for name, rel in ICONS.items():
        found = [
            link
            for link in links
            if re.search(rel, link) and f'href="{root}{name}"' in link
        ]
        assert found, f"{page} has no link to {root}{name}"
        assert (DIST / root.strip("/") / name).is_file(), name


def test_the_ico_is_not_chosen_over_the_svg() -> None:
    # Chrome takes an ICO with no size over an SVG; 32x32 keeps the SVG first.
    html = (DIST / "index.html").read_text()

    assert '<link rel="icon" href="/favicon.ico" sizes="32x32"' in html
