"""Check README copy and sources after pnpm --filter @metrics-book/site build."""

import json
import re
from html import unescape
from pathlib import Path

import pytest

SITE = Path(__file__).parents[2]
ROOT = SITE.parents[1]
README = (ROOT / "README.md").read_text()
HTML = (SITE / "dist/index.html").read_text()
REGISTRY = (SITE / "src/lib/sources.ts").read_text()
LINKS = dict(re.findall(r'(\w+):\s*"([^"]+)"', (SITE / "src/links.ts").read_text()))
SOURCES = {}
for entry in (
    REGISTRY.split("export const SOURCES = [", 1)[1]
    .split("] as const;", 1)[0]
    .split("  {")[1:]
):
    fields = {
        name: json.loads(value)
        for name, value in re.findall(
            r'(publisher|title|date|detail):\s*("(?:[^"\\]|\\.)*")', entry
        )
    }
    [link] = re.findall(r"href: LINKS\.(\w+)", entry)
    SOURCES[LINKS[link]] = fields
NOTES = dict(re.findall(r"^\[\^([^\]]+)\]: (.+)$", README, re.M))
REQUIRED_SOURCES = {"cost": LINKS["cost"], "closed": LINKS["anfraDevelopment"]}
# Captured from the built chart at 1 TB, 300 and 3,000 questions/day, then loop on.
COST_FIGURES = ("5 to 37", "12 to 37", "$853", "$37,522")


@pytest.mark.parametrize("note", sorted(NOTES.keys() | REQUIRED_SOURCES.keys()))
def test_readme_source_note(note: str) -> None:
    body = NOTES[note]
    link = re.search(r"\[([^\]]+)\]\(([^)]+)\)", body)
    assert link is not None
    href = link[2]
    if href == "apps/docs/src/content/docs/cost.mdx":
        href = LINKS["cost"]
    if note in REQUIRED_SOURCES:
        assert href == REQUIRED_SOURCES[note]
    source = SOURCES[href]
    assert body == (
        f"{source['publisher']}. [{source['title']}]({link[2]}). "
        f"{source['date']}. {source['detail']}"
    )


def test_readme_cost_figures() -> None:
    paragraph = next(
        part for part in README.split("\n\n") if part.startswith("A cloud warehouse")
    )
    figures = re.findall(r"[\d.]+ to [\d.]+(?= times)", paragraph)
    figures += re.findall(r"\$[\d,]+", paragraph)
    assert tuple(figures) == COST_FIGURES
    assert re.search(
        r"on 1 TB of data,.*at 300 questions a day,.*at 3,000\.", paragraph
    )


@pytest.mark.parametrize(
    ("claim", "note"),
    [
        (r"reruns the figures\.", "cost"),
        (r"binaries from Holistics' private repositories\.", "closed"),
    ],
)
def test_readme_claim_source(claim: str, note: str) -> None:
    assert re.search(claim + rf"\[\^{note}\]", README)


@pytest.mark.parametrize(
    "image",
    re.findall(r'(?:src|srcset)="([^"]+)"', README)
    + re.findall(r"!\[[^\]]*\]\(([^)]+)\)", README),
)
def test_readme_image_path(image: str) -> None:
    assert (ROOT / image).is_file(), image


def test_readme_footnote_anchors() -> None:
    references = set(re.findall(r"\[\^([^\]]+)\](?!:)", README))
    assert references == NOTES.keys()


def test_readme_hero_describes_reverse_etl() -> None:
    [alt] = re.findall(r'hero-light.png"[^>]*alt="([^"]+)"', README)
    assert "reverse ETL" in alt
    # Core ships no sync adapter yet (ADAPTERS is empty), so the picture, the
    # Build page's drawing, names no destination, and neither does the alt.
    assert "to another tool once a pinned adapter is added" in alt
    assert not re.search(r"CRM|\bads\b", alt)


@pytest.mark.parametrize(
    ("pattern", "paragraph", "wrapper"),
    # The centred opening's <div> and the name come first.
    [(r"<h1\b[^>]*>(.*?)</h1>", 2, "**"), (r'<p class="lede"[^>]*>(.*?)</p>', 3, "")],
)
def test_readme_opening(pattern: str, paragraph: int, wrapper: str) -> None:
    [content] = re.findall(pattern, HTML, re.S)
    text = " ".join(unescape(re.sub(r"<[^>]+>", "", content)).split())
    assert README.split("\n\n")[paragraph] == f"{wrapper}{text}{wrapper}"
