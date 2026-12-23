"""A view of an app as a block on a page: mb check refuses each wrong one with
what would pass, and mb build keeps the block with its height filled in."""

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.app_files import app_file_problems, load_app_files
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ENTITY = "partners.partner_id"
BLOCK = "sections.0.blocks.0.app"
VIEW: dict[str, Any] = {"path": "/views/timeline", "permission": "see_orders"}


def app_file(**views: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "label": "Purchasing",
        "owner": "supply@example.com",
        "contract": "trial-1",
        "origin": "https://purchasing.example.com",
        "permissions": {"see_orders": {"label": "See orders", "roles": ["viewer"]}},
        "screens": {
            "orders": {
                "label": "Orders",
                "path": "/orders",
                "permission": "see_orders",
            }
        },
        "views": views,
    }


def write_app(root: Path, document: Mapping[str, Any]) -> None:
    (root / "apps").mkdir(exist_ok=True)
    (root / "apps/purchasing.yml").write_text(yaml.safe_dump(dict(document)))


@pytest.fixture
def project(page_project: Path) -> Path:
    write_app(
        page_project,
        app_file(
            plain=VIEW,
            filtered={**VIEW, "takes": ["period", "country"]},
            of_one={**VIEW, "path": "/views/one?id={key}", "entity": ENTITY},
        ),
    )
    return page_project


def block(view: str = "purchasing.plain", **more: Any) -> dict[str, Any]:
    return {"app": {"view": view, **more}}


def write_page(
    root: Path, *blocks: dict[str, Any], page: str = "sales/overview", **more: Any
) -> None:
    path = root / f"pages/{page}.yml"
    path.parent.mkdir(exist_ok=True)
    path.write_text(
        yaml.safe_dump(
            {"page": "Sales overview", "sections": [{"blocks": [*blocks]}], **more}
        )
    )


def findings(root: Path) -> list[Problem]:
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code != "blocks.unused_script"
    ]


def compiled_page(root: Path, path: str = "sales/overview") -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    return dict(next(p for p in catalog["pages"] if p["path"] == path))


def test_the_build_keeps_the_block_and_fills_its_height(project: Path) -> None:
    write_page(project, block(), block(height=120), filters=["period", "country"])
    assert findings(project) == []
    blocks = compiled_page(project)["sections"][0]["blocks"]
    assert [each["app"]["view"] for each in blocks] == ["purchasing.plain"] * 2
    assert [each["app"]["height"] for each in blocks] == [400, 120]


def test_a_view_that_takes_the_period_keeps_the_pages_date_control(
    project: Path,
) -> None:
    # Beside a drawing that sets its own days, only the view can read the period.
    (project / "blocks").mkdir(exist_ok=True)
    (project / "blocks/own_days.js").write_text("document.body.append('x');\n")
    own = {"custom": {"script": "own_days", "datasets": ["sales"], "period": False}}
    listed = ["period", "country"]
    write_page(project, own, block("purchasing.filtered"), filters=listed)
    assert compiled_page(project)["filters"] == listed
    write_page(project, own, block(), filters=listed)
    assert compiled_page(project)["filters"] == ["country"]


def test_a_view_of_one_stands_on_that_entitys_page(project: Path) -> None:
    write_page(project, block("purchasing.of_one"), page="partners/[partner_id]")
    assert [each for each in findings(project) if each.code.startswith("apps.")] == []


@pytest.mark.parametrize(
    ("view", "code", "value", "suggestion"),
    [
        ("purchasng.plain", codes.APPS_UNKNOWN_APP, "purchasng", "purchasing"),
        ("purchasing.plan", codes.APPS_UNKNOWN_VIEW, "plan", "plain"),
        (
            "purchasing.of_one",
            codes.APPS_VIEW_ENTITY,
            "purchasing.of_one",
            "[partner_id].yml",
        ),
    ],
)
def test_a_wrong_view_is_refused_once_with_what_would_pass(
    project: Path, view: str, code: str, value: str, suggestion: str
) -> None:
    write_page(project, block(view))
    [found] = findings(project)
    assert (found.code, found.field, found.value) == (code, f"{BLOCK}.view", value)
    assert suggestion in str(found.suggestion)
    assert found.rule
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(project)
    assert code in [each.code for each in refused.value.refusals]


