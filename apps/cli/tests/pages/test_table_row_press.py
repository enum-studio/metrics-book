"""A table's row offers an action on an app's operation (D5): only where the rows are
the entity whose key the operation takes. mb check and mb build refuse the rest."""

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
ACTION = "pause_partner"
OPERATION = {
    "path": "/operations/pause_partner",
    "object": "partner",
    "permission": "edit_partners",
}
APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "permissions": {
        "edit_partners": {"label": "Edit partners", "roles": ["buyer"], "writes": True}
    },
    "screens": {
        "partners": {
            "label": "Partners",
            "path": "/partners",
            "permission": "edit_partners",
        }
    },
    "operations": {
        "pause_partner": {**OPERATION, "entity": ENTITY},
        "own_page": OPERATION,
    },
}


def write_action(root: Path, operation: str) -> None:
    (root / f"actions/{ACTION}.yml").write_text(
        yaml.safe_dump(
            {
                "label": "Pause partner",
                "target": {"app": "purchasing", "operation": operation},
            }
        )
    )


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "apps").mkdir(exist_ok=True)
    (page_project / "apps/purchasing.yml").write_text(yaml.safe_dump(APP))
    write_action(page_project, "pause_partner")
    return page_project


def write_table(root: Path, **more: Any) -> None:
    table = {
        "rows": ENTITY,
        "columns": ["number_of_partners"],
        "actions": [ACTION],
        **more,
    }
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["country"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def refused(root: Path) -> list[Problem]:
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code == codes.PAGES_APP_ACTION
    ]


@pytest.mark.parametrize("rows", [ENTITY, "partner_id"])
def test_rows_that_are_the_operations_entity_offer_it(project: Path, rows: str) -> None:
    write_table(project, rows=rows)
    assert refused(project) == []


def test_the_build_keeps_the_action_on_the_table(project: Path) -> None:
    write_table(project)
    catalog = json.loads(page_catalog_json(project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["sections"][0]["blocks"][0]["table"]["actions"] == [ACTION]
    action = next(each for each in catalog["actions"] if each["name"] == ACTION)
    assert action["entity"] == ENTITY


SPLIT = [
    {"dimension": ENTITY, "button": "Partner"},
    {"dimension": "partners.country", "button": "Country"},
]


@pytest.mark.parametrize(
    ("changes", "says"),
    [
        ({"rows": "partners.country"}, (ENTITY, "partners.country")),
        ({"rows": SPLIT}, (ENTITY, "a list of dimensions")),
        ({"draw": "bars"}, ("draws its own rows",)),
    ],
)
def test_any_other_table_is_refused_with_both_names(
    project: Path, changes: dict[str, Any], says: tuple[str, ...]
) -> None:
    write_table(project, **changes)
    [found] = refused(project)
    assert found.value == ACTION
    assert found.field == "sections.0.blocks.0.table.actions.0"
    for each in (ACTION, *says):
        assert each in str(found.rule)
    assert found.suggestion


def test_an_operation_without_an_entity_is_for_the_apps_own_page(
    project: Path,
) -> None:
    write_action(project, "own_page")
    write_table(project)
    [found] = refused(project)
    assert "operations.own_page in apps/purchasing.yml names no entity" in str(
        found.rule
    )


def test_apps_that_do_not_read_offer_nothing(project: Path) -> None:
    (project / "apps/purchasing.yml").write_text("label: [")
    write_table(project)
    [found] = refused(project)
    assert found.value == ACTION
    assert "apps/purchasing.yml is missing or cannot be read" in str(found.rule)


def test_an_operation_the_app_does_not_have_is_named(project: Path) -> None:
    write_action(project, "gone")
    write_table(project)
    [found] = refused(project)
    assert "apps/purchasing.yml has no operation gone" in str(found.rule)


def test_the_build_refuses_it_too(project: Path) -> None:
    write_table(project, rows="partners.country")
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(project)
    assert [each.code for each in refusal.value.refusals] == [codes.PAGES_APP_ACTION]
