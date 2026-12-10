"""The shell's `guides` key and its checks (docs/specs/2026-12-02-in-app-help.md, R3
and A7)."""

from pathlib import Path

import pytest
import yaml

from metrics_book.guide_tree import GUIDE_LIMIT_MINUTES, core_guides
from metrics_book.project import ProjectError, load_project
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def problems(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def guide(root: Path, name: str, words: int = 40, kind: str = "guide") -> None:
    path = root / "pages" / f"{name}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.safe_dump(
            {
                "page": name,
                "kind": kind,
                "filters": [],
                "sections": [
                    {
                        "title": "Part one",
                        "blocks": [{"prose": {"text": " ".join(["word"] * words)}}],
                    }
                ],
            }
        )
    )


def shell(
    root: Path, guides: dict[str, object], groups: list[object] | None = None
) -> None:
    document = yaml.safe_load((root / "shell.yml").read_text())
    document["guides"] = guides
    if groups is not None:
        document["groups"] = groups
    (root / "shell.yml").write_text(yaml.safe_dump(document))


def found(root: Path, code: str) -> list[Problem]:
    return [p for p in problems(root) if p.code == code]


def test_a_project_without_guides_passes_unchanged(page_project: Path) -> None:
    assert [p.code for p in problems(page_project) if p.code.startswith("shell.")] == []


def test_a_valid_guides_key_passes_and_loads(page_project: Path) -> None:
    guide(page_project, "guides/access")
    guide(page_project, "guides/our-goals")
    digest = next(g.digest for g in core_guides() if g.slug == "goals")
    shell(
        page_project,
        {
            "hide": ["budgets"],
            "pages": [
                "guides/access",
                {"page": "guides/our-goals", "replaces": "goals", "reviewed": digest},
            ],
        },
    )
    load_project(page_project)
    assert problems(page_project) == []


def test_an_unknown_section_names_the_nearest(page_project: Path) -> None:
    guide(page_project, "guides/access")
    shell(page_project, {"pages": [{"page": "guides/access", "section": "plans"}]})
    [refusal] = [
        p for p in problems(page_project) if p.code == "shell.guide_section_unknown"
    ]
    assert refusal.value == "plans"
    assert refusal.suggestion == "plan"


def test_a_guide_entry_that_is_not_a_guide_is_refused(page_project: Path) -> None:
    guide(page_project, "guides/access", kind="dashboard")
    shell(page_project, {"pages": ["guides/access"]})
    [refusal] = found(page_project, "shell.guide_not_guide")
    assert refusal.value == "guides/access"
    assert refusal.suggestion == "Set kind: guide on guides/access"


@pytest.mark.parametrize("key", ["hide", "replaces"])
def test_an_unknown_slug_names_the_nearest_guide(page_project: Path, key: str) -> None:
    guide(page_project, "guides/ours")
    if key == "hide":
        shell(page_project, {"hide": ["budget"]})
    else:
        shell(page_project, {"pages": [{"page": "guides/ours", "replaces": "budget"}]})
    [refusal] = found(page_project, "shell.guide_unknown")
    assert refusal.value == "budget"
    assert refusal.suggestion == "budgets"


def test_two_entries_replacing_one_guide_are_refused(page_project: Path) -> None:
    guide(page_project, "guides/one")
    guide(page_project, "guides/two")
    shell(
        page_project,
        {
            "pages": [
                {"page": "guides/one", "replaces": "goals"},
                {"page": "guides/two", "replaces": "goals"},
            ]
        },
    )
    [refusal] = found(page_project, "shell.guide_replaced_twice")
    assert refusal.field == "guides.pages.1.replaces"
    assert "entry 0" in refusal.suggestion


