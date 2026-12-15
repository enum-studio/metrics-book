"""What a report is for: the about: rows, their check, score and catalog."""

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages
from metrics_book.quality.build import quality_document
from metrics_book.quality.score import gaps, resource_scores
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.page_about import check_page_about
from metrics_book.semantic_rules.rules import Problem

ROW = {
    "question": "Which partners grow?",
    "decision": "Who gets more space.",
    "action": "The partner manager calls them.",
}
FULL = [
    "--question",
    ROW["question"],
    "--decision",
    ROW["decision"],
    "--action",
    ROW["action"],
]


@pytest.fixture
def page_project(page_project: Path) -> Path:
    """The shared project without the pages it ships."""
    shutil.rmtree(page_project / "pages")
    return page_project


def page(root: Path, path: str = "partners/overview", **keys: Any) -> None:
    target = root / f"pages/{path}.yml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        yaml.safe_dump({"page": "Overview", "sections": [], **keys}, sort_keys=False)
    )


def template(root: Path, **body: Any) -> None:
    (root / "conventions.yml").write_text(
        yaml.safe_dump({"format": 1, "documentation": {"page": body}})
    )


def findings(root: Path) -> list[Problem]:
    semantic = root / "semantic"
    return check_page_about(semantic, read_repo(semantic))


def scored(root: Path) -> dict[str, dict[str, float]]:
    return {
        r["key"]: {c["check"]: c["earned"] for c in r["checks"]}
        for r in quality_document(root)["resources"]
        if r["kind"] == "page"
    }


def add(*argv: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["page", "add", *argv, "--json"])
    return result.exit_code, json.loads(result.output)


def test_a_report_without_answers_is_warned_once_and_scores_nothing(
    page_project: Path,
) -> None:
    page(page_project)
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == ("pages.about_missing", "warning")
    assert problem.value == ["question", "decision", "action"]
    assert "pages/partners/overview.yml" in problem.suggestion
    assert scored(page_project) == {
        "page:partners/overview": {"question": 0, "decision": 0, "action": 0}
    }


def test_every_row_with_a_core_section_answers_all_of_them(page_project: Path) -> None:
    page(page_project, about=[ROW, {"question": "Who left?"}])
    [problem] = findings(page_project)
    assert problem.value == ["decision", "action"]
    assert scored(page_project)["page:partners/overview"] == {
        "question": 1,
        "decision": 0,
        "action": 0,
    }
    page(page_project, about=[ROW, ROW])
    assert findings(page_project) == []


def test_a_guide_and_a_sub_page_are_not_asked(page_project: Path) -> None:
    page(page_project, about=[ROW], subpages=["managers"])
    page(page_project, "partners/overview/managers")
    page(page_project, "guides/start", kind="guide")
    assert findings(page_project) == []
    assert list(scored(page_project)) == ["page:partners/overview"]
    pages = {
        p["path"]: p.get("about")
        for p in json.loads(page_catalog_json(page_project))["pages"]
    }
    parent = pages["partners/overview"]
    assert [a["name"] for a in parent[0]] == ["Question", "Decision", "Action"]
    assert parent[0][0]["text"] == ROW["question"]
    # A sub page takes its parent's answers; a guide has none.
    assert pages["partners/overview/managers"] == parent
    assert pages["guides/start"] is None


def test_a_project_section_is_answered_once_and_follows_labels(
    page_project: Path,
) -> None:
    template(
        page_project,
        sections=[
            {"name": "How often", "required": True},
            {"name": "Owner", "applies_to": "label:sales"},
        ],
    )
    page(page_project, about=[ROW])
    [problem] = findings(page_project)
    assert (problem.severity, problem.value) == ("error", ["how_often"])
    page(page_project, about=[ROW, {"how_often": "Weekly"}])
    assert findings(page_project) == []
    page(page_project, about=[ROW, {"how_often": "Weekly"}], labels=["sales"])
    [problem] = findings(page_project)
    assert (problem.severity, problem.value) == ("warning", ["owner"])
    page(page_project, about=[{**ROW, "how_often": "Weekly"}, {"how_often": "Daily"}])
    assert [p.code for p in findings(page_project)] == ["pages.about_repeated"]


