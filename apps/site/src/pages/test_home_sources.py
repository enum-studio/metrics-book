"""Check the rendered home page after pnpm --filter @metrics-book/site build.

Every number on the page names who measured it: the section it sits in ends
in a closed fold, "Sources", that lists that section's sources only, each with
publisher, linked title, date, sample and caveat, word for word from
src/lib/sources.ts. The front page of 3 December 2026 cites nine sources:
dbt Labs' study under #trust, and under #oss each project's own page for the
reason it is the best at its job, anfra's own development guide, GitHub's star
counts and the cost page.
"""

import json
import re
from html import unescape
from pathlib import Path

import pytest
from editions_support import last_pages

SITE = Path(__file__).parents[2]
HTML = (SITE / "dist/index.html").read_text()
STARS = json.loads((SITE / "src/data/stars.json").read_text())
LINKS = dict(re.findall(r'(\w+):\s*"([^"]+)"', (SITE / "src/links.ts").read_text()))
FOLD = (
    r'<details class="source-fold[^"]*"[^>]*data-sources="([^"]*)"[^>]*>(.*?)</details>'
)
MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
]


def registry() -> dict[str, dict[str, str]]:
    """Each source in src/lib/sources.ts by key; a templated date is left out."""
    source = (SITE / "src/lib/sources.ts").read_text()
    entries = {}
    for entry in (
        source.split("export const SOURCES = [", 1)[1]
        .split("] as const;", 1)[0]
        .split("  {")[1:]
    ):
        fields = {
            name: json.loads(value)
            for name, value in re.findall(
                r'(key|publisher|title|date|detail):\s*("(?:[^"\\]|\\.)*")', entry
            )
        }
        [link] = re.findall(r"href: LINKS\.(\w+)", entry)
        fields["href"] = LINKS[link]
        entries[fields.pop("key")] = fields
    return entries


SOURCES = registry()


def text(html: str) -> str:
    return " ".join(unescape(re.sub(r"<[^>]+>", "", html)).split())


def section(anchor: str) -> str:
    return HTML.split(f'id="{anchor}"')[1].split("</section>")[0]


def folds(html: str) -> list[tuple[list[str], str]]:
    return [(keys.split(), body) for keys, body in re.findall(FOLD, html, re.S)]


def entries(fold: str) -> dict[str, str]:
    return dict(re.findall(r'<li data-source="([^"]+)"[^>]*>(.*?)</li>', fold, re.S))


def long_date(iso: str) -> str:
    year, month, day = iso.split("-")
    return f"{int(day)} {MONTHS[int(month) - 1]} {year}"


def star_count(stars: int) -> str:
    return str(stars) if stars < 1000 else f"{round(stars / 100) / 10:.1f}k"


def test_no_note_markers_or_list_at_the_foot() -> None:
    ids = re.findall(r'\bid="([^"]+)"', HTML)
    assert len(ids) == len(set(ids))
    assert "source-note" not in HTML
    assert 'id="sources"' not in HTML
    for link in re.findall(r'href="#([^"]+)"', HTML):
        assert link in ids, link


def test_each_citing_section_folds_its_own_sources() -> None:
    assert len(folds(HTML)) == 2
    oss = ["dlt", "dbtskills", "duckdb", "anfra", "cerbos", "closed", "stars", "cost"]
    for anchor, keys in (("trust", ["dbt"]), ("oss", oss)):
        [(cited, fold)] = folds(section(anchor))
        assert cited == keys
        assert list(entries(fold)) == keys


def test_folds_are_closed_and_say_sources() -> None:
    for tag in re.findall(r"<details\b[^>]*source-fold[^>]*>", HTML):
        assert not re.search(r"\sopen\b", tag), tag
    for _, fold in folds(HTML):
        summary = re.search(r"<summary\b[^>]*>(.*?)</summary>", fold, re.S)
        assert summary is not None
        assert text(summary[1]) == "Sources"


def test_every_fold_lists_real_sources_word_for_word() -> None:
    pages = {
        place: page for place, page in last_pages().items() if "docs" not in place.parts
    }
    assert len(pages) > 5
    for page, file in pages.items():
        for cited, fold in folds(file.read_text()):
            assert len(cited) == len(set(cited)), page
            for key, entry in entries(fold).items():
                source = SOURCES[key]
                [href] = re.findall(r'href="([^"]+)"', entry)
                assert href == source["href"], (page, key)
                # The stars source's date is the day stars.json was read.
                date = source.get("date", f"Read {long_date(STARS['read'])}")
                lines = [
                    text(p) for p in re.findall(r"<p\b[^>]*>(.*?)</p>", entry, re.S)
                ]
                assert lines == [
                    f"{source['publisher']}. {source['title']}. {date}.",
                    source["detail"].replace("`", ""),
                ], (page, key)
                commands = re.findall(r"`([^`]+)`", source["detail"])
                assert re.findall(r"<code\b[^>]*>(.*?)</code>", entry) == commands


