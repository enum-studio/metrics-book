"""A table's row opens an entry of an app's `opens` by the row's key (D8): mb
check refuses each wrong one with what would pass, and mb build keeps it."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ENTITY = "partners.partner_id"
BLOCK = "sections.0.blocks.0.table"
OPEN = {"app": "purchasing", "name": "partner"}
APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "permissions": {"see_orders": {"label": "See orders", "roles": ["viewer"]}},
    "screens": {
        "orders": {"label": "Orders", "path": "/orders", "permission": "see_orders"}
    },
    "opens": {
        "partner": {
            "path": "/partners/{key}",
            "entity": ENTITY,
            "permission": "see_orders",
        },
        "order": {"path": "/orders/{key}", "permission": "see_orders"},
        "new_order": {
            "path": "/orders/new",
            "entity": ENTITY,
            "permission": "see_orders",
        },
    },
}


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "apps").mkdir(exist_ok=True)
    (page_project / "apps/purchasing.yml").write_text(yaml.safe_dump(APP))
    return page_project


def write_page(root: Path, table: dict[str, Any]) -> None:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["country"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def table(**more: Any) -> dict[str, Any]:
    return {
        "rows": ENTITY,
        "columns": ["number_of_partners"],
        "open": OPEN,
        **more,
    }


def refused(root: Path) -> list[Problem]:
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code.startswith("apps.") or found.code == codes.APPS_UNKNOWN_APP
    ]


@pytest.mark.parametrize("rows", [ENTITY, "partner_id"])
def test_rows_that_are_the_entrys_entity_open_it(project: Path, rows: str) -> None:
    write_page(project, table(rows=rows))
    assert refused(project) == []


def test_the_build_keeps_what_a_row_opens(project: Path) -> None:
    write_page(project, table())
    catalog = json.loads(page_catalog_json(project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["sections"][0]["blocks"][0]["table"]["open"] == OPEN


@pytest.mark.parametrize(
    ("changes", "code", "at", "value"),
    [
        (
            {"open": {"app": "purchasng", "name": "partner"}},
            codes.APPS_UNKNOWN_APP,
            "open.app",
            "purchasng",
        ),
        (
            {"open": {"app": "purchasing", "name": "partnr"}},
            codes.APPS_UNKNOWN_OPEN,
            "open.name",
            "partnr",
        ),
        (
            {"open": {"app": "purchasing", "name": "order"}},
            codes.APPS_OPEN_ENTITY,
            "open.name",
            "order",
        ),
        (
            {"rows": "partners.country"},
            codes.APPS_OPEN_ENTITY,
            "open.name",
            "partner",
        ),
        (
            {"open": {"app": "purchasing", "name": "new_order"}},
            codes.APPS_OPEN_KEY,
            "open.name",
            "new_order",
        ),
        ({"link": "partners/[partner]"}, codes.APPS_OPEN_CONFLICT, "open", "link"),
        ({"filter": "country"}, codes.APPS_OPEN_CONFLICT, "open", "filter"),
        ({"draw": "bars"}, codes.APPS_OPEN_CONFLICT, "open", "draw"),
        (
            {
                "rows": [
                    {"dimension": ENTITY, "button": "Partner"},
                    {"dimension": "partners.country", "button": "Country"},
                ]
            },
            codes.APPS_OPEN_CONFLICT,
            "open",
            "rows",
        ),
    ],
)
def test_each_wrong_open_is_refused_with_a_fix(
    project: Path, changes: dict[str, Any], code: str, at: str, value: str
) -> None:
    write_page(project, table(**changes))
    [found] = refused(project)
    assert (found.code, found.field, found.value) == (code, f"{BLOCK}.{at}", value)
    assert found.suggestion


def test_the_build_refuses_it_too(project: Path) -> None:
    write_page(project, table(rows="partners.country"))
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(project)
    assert [each.code for each in refusal.value.refusals] == [codes.APPS_OPEN_ENTITY]
