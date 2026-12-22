"""A column's role in a drawn table: what a script reads it as."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "semantic/models/shop.aml").write_text(
        "Model fct_comparisons { "
        "dimension row_id { type: 'text' primary_key: true } "
        "dimension figure { type: 'text' } "
        "dimension this_value { type: 'number' } "
        "dimension low { type: 'number' } "
        "dimension high { type: 'number' } "
        "dimension healthy_from { type: 'number' } "
        "dimension healthy_to { type: 'number' } "
        "dimension group_name { type: 'text' } "
        "dimension peers { type: 'number' } "
        "dimension is_small { type: 'truefalse' } "
        "dimension small_why { type: 'text' } }\n"
        "Dataset shop { models: [fct_comparisons] "
        "metric number_of_rows { type: 'number' } }\n"
    )
    return page_project


def column(name: str, role: str | None = None) -> dict[str, Any]:
    return {"dimension": f"fct_comparisons.{name}", **({"role": role} if role else {})}


def table(columns: list[dict[str, Any]], draw: bool = True) -> dict[str, Any]:
    return {
        "table": {
            "rows": "fct_comparisons.row_id",
            "dataset": "shop",
            "columns": columns,
            **({"draw": "comparison"} if draw else {}),
        }
    }


def findings(root: Path, block: dict[str, Any]) -> list[Problem]:
    (root / "blocks").mkdir(exist_ok=True)
    (root / "blocks/comparison.js").write_text("document.body.append('x');\n")
    (root / "pages/sales").mkdir(exist_ok=True)
    (root / "pages/sales/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Sales overview",
                "filters": ["period"],
                "sections": [{"blocks": [block]}],
            }
        )
    )
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code.startswith("pages.column_role")
    ]


FULL = [
    column("figure", "metric"),
    column("this_value", "own"),
    column("low", "low"),
    column("high", "high"),
    column("healthy_from", "healthy_low"),
    column("healthy_to", "healthy_high"),
    column("group_name", "group"),
    column("peers", "count"),
    column("is_small", "small"),
    column("small_why", "small_reason"),
]


def test_a_drawn_table_may_give_each_column_one_role(project: Path) -> None:
    assert findings(project, table(FULL)) == []


def test_a_role_is_in_the_catalog_for_the_web_app_to_hand_over(
    project: Path,
) -> None:
    assert findings(project, table(FULL)) == []
    catalog = json.loads(page_catalog_json(project))
    page = next(p for p in catalog["pages"] if p["path"] == "sales/overview")
    columns = page["sections"][0]["blocks"][0]["table"]["columns"]
    assert [entry.get("role") for entry in columns] == [
        "metric",
        "own",
        "low",
        "high",
        "healthy_low",
        "healthy_high",
        "group",
        "count",
        "small",
        "small_reason",
    ]


def test_a_role_on_a_table_nothing_draws_is_refused(project: Path) -> None:
    [found] = findings(project, table([column("this_value", "own")], draw=False))
    assert found.code == "pages.column_role_needs_draw"
    assert found.value == "own"


def test_two_columns_cannot_share_a_role(project: Path) -> None:
    [found] = findings(
        project,
        table(
            [column("low", "low"), column("high", "high"), column("this_value", "low")]
        ),
    )
    assert found.code == "pages.column_role_repeated"
    assert found.field == "sections.0.blocks.0.table.columns.2.role"


@pytest.mark.parametrize(
    ("columns", "named"),
    [
        ([column("low", "low")], "low"),
        ([column("high", "high")], "high"),
        ([column("healthy_from", "healthy_low")], "healthy_low"),
        ([column("healthy_to", "healthy_high")], "healthy_high"),
    ],
)
def test_half_of_a_range_or_of_healthy_limits_is_refused(
    project: Path, columns: list[dict[str, Any]], named: str
) -> None:
    [found] = findings(project, table(columns))
    assert found.code == "pages.column_role_pair"
    assert found.value == named


def test_an_unknown_role_is_refused_by_the_schema(project: Path) -> None:
    from metrics_book.project import ProjectError
    from metrics_book.project.pages import load_pages

    # The role check does not name it (that is the schema's), so it finds nothing.
    assert findings(project, table([column("low", "centre")])) == []
    with pytest.raises(ProjectError, match=r"table\.columns\[0\]"):
        load_pages(project)
    # Every role of the list loads, so it is the unknown name that is refused
    # (before roles, the schema refused them all).
    for role in ("metric", "own", "low", "high", "group", "count", "small"):
        findings(project, table([column("low", role)]))
        assert "sales/overview" in [page.path for page in load_pages(project)]