def test_a_template_with_every_section_off_asks_and_scores_nothing(
    page_project: Path,
) -> None:
    template(page_project, off=["Question", "Decision", "Action"])
    page(page_project)
    assert findings(page_project) == []
    assert scored(page_project) == {}
    page(page_project, about=[{"question": "Who?"}])
    [problem] = findings(page_project)
    assert problem.code == "pages.about_unknown_section"


def test_an_unknown_key_and_a_fifth_question_are_refused(page_project: Path) -> None:
    page(page_project, about=[{**ROW, "descision": "x"}])
    [problem] = findings(page_project)
    assert problem.code == "pages.about_unknown_section"
    assert problem.suggestion.startswith("Use decision")
    page(page_project, about=[ROW] * 5)
    [problem] = findings(page_project)
    assert (problem.code, problem.value) == ("pages.about_too_many", 5)


@pytest.mark.parametrize("text", ["", " ", "two\nlines", "ends\n", "x" * 501, 3])
def test_an_answer_is_one_line_of_plain_text(page_project: Path, text: object) -> None:
    page(page_project, about=[{**ROW, "question": text}])
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_pages(page_project)
    # check_pages reports it on its line; this rule adds nothing and does not stop.
    assert findings(page_project) == []


def test_the_gap_names_the_key_to_write_and_the_document_fits_its_schema(
    page_project: Path,
) -> None:
    page(page_project)
    document = quality_document(page_project)
    schema = Path(__file__).parents[2] / "src/metrics_book/schemas/quality.schema.json"
    Draft202012Validator(json.loads(schema.read_text())).validate(document)
    [gap] = [
        g
        for g in gaps(document, resource_scores(document))
        if g["resource"]["kind"] == "page"
    ]
    assert gap["resource"]["key"] == "partners/overview"
    # A type with one resource gives it the whole share: 100 points, 0.15 of 1.15.
    assert gap["gain"] == 13.04
    assert gap["checks"][0]["suggestion"].endswith(
        "in every row of about: in pages/partners/overview.yml"
    )


def test_page_add_refuses_without_answers_and_shows_the_command_that_passes(
    page_project: Path,
) -> None:
    code, answer = add("partners/growth", "--title", "Growth")
    assert code == 2
    [refusal] = answer["refusals"]
    assert (refusal["code"], refusal["field"]) == ("pages.about_missing", "--question")
    assert "--decision" in refusal["suggestion"]
    assert not (page_project / "pages/partners/growth.yml").exists()
    code, answer = add("partners/growth", "--title", "Growth", *FULL, *FULL)
    assert code == 0, answer
    written = yaml.safe_load((page_project / "pages/partners/growth.yml").read_text())
    assert written["about"] == [ROW, ROW]
    assert findings(page_project) == []


def test_page_add_refuses_a_half_answered_question(page_project: Path) -> None:
    code, answer = add(
        "partners/growth", "--title", "Growth", *FULL, "--question", "Who left?"
    )
    assert code == 2
    [refusal] = answer["refusals"]
    assert (refusal["field"], refusal["value"]) == ("--decision", "decision, action")
    assert "'Who left?'" in refusal["suggestion"]


def test_page_add_needs_no_answers_for_a_guide_or_a_sub_page(
    page_project: Path,
) -> None:
    code, answer = add("guides/start", "--title", "Start", "--kind", "guide")
    assert code == 0, answer
    page(page_project, about=[ROW])
    code, answer = add("partners/overview/managers", "--title", "Managers")
    assert code == 0, answer
    assert findings(page_project) == []


def test_page_add_follows_the_projects_own_sections(page_project: Path) -> None:
    template(
        page_project,
        off=["Question", "Decision", "Action"],
        sections=[{"name": "How often", "required": True}],
    )
    code, answer = add("partners/growth", "--title", "Growth")
    assert code == 2
    assert answer["refusals"][0]["suggestion"].endswith("--answer how_often=...")
    code, answer = add("partners/growth", "--title", "Growth", *FULL)
    assert answer["refusals"][0]["code"] == "pages.about_unknown_section"
    code, answer = add(
        "partners/growth", "--title", "Growth", "--answer", "how_often=Every Monday"
    )
    assert code == 0, answer
    written = yaml.safe_load((page_project / "pages/partners/growth.yml").read_text())
    assert written["about"] == [{"how_often": "Every Monday"}]
