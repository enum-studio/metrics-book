"""A press on a table row's name narrows the page by a filter it lists."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

CLICK = "pages.click_filter_"


def declare_partner_filter(root: Path) -> None:
    """A second dimension filter, on the partner the rows may be."""
    path = root / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["filters"].append({"name": "partner", "dimension": "partners.partner"})
    path.write_text(yaml.safe_dump(shell))


def check(
    root: Path, table: dict[str, Any], filters: list[str] | None = None
) -> list[Problem]:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["country"] if filters is None else filters,
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def refused(problems: list[Problem]) -> list[tuple[str, str, str | None]]:
    return [
        (p.code, p.field.split(".table.")[-1], p.suggestion)
        for p in problems
        if p.code.startswith(CLICK)
    ]


def test_a_table_may_narrow_the_page_by_a_filter_the_page_lists(
    page_project: Path,
) -> None:
    table = {"rows": "partners.country", "filter": "country"}
    assert refused(check(page_project, table)) == []


def test_a_filter_may_be_named_in_the_entry_of_a_list_of_rows(
    page_project: Path,
) -> None:
    declare_partner_filter(page_project)
    table = {
        "rows": [
            {"dimension": "partners.country", "button": "Country", "filter": "country"},
            {"dimension": "partners.partner", "button": "Partner", "filter": "partner"},
        ]
    }
    assert refused(check(page_project, table, ["country", "partner"])) == []


def test_a_filter_the_page_does_not_list_is_refused_with_the_nearest_listed(
    page_project: Path,
) -> None:
    table = {"rows": "partners.country", "filter": "contry"}
    assert refused(check(page_project, table)) == [
        ("pages.click_filter_unknown", "filter", "Use country")
    ]


def test_a_filter_the_shell_has_but_the_page_leaves_out_is_refused(
    page_project: Path,
) -> None:
    table = {"rows": "partners.country", "filter": "country"}
    assert refused(check(page_project, table, ["period"])) == [
        ("pages.click_filter_unknown", "filter", "List country in the page's filters")
    ]


@pytest.mark.parametrize("name", ["partner", "period"])
def test_a_filter_on_another_dimension_is_refused_with_the_one_that_fits(
    page_project: Path, name: str
) -> None:
    declare_partner_filter(page_project)
    table = {"rows": "partners.country", "filter": name}
    assert refused(check(page_project, table, ["country", "partner", "period"])) == [
        ("pages.click_filter_dimension", "filter", "Use country")
    ]


def test_a_filter_on_no_listed_dimension_says_to_declare_one(
    page_project: Path,
) -> None:
    table = {"rows": "partners.account_manager", "filter": "country"}
    [(code, field, suggestion)] = refused(check(page_project, table))
    assert (code, field) == ("pages.click_filter_dimension", "filter")
    assert suggestion is not None
    assert "Declare a filter on partners.account_manager" in suggestion


def test_a_filter_beside_a_link_is_refused(page_project: Path) -> None:
    declare_partner_filter(page_project)
    table = {
        "rows": "partners.partner",
        "link": "partners/[partner]",
        "filter": "partner",
    }
    assert refused(check(page_project, table, ["partner"])) == [
        ("pages.click_filter_with_link", "filter", "Remove link, or remove filter")
    ]


def test_an_entry_says_where_its_own_filter_is_wrong(page_project: Path) -> None:
    declare_partner_filter(page_project)
    table = {
        "rows": [
            {"dimension": "partners.country", "button": "Country", "filter": "country"},
            {
                "dimension": "partners.partner",
                "button": "Partner",
                "link": "partners/[partner]",
                "filter": "partner",
            },
            {"dimension": "partners.account_manager", "filter": "country"},
        ]
    }
    assert [
        (code, field)
        for code, field, _ in refused(
            check(page_project, table, ["country", "partner"])
        )
    ] == [
        ("pages.click_filter_with_link", "rows.1.filter"),
        ("pages.click_filter_dimension", "rows.2.filter"),
    ]


def test_a_filter_beside_a_list_of_rows_belongs_in_an_entry(
    page_project: Path,
) -> None:
    table = {
        "rows": ["partners.country", "partners.partner"],
        "filter": "country",
    }
    found = check(page_project, table)
    assert [(p.code, p.field.split(".table.")[-1]) for p in found] == [
        ("pages.table_splits", "filter")
    ]
    assert found[0].suggestion == "Move filter into the entry of rows it narrows by"


def test_the_page_catalog_carries_a_filter_to_the_table_and_to_its_split(
    page_project: Path,
) -> None:
    declare_partner_filter(page_project)
    table = {
        "rows": [
            {"dimension": "partners.country", "button": "Country", "filter": "country"},
            {"dimension": "partners.partner", "button": "Partner", "filter": "partner"},
        ]
    }
    assert refused(check(page_project, table, ["country", "partner"])) == []
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    block = page["sections"][0]["blocks"][0]["table"]
    assert block["filter"] == "country"
    assert [(s["rows"], s["filter"]) for s in block["splits"]] == [
        ("partners.country", "country"),
        ("partners.partner", "partner"),
    ]
