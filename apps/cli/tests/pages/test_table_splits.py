"""A table whose rows the reader switches, and a column's change."""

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

PARTNER = {
    "dimension": "partners.partner",
    "button": "Partner",
    "label": "partners.country",
    "link": "partners/[partner]",
}
COUNT = "number_of_partners"


@pytest.fixture
def dated_project(page_project: Path) -> Path:
    """Partners dated by a field, so their count compares two periods, and a
    second dataset whose metric has no date."""
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.partner_id\n"
    )
    (page_project / "semantic/models/costs.aml").write_text(
        "Dataset costs { models: [partners] metric total_cost { type: 'number' } }"
    )
    return page_project


def write_table(root: Path, table: dict[str, Any]) -> None:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def check(root: Path, table: dict[str, Any]) -> list[Problem]:
    write_table(root, table)
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def places(problems: list[Problem]) -> list[tuple[str, str]]:
    return [(p.code, p.field.split(".table.")[-1]) for p in problems]


def test_a_table_offers_several_dimensions_with_their_own_label_and_link(
    dated_project: Path,
) -> None:
    table = {
        "rows": [PARTNER, "partners.country"],
        "columns": [
            {"metric": COUNT, "change": "percent", "change_min": 10},
            "total_cost",
        ],
        "sort": f"{COUNT}.change",
        "totals": True,
    }
    assert check(dated_project, table) == []


@pytest.mark.parametrize(
    ("table", "expected"),
    [
        (
            {"rows": ["partners.country", "partners.country"]},
            ("pages.table_splits", "rows.1"),
        ),
        (
            {"rows": [PARTNER, {"dimension": "partners.country", "button": "Partner"}]},
            ("pages.table_splits", "rows.1.button"),
        ),
        ({"label": "partners.country"}, ("pages.table_splits", "label")),
        ({"link": "partners/[partner]"}, ("pages.table_splits", "link")),
        (
            {"segments": {"partners.country": ["DK"]}},
            ("pages.table_splits", "segments"),
        ),
        ({"actions": ["add_note"]}, ("pages.table_splits", "actions")),
        ({"columns": ["partners.country"]}, ("pages.table_splits", "columns.0")),
        (
            {"columns": [{"record": "partner_note", "show": "count"}]},
            ("pages.table_splits", "columns.0"),
        ),
        (
            {"rows": [PARTNER, "partners.contry"]},
            ("pages.unknown_dimension", "rows.1"),
        ),
        (
            {
                "rows": [
                    "partners.partner",
                    {**PARTNER, "dimension": "partners.country"},
                ]
            },
            ("pages.link_parameter", "rows.1.dimension"),
        ),
        (
            {"rows": ["partners.country", {**PARTNER, "label": "partners.nme"}]},
            ("pages.unknown_dimension", "rows.1.label"),
        ),
        (
            {"rows": ["partners.country", {**PARTNER, "link": "partners/overviw"}]},
            ("pages.unknown_page", "rows.1.link"),
        ),
        ({"sort": f"{COUNT}.change"}, ("pages.table_sort", "sort")),
        (
            {"columns": [{"metric": COUNT, "change_min": 5}]},
            ("pages.table_change", "columns.0.change_min"),
        ),
        (
            {"columns": [COUNT, {"metric": "total_cost", "change": "number"}]},
            ("pages.table_change", "columns.1.change"),
        ),
    ],
)
def test_check_names_the_place_a_split_table_is_wrong(
    dated_project: Path, table: dict[str, Any], expected: tuple[str, str]
) -> None:
    base = {"rows": [PARTNER, "partners.country"], "columns": [COUNT]}
    assert places(check(dated_project, {**base, **table})) == [expected]


def test_a_dataset_that_holds_one_split_only_is_named_with_the_field_it_lacks(
    dated_project: Path,
) -> None:
    (dated_project / "semantic/models/managers.aml").write_text(
        "Model managers { dimension manager_id { type: 'text' primary_key: true } "
        "dimension team { type: 'text' } }\n"
        "Dataset staff { models: [partners, managers] "
        "metric number_of_visits { type: 'number' } }"
    )
    problems = check(
        dated_project,
        {
            "rows": ["partners.country", "managers.team"],
            "columns": ["number_of_visits", COUNT],
        },
    )
    assert places(problems) == [("pages.table_dataset", "columns.1")]
    assert "managers.team" in problems[0].rule


@pytest.mark.parametrize(
    "table",
    [
        {"rows": ["partners.country"]},
        {"rows": [f"partners.field_{n}" for n in range(7)]},
        {"rows": [{"button": "Country"}, "partners.partner"]},
        {
            "rows": [
                {"dimension": "partners.country", "button": " "},
                "partners.partner",
            ]
        },
        {"rows": "partners.country", "columns": [{"metric": COUNT, "change": "ratio"}]},
        {
            "rows": "partners.country",
            "columns": [{"metric": COUNT, "change": "percent", "change_min": 0}],
        },
    ],
)
def test_the_page_format_refuses_a_list_or_a_change_it_does_not_know(
    page_project: Path, table: dict[str, Any]
) -> None:
    write_table(page_project, table)
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_pages(page_project)


def test_the_catalog_opens_a_table_on_its_first_split_and_lists_them_all(
    dated_project: Path,
) -> None:
    write_table(
        dated_project,
        {
            "rows": [{"dimension": "partners.country", "button": "Country"}, PARTNER],
            "columns": [{"metric": COUNT, "change": "percent", "change_min": 10}],
        },
    )
    pages = {
        page["path"]: page
        for page in json.loads(page_catalog_json(dated_project))["pages"]
    }
    table = pages["partners/overview"]["sections"][0]["blocks"][0]["table"]
    country = {"rows": "partners.country", "button": "Country", "dataset": "sales"}
    partner = {
        "rows": "partners.partner",
        "button": "Partner",
        "label": "partners.country",
        "link": "partners/[partner]",
        "dataset": "sales",
    }
    assert table["splits"] == [country, partner]
    assert (table["rows"], table["dataset"]) == ("partners.country", "sales")
    assert "label" not in table
    assert "link" not in table
    assert table["columns"] == [
        {"dataset": "sales", "metric": COUNT, "change": "percent", "change_min": 10}
    ]
    # The entity page a split opens takes its names from that split.
    assert pages["partners/[partner]"]["entity_label"]["dimension"] == (
        "partners.country"
    )
