"""The docs' use/ pages compile into the app's guide pages (app_guides.py)."""

import hashlib
import json
from pathlib import Path

import pytest
import yaml

from metrics_book.app_guides import (
    SECTIONS,
    SOURCE,
    AppGuideError,
    compile_folder,
    compile_guides,
)
from metrics_book.assets import ASSETS
from metrics_book.reading_time import guide_minutes

REPOSITORY = Path(__file__).resolve().parents[3]
HEAD = (
    "---\ntitle: Goals\ndescription: Follow your goals.\n"
    'screens: ["/goals"]\norder: {order}\n{section}{extra}---\n'
)


def page(
    body: str, *, order: int = 1, extra: str = "", section: str = "section: plan\n"
) -> str:
    return HEAD.format(order=order, extra=extra, section=section) + body


def test_a_page_becomes_a_guide_with_one_prose_block_per_section() -> None:
    out = compile_guides(
        [
            (
                "goals.md",
                page(
                    "## Read where each goal stands\n\nOpen [Goals](app:/goals).\n\n"
                    "## Find the levels\n\nSee [dashboards](/docs/use/dashboards/).\n",
                    extra="feature: goals\n",
                ),
            ),
            ("dashboards.md", page("## Pick a period\n\nText.\n", order=2)),
        ]
    )
    guide = yaml.safe_load(out["goals.yml"])
    assert guide["page"] == "Goals"
    assert guide["subtitle"] == "Follow your goals."
    assert guide["kind"] == "guide"
    assert guide["audience"] == "everyone"
    assert [section["title"] for section in guide["sections"]] == [
        "Read where each goal stands",
        "Find the levels",
    ]
    first, second = (s["blocks"][0]["prose"]["text"] for s in guide["sections"])
    assert first == "Open [Goals](/goals).\n"
    assert second == "See [dashboards](/pages/help/dashboards).\n"
    assert out["goals.yml"].startswith("# Compiled from apps/docs/")
    index = json.loads(out["index.json"])
    assert [entry["slug"] for entry in index] == ["goals", "dashboards"]
    digest = index[0].pop("digest")
    assert digest == hashlib.sha256(out["goals.yml"].encode()).hexdigest()[:16]
    assert index[0] == {
        "slug": "goals",
        "path": "help/goals",
        "title": "Goals",
        "description": "Follow your goals.",
        "screens": ["/goals"],
        "feature": "goals",
        "order": 1,
        "section": "plan",
    }


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("# Goals\n\n## A\n\nText.\n", "H1"),
        ("## A\n\n![A shot](shot.png)\n", "image"),
        ("## A\n\n<details>Text</details>\n", "raw HTML"),
        ("## A\n\nRead [[total_net_sales]].\n", r"\[\[...\]\]"),
        ("## A\n\nSee [the CLI](/docs/features/cli/).\n", "links only"),
        ("## A\n\nSee [a site](https://example.com).\n", "links only"),
        ("## A\n\nSee [a host](app://example.com).\n", "links only"),
        ("## A\n\nSee [b](/docs/use/nowhere/).\n", "not a use/ page"),
        ("Intro.\n\n## A\n\nText.\n", "before its first"),
        ("## A\n\n## B\n\nText.\n", "is empty"),
        ("Text only.\n", "before its first"),
        ("## A\n\n```\n## B\n[x](/docs/features/cli/)\n```\n", "code block"),
        (
            "## A\n\nSee [the CLI][cli].\n\n[cli]: /docs/features/cli/\n",
            "reference-style",
        ),
        ("## A\n\nSee https://example.com for more.\n", "bare web address"),
        ("## A\n\nSee www.example.com for more.\n", "bare web address"),
    ],
)
def test_a_page_the_app_cannot_show_is_refused(body: str, message: str) -> None:
    with pytest.raises(AppGuideError, match=message):
        compile_guides([("goals.md", page(body))])


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("## A\n\nText.\n", "frontmatter"),
        ("---\ntitle: Goals\n---\n## A\n\nText.\n", "description"),
        (page("## A\n\nText.\n", extra="sidebar: x\n"), "unknown frontmatter"),
        (page("## A\n\nText.\n", extra="feature: syncs\n"), "feature"),
        (page("## A\n\nText.\n", order=0), "order"),
        (page("## A\n\nText.\n", section=""), "section None"),
        (page("## A\n\nText.\n", section="section: help\n"), "section 'help'"),
        (
            "---\ntitle: G\ndescription: D\nscreens: [goals]\norder: 1\n---\n"
            "## A\n\nT.\n",
            "screens",
        ),
    ],
)
def test_wrong_frontmatter_is_refused(text: str, message: str) -> None:
    with pytest.raises(AppGuideError, match=message):
        compile_guides([("goals.md", text)])


def test_book_is_a_known_feature_and_every_section_is_listed_in_order() -> None:
    out = compile_guides([("goals.md", page("## A\n\nT.\n", extra="feature: book\n"))])
    assert json.loads(out["index.json"])[0]["feature"] == "book"
    assert list(SECTIONS) == ["start", "book", "read", "plan", "follow"]


def test_two_pages_in_one_place_and_a_bad_file_name_are_refused() -> None:
    one = page("## A\n\nT.\n")
    with pytest.raises(AppGuideError, match=r"also goals\.md"):
        compile_guides([("goals.md", one), ("saved.md", one)])
    with pytest.raises(AppGuideError, match="lower-case-words"):
        compile_guides([("Goals.md", page("## A\n\nT.\n"))])


def test_the_committed_guides_are_the_docs_pages_compiled() -> None:
    compiled = compile_folder(REPOSITORY / SOURCE)
    folder = ASSETS / "app_guides"
    assert sorted(path.name for path in folder.iterdir()) == sorted(compiled), (
        "run `uv run python apps/cli/scripts/sync_assets.py` and commit what it writes"
    )
    for name, text in compiled.items():
        assert (folder / name).read_text() == text, name


def test_every_core_guide_reads_in_three_minutes_or_less() -> None:
    for path in sorted((ASSETS / "app_guides").glob("*.yml")):
        guide = yaml.safe_load(path.read_text())
        minutes = guide_minutes(guide, lambda _area: 0)
        assert minutes <= 3, f"{path.name}: {minutes} minutes; split it by screen"