@pytest.mark.parametrize("taken", ["compare", "currency", "county", "channel"])
def test_takes_is_the_period_or_a_dimension_filter_of_the_page(
    project: Path, taken: str
) -> None:
    write_app(project, app_file(plain={**VIEW, "takes": [taken]}))
    write_page(project, block(), filters=["period", "compare", "country"])
    [found] = findings(project)
    assert (found.code, found.value) == (codes.APPS_VIEW_TAKES, taken)
    with pytest.raises(RefusalError):
        page_catalog_json(project)


def test_a_filter_the_page_does_not_list_is_not_taken(project: Path) -> None:
    write_page(project, block("purchasing.filtered"), filters=["period"])
    [found] = findings(project)
    assert (found.code, found.value) == (codes.APPS_VIEW_TAKES, "country")


def test_a_tagged_filter_leaves_only_with_unmask(project: Path) -> None:
    (project / "access").mkdir(exist_ok=True)
    (project / "access/policy_tags.yml").write_text(
        yaml.safe_dump(
            {
                "tags": {
                    "pii": {
                        "description": "Names a person.",
                        "applies_when": "The value names a person.",
                        "examples": ["a name"],
                        "mask": "null",
                        "aggregates": "allowed",
                    }
                }
            }
        )
    )
    aml = project / "semantic/models/partners.aml"
    aml.write_text(
        aml.read_text().replace(
            "dimension country { type: 'text' }",
            "@tag('policy:pii') dimension country { type: 'text' }",
        )
    )
    view = {**VIEW, "takes": ["country"]}
    write_app(project, app_file(plain=view))
    write_page(project, block(), filters=["country"])
    [found] = [each for each in findings(project) if each.code.startswith("apps.")]
    assert (found.code, found.value) == (codes.APPS_MASKED_FILTER, "partners.country")
    assert "unmask: [pii]" in str(found.suggestion)
    with pytest.raises(RefusalError):
        page_catalog_json(project)

    write_app(project, app_file(plain={**view, "unmask": ["pii"]}))
    assert [each for each in findings(project) if each.code.startswith("apps.")] == []


def test_a_page_holds_three_views(project: Path) -> None:
    write_page(project, block(), block(), block())
    assert findings(project) == []
    write_page(project, block(), block(), block(), block())
    [found] = findings(project)
    assert (found.code, found.field) == (
        codes.APPS_VIEW_LIMIT,
        "sections.0.blocks.3.app.view",
    )


@pytest.mark.parametrize("height", [119, 801, "400"])
def test_a_height_is_from_120_to_800(project: Path, height: object) -> None:
    write_page(project, block(height=height))
    assert [each.field for each in findings(project)] == [f"{BLOCK}.height"]


@pytest.mark.parametrize(
    ("more", "code", "field"),
    [
        (
            {"views": {"plain": {**VIEW, "path": "/views/{key}"}}},
            codes.APPS_VIEW_KEY,
            "views.plain.path",
        ),
        (
            {
                "views": {"on_order": VIEW},
                "provides": {
                    "on_order": {
                        "path": "/metrics-book/provides/on_order",
                        "permission": "see_orders",
                        "columns": {"units": {"type": "integer", "label": "Units"}},
                    }
                },
            },
            codes.APPS_NAME_REPEATED,
            "views.on_order",
        ),
    ],
)
def test_the_apps_file_is_held_to_its_views(
    project: Path, more: dict[str, Any], code: str, field: str
) -> None:
    write_app(project, {**app_file(), **more})
    [found] = app_file_problems(
        project, load_app_files(project), read_repo(project / "semantic")
    )
    assert (found.code, found.field) == (code, field)
    assert found.rule and found.suggestion
