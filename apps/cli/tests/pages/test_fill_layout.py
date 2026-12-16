"""A page whose one app fills the screen (docs/decisions/pages.md)."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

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


def test_the_only_layout_is_fill(page_project: Path) -> None:
    write(page_project, layout="wide")
    with pytest.raises(ProjectError, match=r"overview\.yml: layout"):
        load_pages(page_project)
