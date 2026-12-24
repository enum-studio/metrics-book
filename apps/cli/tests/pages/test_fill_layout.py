"""A page whose one app fills the screen (docs/decisions/pages.md)."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.checks.semantic import is_semantic_input
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

PAGE = "pages/partners/overview.yml"
APP: dict[str, Any] = {"script": "explorer", "datasets": ["sales"], "height": 820}


MAP: dict[str, Any] = {
    "points": "partners.partner_id",
    "latitude": "partners.latitude",
    "longitude": "partners.longitude",
    "metrics": ["number_of_partners"],
}
LISBON = {
    "name": "Lisbon",
    "bounds": {"west": -9.25, "south": 38.68, "east": -9.08, "north": 38.80},
}


def app(**inputs: Any) -> dict[str, Any]:
    return {"custom": {**APP, **inputs}}


def street_map(**inputs: Any) -> dict[str, Any]:
    return {"map": {**MAP, "places": [LISBON], **inputs}}


def write(root: Path, **page: Any) -> None:
    (root / "blocks").mkdir(exist_ok=True)
    (root / "blocks/explorer.js").write_text("document.body.textContent = 'App';")
    document = {
        "page": "Partners",
        "layout": "fill",
        "sections": [{"blocks": [app()]}],
        **page,
    }
    (root / PAGE).write_text(yaml.safe_dump(document, sort_keys=False))


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def compiled(root: Path) -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    return next(p for p in catalog["pages"] if p["path"] == "partners/overview")


def test_editing_a_layout_or_the_stylesheet_runs_the_check(page_project: Path) -> None:
    (page_project / "layouts").mkdir(exist_ok=True)
    for name in ("layouts/compact.yml", "styles.css"):
        (page_project / name).write_text("")
        assert is_semantic_input(page_project / name), name
    assert not is_semantic_input(page_project / "notes/styles.css")


def test_a_layout_that_neither_reads_nor_has_a_name_is_refused(
    page_project: Path,
) -> None:
    (page_project / "layouts").mkdir(exist_ok=True)
    (page_project / "layouts/Compact.yml").write_text("top: [\n")
    found = [each for each in findings(page_project) if each.path.name == "Compact.yml"]
    named = [each for each in found if each.code == "layouts.name"]
    assert [(each.line, each.value) for each in named] == [(1, "layouts/Compact.yml")]
    # And that it does not read is said too.
    assert len(found) == 2


def test_a_page_with_one_app_compiles_with_its_layout(page_project: Path) -> None:
    write(
        page_project,
        subtitle="Every partner.",
        hint="Open a partner for more.",
        sections=[{"blocks": [app(width="full")]}],
    )
    assert findings(page_project) == []
    page = compiled(page_project)
    assert page["layout"] == "fill"
    # An export draws the app at the height its block names.
    assert page["sections"][0]["blocks"][0]["custom"]["height"] == 820


@pytest.mark.parametrize(
    "block",
    [street_map(), {"map": {**MAP, "draw": "explorer"}}],
    ids=["places", "draw"],
)
def test_a_page_with_one_map_compiles_with_its_layout(
    page_project: Path, block: dict[str, Any]
) -> None:
    write(page_project, sections=[{"blocks": [block]}])
    if "draw" not in block["map"]:
        (page_project / "blocks/explorer.js").unlink()
    assert findings(page_project) == []
    assert compiled(page_project)["layout"] == "fill"


def test_a_page_without_a_layout_compiles_as_it_did(page_project: Path) -> None:
    write(page_project)
    document = yaml.safe_load((page_project / PAGE).read_text())
    del document["layout"]
    (page_project / PAGE).write_text(yaml.safe_dump(document))
    assert findings(page_project) == []
    assert "layout" not in compiled(page_project)


TILES = {"kpi_tiles": {"metrics": ["number_of_partners"]}}


@pytest.mark.parametrize(
    ("page", "field", "suggestion"),
    [
        (
            {"sections": [{"blocks": [app(), TILES]}]},
            "sections",
            "move the rest to a sub page",
        ),
        (
            {"sections": [{"blocks": [app()]}, {"blocks": [TILES]}]},
            "sections",
            "move the rest to a sub page",
        ),
        ({"sections": [{"blocks": [TILES]}]}, "sections", "remove layout: fill"),
        (
            {"sections": [{"title": "All", "blocks": [app()]}]},
            "sections.0.title",
            "the page's own title",
        ),
        (
            {"sections": [{"blocks": [app(hint="Why.")]}]},
            "sections.0.blocks.0.custom.hint",
            "the page's hint",
        ),
        (
            {"sections": [{"blocks": [app(width="half")]}]},
            "sections.0.blocks.0.custom.width",
            "Remove width",
        ),
        ({"kind": "guide"}, "layout", "remove kind: guide"),
        (
            {"sections": [{"blocks": [{"map": MAP}]}]},
            "sections.0.blocks.0.map",
            "Name the map's places",
        ),
        (
            {"sections": [{"blocks": [street_map(), TILES]}]},
            "sections",
            "move the rest to a sub page",
        ),
        (
            {"sections": [{"blocks": [street_map(hint="Why.")]}]},
            "sections.0.blocks.0.map.hint",
            "the page's hint",
        ),
    ],
)
def test_a_page_whose_app_shares_the_window_is_refused(
    page_project: Path, page: dict[str, Any], field: str, suggestion: str
) -> None:
    write(page_project, **page)
    [problem] = [p for p in findings(page_project) if p.code == "pages.fill_layout"]
    assert problem.field == field
    assert suggestion in problem.suggestion


def test_a_layout_no_file_declares_is_refused(page_project: Path) -> None:
    write(page_project, layout="wide")
    [problem] = [p for p in findings(page_project) if p.code == "layouts.unknown"]
    assert (problem.field, problem.value) == ("layout", "wide")
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(page_project)
    assert "layouts.unknown" in [r.code for r in refusal.value.refusals]


def test_a_layout_is_named_like_a_file(page_project: Path) -> None:
    write(page_project, layout="Wide layout")
    with pytest.raises(ProjectError, match=r"overview\.yml: layout"):
        load_pages(page_project)


def layout_file(root: Path, name: str, document: dict[str, Any]) -> None:
    (root / "layouts").mkdir(exist_ok=True)
    (root / f"layouts/{name}.yml").write_text(yaml.safe_dump(document, sort_keys=False))


def menu(root: Path, **group: Any) -> None:
    shell = yaml.safe_load((root / "shell.yml").read_text())
    shell["groups"] = [{"name": "Partners", "pages": ["partners/overview"], **group}]
    (root / "shell.yml").write_text(yaml.safe_dump(shell, sort_keys=False))


def test_a_projects_layout_is_built_into_the_page(page_project: Path) -> None:
    layout_file(
        page_project,
        "side",
        {
            "extends": "standard",
            "body": {
                "columns": [
                    {"name": "main", "span": 4},
                    {"name": "summary", "span": 2},
                ]
            },
        },
    )
    section = {
        "in": "summary",
        "class": "quiet",
        "tiles": {"per_row": 2},
        "blocks": [
            {
                "kpi_tiles": {
                    "metrics": ["number_of_partners"],
                    "class": ["headline"],
                    "width": "two_thirds",
                }
            }
        ],
    }
    write(page_project, layout="side", sections=[section])
    assert {(p.code, p.value) for p in findings(page_project)} >= {
        ("styles.class_unknown", "quiet"),
        ("styles.class_unknown", "headline"),
    }
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(page_project)
    assert "styles.class_unknown" in [r.code for r in refusal.value.refusals]
    (page_project / "styles.css").write_text(".quiet, .headline { gap: 0; }\n")
    (page_project / "blocks/explorer.js").unlink()
    assert findings(page_project) == []
    page = compiled(page_project)
    assert page["layout"] == "side"
    assert page["layout_definition"]["name"] == "side"
    [built] = page["sections"]
    assert (built["in"], built["class"], built["tiles"]) == (
        "summary",
        ["quiet"],
        {"per_row": 2},
    )
    assert built["blocks"][0]["kpi_tiles"]["class"] == ["headline"]


def test_a_menu_group_gives_its_pages_a_layout(page_project: Path) -> None:
    write(page_project)
    document = yaml.safe_load((page_project / PAGE).read_text())
    del document["layout"]
    (page_project / PAGE).write_text(yaml.safe_dump(document))
    menu(page_project, layout="fill")
    assert findings(page_project) == []
    catalog = json.loads(page_catalog_json(page_project))
    assert compiled(page_project)["layout"] == "fill"
    # The api reads the shell by a schema of its own, which holds no layout.
    assert all("layout" not in group for group in catalog["shell"]["groups"])


def test_a_group_that_fills_the_window_holds_its_pages_to_one_block(
    page_project: Path,
) -> None:
    (page_project / PAGE).write_text(
        yaml.safe_dump({"page": "Partners", "sections": [{"blocks": [TILES]}]})
    )
    menu(page_project, layout="fill")
    [problem] = [p for p in findings(page_project) if p.code == "pages.fill_layout"]
    assert "layout: fill" in problem.rule
    assert "layout: standard on this page" in problem.suggestion


def test_a_broken_layout_file_refuses_the_build(page_project: Path) -> None:
    layout_file(page_project, "own", {"extends": "standard", "settings": {"x": {}}})
    write(page_project)
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(page_project)
    [problem] = refusal.value.refusals
    assert (problem.code, problem.field) == (
        "layouts.part_unknown",
        "layouts/own.yml:settings.x",
    )
