"""Check the Manifesto after pnpm --filter @metrics-book/site build.

The page states the thesis, then eight numbered beliefs, each a heading that
makes a claim and a standfirst, then what we are building and the thesis again.
The opening names what it stands against: Power BI, Tableau and Looker,
and building everything from scratch. A belief that cites a number or a
price folds its sources under it (test_home_sources.py
checks each fold's words against src/lib/sources.ts).
"""

import re
from html import unescape
from pathlib import Path

SITE = Path(__file__).parents[2]
HTML = (SITE / "dist/manifesto/index.html").read_text()
THESIS = "Agents now run BI. So every number has to be right."


def text(html: str) -> str:
    html = re.sub(r"<(script|style)\b.*?</\1>", "", html, flags=re.S)
    return " ".join(unescape(re.sub(r"<[^>]+>", " ", html)).split())


def beliefs() -> list[str]:
    [ol] = re.findall(r'<ol class="beliefs[^"]*".*?</ol>', HTML, flags=re.S)
    return re.findall(r'<li class="belief[^"]*".*?</li>', ol, flags=re.S)


def test_the_thesis_opens_and_closes_the_page() -> None:
    [h1] = re.findall(r"<h1\b[^>]*>(.*?)</h1>", HTML, flags=re.S)
    assert text(h1) == THESIS
    [bookend] = re.findall(r'<p class="bookend"[^>]*>(.*?)</p>', HTML, flags=re.S)
    assert text(bookend) == THESIS


def test_eight_beliefs_in_order_each_with_a_claim_and_a_standfirst() -> None:
    found = beliefs()
    assert len(found) == 8
    for index, belief in enumerate(found, start=1):
        [number] = re.findall(r'<p class="number[^"]*"[^>]*>(.*?)</p>', belief, re.S)
        assert text(number) == f"{index:02d}"
        [heading] = re.findall(r"<h2\b[^>]*>(.*?)</h2>", belief, flags=re.S)
        assert text(heading).endswith(".")
        assert re.search(r'<p class="standfirst', belief)


# Each belief that names a number or a price, and the sources it folds.
CITES = {
    "built-for-agents": ["powerbi", "tableau", "looker"],
    "right-or-no-answer": ["dbt"],
    "one-server": ["motherduck", "looker"],
}


def test_each_number_folds_its_source_under_its_belief() -> None:
    for belief in beliefs():
        [belief_id] = re.findall(r'<li class="belief"[^>]*\bid="([^"]+)"', belief)
        folded = re.findall(r'data-sources="([^"]+)"', belief)
        expected = CITES.get(belief_id)
        assert folded == ([" ".join(expected)] if expected else []), belief_id


def test_the_opening_names_what_we_stand_against() -> None:
    [opening] = re.findall(r'<div class="opening"[^>]*>(.*?)</div>', HTML, flags=re.S)
    for name in ("Power BI", "Tableau", "Looker", "from scratch"):
        assert name in text(opening), name


def test_the_copy_uses_no_dashes_or_curly_quotes() -> None:
    body = text(HTML.split("<main", 1)[1].split("</main>", 1)[0])
    assert not re.search("[\\u2013\\u2014\\u2018\\u2019\\u201c\\u201d]", body)
