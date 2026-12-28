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
        "jobs": [],
    }


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("# Goals\n\n## A\n\nText.\n", "H1"),
        ("## A\n\n![A shot](shot.png)\n", "image"),
        ("## A\n\n<details>Text</details>\n", "raw HTML"),
        ("## A\n\nRead [[total_net_sales]].\n", "links a metric"),
        ("## A\n\nRead [it](/catalog/metrics/sales/net).\n", "links a metric"),
        ("## A\n\nSee [the CLI](/docs/features/cli/).\n", "links only"),
        ("## A\n\nSee [a site](https://example.com).\n", "links only"),
        ("## A\n\nSee [a host](app://example/x).\n", "links only"),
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


JOBS = (
    "jobs:\n"
    "  - {title: Read a goal, line: See where it stands., "
    "section: Read where each goal stands}\n"
    "  - {title: Compare twice, line: The second one., section: Compare}\n"
)


def test_jobs_compile_with_the_anchor_of_the_section_they_name() -> None:
    body = (
        "## Read where each goal stands\n\nT.\n\n## Compare\n\nT.\n\n## Compare\n\nT.\n"
    )
    out = compile_guides([("goals.md", page(body, extra=JOBS))])
    assert json.loads(out["index.json"])[0]["jobs"] == [
        {
            "title": "Read a goal",
            "line": "See where it stands.",
            "anchor": "read-where-each-goal-stands",
        },
        # A repeated title's job points at its first section, as the app numbers.
        {"title": "Compare twice", "line": "The second one.", "anchor": "compare"},
    ]
    # Jobs live in the index only: the page, and so its reviewed digest, is unchanged.
    plain = compile_guides([("goals.md", page(body))])
    assert out["goals.yml"] == plain["goals.yml"]


def test_a_job_naming_no_h2_of_its_page_is_refused_with_a_suggestion() -> None:
    with pytest.raises(AppGuideError, match="not an H2") as refused:
        compile_guides([("goals.md", page("## Compare\n\nT.\n", extra=JOBS))])
    assert refused.value.code == "app_guides.job_section_unknown"
    assert refused.value.field == "jobs[0].section"
    assert refused.value.value == "Read where each goal stands"
    assert refused.value.rule is not None
    assert refused.value.suggestion == "use one of: 'Compare'"


@pytest.mark.parametrize(
    "jobs",
    [
        "jobs: {title: A}\n",
        "jobs:\n  - {title: A, line: B}\n",
        "jobs:\n  - {title: A, line: '', section: A}\n",
        "jobs:\n  - {title: A, line: B, section: A, extra: C}\n",
    ],
)
def test_a_job_of_the_wrong_shape_is_refused(jobs: str) -> None:
    with pytest.raises(AppGuideError) as refused:
        compile_guides([("goals.md", page("## A\n\nT.\n", extra=jobs))])
    assert refused.value.code == "app_guides.job_invalid"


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
