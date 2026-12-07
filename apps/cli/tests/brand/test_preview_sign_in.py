"""The preview's sign-in page follows the page the api serves."""

import re
import xml.etree.ElementTree as ET
from pathlib import Path

from brand_support import HARBOR

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import render_icons
from metrics_book.brand.preview import AGENT_ASK, AGENT_STEPS, TREND, scene

SVG = "{http://www.w3.org/2000/svg}"
PAGE = Path(__file__).parents[4] / "apps/api/src/auth/access-parts.ts"
BRAND = {
    "name": "Northwind Regional Wholesale Cooperative",
    "sign_in_line": "Sign in with the account your team lead set up for you.",
    "support": "mailto:help@example.com",
}


def sign_in(brand: dict[str, object]) -> list[ET.Element]:
    files = effective({}, HARBOR)
    svg = scene(brand, files, render_icons(files, HARBOR), HARBOR, "light")
    group = next(g for g in ET.fromstring(svg).iter(f"{SVG}g") if g.get("id"))
    return list(group.iter())


def test_the_picture_is_the_one_the_sign_in_page_draws() -> None:
    page = " ".join(PAGE.read_text().split())
    for path in TREND.values():
        assert f'd="{path}"' in page
    for words in (AGENT_ASK, *AGENT_STEPS):
        assert words in page


def test_every_word_sits_on_a_pair_the_palette_rules_measure() -> None:
    light = HARBOR["light"]
    measured = {light[r] for r in ("ink", "ink-secondary", "ink-muted", "accent-ink")}

    words = [e for e in sign_in(BRAND) if e.tag in (f"{SVG}text", f"{SVG}tspan")]

    assert len(words) > 10
    assert {e.get("fill") for e in words} <= measured
    accent_ink = [e for e in words if e.get("fill") == light["accent-ink"]]
    assert [e.text for e in accent_ink] == [AGENT_ASK]


def test_a_long_name_and_line_wrap_in_the_column_and_the_footer() -> None:
    lines = [
        e
        for e in sign_in(BRAND)
        if e.tag == f"{SVG}text" and e.get("font-size") == "28"
    ]

    assert len(lines) > 1
    assert " ".join(e.text or "" for e in lines) == f"Sign in to {BRAND['name']}"
    for element in sign_in(BRAND):
        if element.tag == f"{SVG}text" and float(element.get("x", 0)) < 552:
            words = "".join(element.itertext())
            size = float(element.get("font-size", 0))
            assert len(words) * size * 0.52 <= 404, words


def test_help_and_its_address_share_a_line_with_the_address_in_ink() -> None:
    help_line = next(
        e for e in sign_in(BRAND) if (e.text or "").startswith("Need help?")
    )
    (address,) = list(help_line)

    assert address.text == "help@example.com"
    assert address.get("fill") == HARBOR["light"]["ink"]
    assert not re.search(r"mailto", ET.tostring(help_line, encoding="unicode"))