def test_a_changed_core_guide_is_a_note_with_the_current_digest(
    page_project: Path,
) -> None:
    guide(page_project, "guides/our-goals")
    digest = next(g.digest for g in core_guides() if g.slug == "goals")
    shell(
        page_project,
        {"pages": [{"page": "guides/our-goals", "replaces": "goals"}]},
    )
    [note] = found(page_project, "shell.guide_replaced_changed")
    assert note.severity == "warning"
    assert note.value == digest
    assert f"reviewed: {digest}" in note.suggestion
    shell(
        page_project,
        {
            "pages": [
                {"page": "guides/our-goals", "replaces": "goals", "reviewed": "0" * 16}
            ]
        },
    )
    [stale] = found(page_project, "shell.guide_replaced_changed")
    assert "0" * 16 in stale.rule
    assert stale.field.endswith("reviewed")
    shell(
        page_project,
        {
            "pages": [
                {"page": "guides/our-goals", "replaces": "goals", "reviewed": digest}
            ]
        },
    )
    assert found(page_project, "shell.guide_replaced_changed") == []


def test_a_page_in_the_book_group_and_in_guides_is_refused(page_project: Path) -> None:
    guide(page_project, "guides/access")
    shell(
        page_project,
        {"pages": ["guides/access"]},
        [{"name": "Book", "book": True, "pages": ["guides/access"]}],
    )
    [refusal] = found(page_project, "shell.guide_listed_twice")
    assert refusal.value == "guides/access"


def test_a_project_page_under_help_is_refused_with_a_free_path(
    page_project: Path,
) -> None:
    for name in ("help/goals", "help"):
        page = page_project / "pages" / f"{name}.yml"
        page.parent.mkdir(parents=True, exist_ok=True)
        page.write_text("page: Mine\nsections: []\n")
    guide(page_project, "guides/goals")
    refusals = found(page_project, "pages.reserved_path")
    assert sorted(str(p.value) for p in refusals) == ["help", "help/goals"]
    by_value = {p.value: p for p in refusals}
    assert by_value["help/goals"].suggestion.endswith("guides/goals-2")


def test_a_project_page_at_the_guides_path_is_refused_but_its_folder_is_not(
    page_project: Path,
) -> None:
    page = page_project / "pages" / "guides.yml"
    page.write_text("page: Mine\nsections: []\n")
    guide(page_project, "guides/goals")
    [refusal] = found(page_project, "pages.reserved_path")
    assert refusal.value == "guides"
    assert refusal.suggestion.endswith("guides/guides")


def test_a_project_app_guide_over_three_minutes_is_refused_by_section(
    page_project: Path,
) -> None:
    guide(page_project, "guides/short", words=200)
    guide(page_project, "guides/long", words=200 * (GUIDE_LIMIT_MINUTES + 1))
    shell(page_project, {"pages": ["guides/short", "guides/long"]})
    [refusal] = found(page_project, "pages.app_guide_too_long")
    assert refusal.value == {
        "minutes": GUIDE_LIMIT_MINUTES + 1.0,
        "sections": {"Part one": GUIDE_LIMIT_MINUTES + 1.0},
    }
    assert "Split guides/long by screen" in refusal.suggestion
    assert "Part one" in refusal.suggestion


def test_the_book_limit_still_measures_only_the_book_group(page_project: Path) -> None:
    guide(page_project, "guides/short-one")
    guide(page_project, "guides/short-two")
    guide(page_project, "guides/long", words=200 * 12)
    shell(
        page_project,
        {"pages": ["guides/long"]},
        groups=[
            {
                "name": "Book",
                "book": True,
                "pages": ["guides/short-one", "guides/short-two"],
            }
        ],
    )
    assert found(page_project, "pages.book_too_long") == []
    [refusal] = found(page_project, "pages.app_guide_too_long")
    assert refusal.field == "guides.pages.0"


def test_a_malformed_guides_key_is_refused_by_the_schema(page_project: Path) -> None:
    shell(page_project, {"hide": "budgets"})
    with pytest.raises(ProjectError):
        load_project(page_project)