@pytest.mark.parametrize(
    ("claim", "anchor", "key"),
    [
        (r"More than a third of the answers were wrong\.", "trust", "dbt"),
        (
            r"No answer was wrong\. When it could not answer, it said so\.",
            "trust",
            "dbt",
        ),
        (
            r"The counts apply the study's overall scores to 220 answers, and the "
            r"dots show the share, not which answer was which\.",
            "trust",
            "dbt",
        ),
        (r"a pipeline is plain Python in your repository", "oss", "dlt"),
        (
            r"dbt Labs publishes skills that teach agents to write them",
            "oss",
            "dbtskills",
        ),
        (
            r"it runs inside the process, so there is no database server",
            "oss",
            "duckdb",
        ),
        (r"its MCP server lets agents read the models", "oss", "anfra"),
        (
            r"policies are YAML files with tests beside them, mb check runs",
            "oss",
            "cerbos",
        ),
        (
            r"anfra's compiler and query runner are closed binaries from Holistics\.",
            "oss",
            "closed",
        ),
        (r"Stars as GitHub showed them on \d{1,2} [A-Z][a-z]+ \d{4}\.", "oss", "stars"),
        (r"costs the same as one that asks ten\.", "oss", "cost"),
    ],
)
def test_claim_has_its_source_folded_under_it(
    claim: str, anchor: str, key: str
) -> None:
    html = section(anchor)
    claim_at = re.search(claim, html)
    assert claim_at is not None, claim
    fold_at = html.index('class="source-fold')
    assert claim_at.end() < fold_at, claim
    [(cited, _)] = folds(html)
    assert key in cited


def test_study_figures_cite_the_study() -> None:
    words = text(section("trust"))
    for figure in (
        "78 of 220 answers wrong",
        "142 right",
        "78 wrong",
        "0 of 220 answers wrong",
        "160 right",
        "60 where it said it can't answer",
        "the same 11 business questions, 20 times each",
    ):
        assert figure in words, figure


def test_star_counts_match_their_record() -> None:
    oss = section("oss")
    chip = (
        r'<a class="stars"[^>]*?href="https://github\.com/([^"]+)"'
        r'[^>]*?aria-label="([^ ]+) stars on GitHub'
    )
    shown = dict(re.findall(chip, oss))
    assert shown == {repo: star_count(n) for repo, n in STARS["repos"].items()}
    assert f"Stars as GitHub showed them on {long_date(STARS['read'])}." in text(oss)
    [(_, fold)] = folds(oss)
    assert f"Read {long_date(STARS['read'])}." in text(entries(fold)["stars"])


@pytest.mark.parametrize(
    ("anchor", "key", "href", "words"),
    [
        (
            "trust",
            "dbt",
            "https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026",
            "11 questions from the ACME Insurance benchmark, each asked 20 times",
        ),
        (
            "oss",
            "closed",
            "https://github.com/holistics/anfra/blob/main/DEVELOPMENT.md",
            "holistics/holistics-core and holistics/canal, whose releases are private.",
        ),
        (
            "oss",
            "stars",
            "https://docs.github.com/en/rest/repos/repos#get-a-repository",
            "A star is a bookmark on GitHub, not a measure of use.",
        ),
        (
            "oss",
            "cost",
            "/docs/cost/",
            "Every input and the method are on the cost page.",
        ),
    ],
)
def test_source_details(anchor: str, key: str, href: str, words: str) -> None:
    [(_, fold)] = folds(section(anchor))
    entry = entries(fold)[key]
    assert f'href="{href}"' in entry
    assert words in text(entry)


def test_nothing_says_the_install_is_missing() -> None:
    words = text(HTML.split("<main")[1])
    assert "Open to anyone, with no sign-in and nothing to install." in words
    assert "isn't out yet" not in words
    for phrase in (
        r"pip install",
        r"uv tool install",
        r"\bsign up\b",
        r"\blog in\b",
        r"in (?:five|5) minutes",
        r"get started",
    ):
        assert not re.search(phrase, words, re.I), phrase


def test_open_source_names_the_closed_part() -> None:
    oss = text(section("oss"))
    assert (
        "All of it is open source, apart from anfra's compiler and query runner." in oss
    )
    assert "Each part is an open tool" not in oss
