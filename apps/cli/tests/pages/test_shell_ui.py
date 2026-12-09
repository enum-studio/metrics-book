"""The ui block of shell.yml: its refusals, its compiled default and its schema."""

import json
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import schema_errors
from metrics_book.project.pages import load_shell
from metrics_book.project.ui import LINK_KINDS, SECTIONS, template_problem
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

METRIC = "https://portal.example.com/metrics/{dataset}/{name}"
FULL: dict[str, Any] = {
    "enabled": True,
    "sections": {"off": ["goals", "admin"]},
    "links": {
        "metric": METRIC,
        "dataset": "https://portal.example.com/d/{name}",
        "term": "https://portal.example.com/t/{name}",
        "model": "https://portal.example.com/m/{name}",
        "report": "https://portal.example.com/r/{path}",
        "page": "https://portal.example.com/p/{path}",
        "question": None,
    },
}


def ui_findings(root: Path, shell: dict[str, Any]) -> list[Problem]:
    (root / "shell.yml").write_text(yaml.safe_dump(shell))
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.code.startswith("shell.") or p.code.startswith("schema")
    ]


def only(root: Path, shell: dict[str, Any]) -> Problem:
    (problem,) = ui_findings(root, shell)
    assert problem.rule and problem.suggestion
    return problem


def test_a_project_without_ui_passes_and_compiles_the_default(
    page_project: Path,
) -> None:
    assert ui_findings(page_project, {}) == []
    shell = json.loads(page_catalog_json(page_project))["shell"]
    assert shell["ui"] == {"enabled": True, "sections": {"off": []}, "links": {}}


def test_every_ui_key_passes_and_reaches_the_catalog_unresolved(
    page_project: Path,
) -> None:
    assert ui_findings(page_project, {"ui": FULL}) == []
    assert load_shell(page_project)["ui"] == FULL
    assert json.loads(page_catalog_json(page_project))["shell"]["ui"] == FULL


def test_the_schema_enums_are_the_python_lists() -> None:
    from metrics_book.project import _validator

    ui = _validator("shell").schema["properties"]["ui"]["properties"]
    assert tuple(ui["sections"]["properties"]["off"]["items"]["enum"]) == SECTIONS
    assert tuple(ui["links"]["propertyNames"]["enum"]) == tuple(LINK_KINDS)
    assert schema_errors({"ui": {"enabled": "yes"}}, "shell")


def test_unknown_section_suggests_the_closest(page_project: Path) -> None:
    problem = only(page_project, {"ui": {"sections": {"off": ["goal"]}}})
    assert problem.code == "shell.section_unknown"
    assert problem.field == "ui.sections.off.0"
    assert problem.value == "goal"
    assert problem.suggestion == "goals"
    assert ui_findings(page_project, {"ui": {"sections": {"off": ["goals"]}}}) == []


@pytest.mark.parametrize(
    "shell",
    [
        {
            "ui": {"sections": {"off": ["goals"]}},
            "groups": [{"name": "A", "pages": [{"app": "goals"}]}],
        },
        {
            "ui": {"sections": {"off": ["book"]}},
            "groups": [{"name": "A", "book": True, "pages": []}],
        },
        {
            "ui": {"sections": {"off": ["pages"]}},
            "groups": [{"name": "A", "pages": ["partners/overview"]}],
        },
        {
            "ui": {"sections": {"off": ["home"]}},
            "home": {"metrics": ["sales.number_of_partners"]},
        },
        {
            "ui": {"enabled": False},
            "groups": [{"name": "A", "pages": [{"app": "goals"}]}],
        },
        {"ui": {"sections": {"off": ["catalog", "questions"]}}},
    ],
)
def test_groups_home_and_missing_links_stay_valid_with_a_section_off(
    page_project: Path, shell: dict[str, Any]
) -> None:
    """Groups and home are navigation data a custom frontend reads, and the
    resolver links into an off section through its template or not at all."""
    (page_project / "pages/partners").mkdir(exist_ok=True)
    (page_project / "pages/partners/overview.yml").write_text(
        yaml.safe_dump({"page": "Overview", "sections": [{"blocks": []}]})
    )
    assert ui_findings(page_project, shell) == []


