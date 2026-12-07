"""The preview's sign-in page follows the page the api serves."""

import re
import xml.etree.ElementTree as ET
from pathlib import Path

from brand_support import HARBOR

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import render_icons
from metrics_book.brand.preview import AGENT_ASK, AGENT_STEPS, TREND, _wrap, scene

SVG = "{http://www.w3.org/2000/svg}"
PAGE = Path(__file__).parents[4] / "apps/api/src/auth/access-parts.ts"
BRAND = {
    "name": "Northwind Regional Wholesale Cooperative",
    "sign_in_line": "Sign in with the account your team lead set up for you.",
    "support": "mailto:help@example.com",
}
LONG_HELP = (
    "https://example.com/service-desk/portal/data-and-reporting/request?topic=metrics"
)


def sign_in(brand: dict[str, object]) -> list[ET.Element]:
    files = effective({}, HARBOR)
    svg = scene(brand, files, render_icons(files, HARBOR), HARBOR, "light")
    group = next(
        g for g in ET.fromstring(svg).iter(f"{SVG}g") if g.get("id") == "sign-in"
    )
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


def test_a_long_name_wraps_in_the_column_and_a_long_help_link_in_the_footer() -> None:
    drawn = sign_in({**BRAND, "support": LONG_HELP})
    texts = [e for e in drawn if e.tag == f"{SVG}text"]
    title = [e for e in texts if e.get("font-size") == "28"]
    # The footer: every 12 px line in the help line's column, top to bottom.
    help_first = next(e for e in texts if (e.text or "") == "Need help? ")
    foot = sorted(
        (
            e
            for e in texts
            if e.get("x") == help_first.get("x") and e.get("font-size") == "12"
        ),
        key=lambda e: float(e.get("y", 0)),
    )
    help_drawn = foot[foot.index(help_first) :]

    assert len(title) > 1
    assert " ".join(e.text or "" for e in title) == f"Sign in to {BRAND['name']}"
    assert all(len(e.text or "") <= 352 // (28 * 0.52) for e in title)
    assert all(len("".join(e.itertext())) <= 404 // (12 * 0.52) for e in foot)
    help_lines = ["".join(e.itertext()).strip() for e in help_drawn]
    assert len(help_lines) > 1
    assert help_lines == _wrap(f"Need help? {LONG_HELP}", 404, 12)
    # The link's further lines are the link too: ink and underlined.
    for line in help_drawn[1:]:
        assert line.get("fill") == HARBOR["light"]["ink"]
        assert line.get("text-decoration") == "underline"


def test_a_word_longer_than_a_line_is_cut_and_empty_text_is_one_line() -> None:
    assert _wrap("a" * 50, 104, 10) == ["a" * 20, "a" * 20, "a" * 10]
    assert _wrap("", 100, 12) == [""]
    assert _wrap("one two three", 1000, 12) == ["one two three"]


def test_help_and_its_address_share_a_line_with_the_address_in_ink() -> None:
    help_line = next(
        e for e in sign_in(BRAND) if (e.text or "").startswith("Need help?")
    )
    (address,) = list(help_line)

    assert address.text == "help@example.com"
    assert address.get("fill") == HARBOR["light"]["ink"]
    assert address.get("text-decoration") == "underline"
    assert not re.search(r"mailto", ET.tostring(help_line, encoding="unicode"))