def test_enabled_false_lists_no_sections(page_project: Path) -> None:
    ui = {"enabled": False, "sections": {"off": ["goals"]}}
    problem = only(page_project, {"ui": ui})
    assert problem.code == "shell.sections_without_ui"
    assert problem.value == ["goals"]
    assert "Drop sections" in problem.suggestion
    assert ui_findings(page_project, {"ui": {"enabled": False}}) == []
    nulls = {"enabled": False, "links": {"metric": None, "question": None}}
    assert ui_findings(page_project, {"ui": nulls}) == []


def test_unknown_link_kind_suggests_the_closest(page_project: Path) -> None:
    problem = only(page_project, {"ui": {"links": {"metrik": METRIC}}})
    assert problem.code == "shell.link_kind_unknown"
    assert problem.field == "ui.links.metrik"
    assert problem.suggestion == "metric"


@pytest.mark.parametrize(
    "template",
    [
        "https://portal.example.com/{dataset}",
        "https://portal.example.com/{dataset}/{name}/{id}",
        "https://portal.example.com/metrics",
    ],
)
def test_link_placeholders_are_exactly_the_kinds(
    page_project: Path, template: str
) -> None:
    problem = only(page_project, {"ui": {"links": {"metric": template}}})
    assert problem.code == "shell.link_placeholder"
    assert problem.value == template
    assert "{dataset}, {name}" in problem.suggestion


@pytest.mark.parametrize(
    "template", ["http://portal.example.com/{name}", "portal.example.com/{name}"]
)
def test_link_templates_are_absolute_https(page_project: Path, template: str) -> None:
    problem = only(page_project, {"ui": {"links": {"dataset": template}}})
    assert problem.code == "shell.link_not_https"
    assert problem.suggestion == "https://portal.example.com/{name}"


TEMPLATES = json.loads((Path(__file__).parent / "link_templates.json").read_text())


@pytest.mark.parametrize(
    "case", TEMPLATES["cases"], ids=lambda case: repr(case["template"])
)
def test_every_template_is_judged_as_the_api_judges_it(case: dict[str, Any]) -> None:
    """apps/api/src/services/ui-core.test.ts reads the same cases."""
    problem = template_problem(case["kind"], case["template"])
    expected = case["problem"]
    assert (None if problem is None else problem.code) == (
        None if expected is None else f"shell.{expected}"
    )


@pytest.mark.parametrize(
    "template",
    [
        "https://{dataset}.example.com/{name}",
        "https:///m/{dataset}/{name}",
        "https://bi.example.com/m/{dataset}/{name} <https://evil.example|Reset>",
    ],
)
def test_a_template_is_one_url_with_a_literal_host(
    page_project: Path, template: str
) -> None:
    problem = only(page_project, {"ui": {"links": {"metric": template}}})
    assert problem.code == "shell.link_not_https"
    assert problem.value == template


def test_a_placeholder_is_bare(page_project: Path) -> None:
    template = "https://x.example.com/{dataset:>3}/{name!r}"
    problem = only(page_project, {"ui": {"links": {"metric": template}}})
    assert problem.code == "shell.link_placeholder"
    assert "each bare" in problem.rule


@pytest.mark.parametrize("ui", [None, {"enabled": False}])
def test_the_example_project_passes_with_and_without_ui(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ui: dict[str, Any] | None
) -> None:
    """Rule 9 and the spec's acceptance: the example passes with no ui block
    and with every screen off, its groups, Goals entry, book and home kept."""
    root = testkit.example(tmp_path / "project")
    monkeypatch.chdir(root)
    if ui is not None:
        with (root / "shell.yml").open("a") as shell:
            shell.write("ui: " + json.dumps(ui) + "\n")
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    assert [p.code for p in found if p.code.startswith("shell.")] == []
    compiled = json.loads(page_catalog_json(root))["shell"]["ui"]
    assert compiled["enabled"] is (ui is None)


def test_a_bad_ui_block_refuses_the_build(page_project: Path) -> None:
    from metrics_book.output.refusal import RefusalError

    (page_project / "shell.yml").write_text(
        yaml.safe_dump({"ui": {"links": {"page": "http://x.example.com/{path}"}}})
    )
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    assert [r.code for r in refused.value.refusals] == ["shell.link_not_https"]


def test_an_unknown_section_refuses_the_build_with_its_own_code(
    page_project: Path,
) -> None:
    from metrics_book.output.refusal import RefusalError

    (page_project / "shell.yml").write_text(
        yaml.safe_dump({"ui": {"sections": {"off": ["goal"]}}})
    )
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    (refusal,) = refused.value.refusals
    assert (refusal.code, refusal.suggestion) == ("shell.section_unknown", "goals")
