"""A table's rows on a hidden dimension: the page reads no hidden dimension, so
mb check refuses it before the page does (#913)."""

from pathlib import Path

import pytest
import yaml

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "semantic/models/shop.aml").write_text(
        "Model fct_stock { "
        "dimension stock_id { type: 'text' primary_key: true hidden: true } "
        "dimension warehouse { type: 'text' hidden: true } "
        "dimension shelf { type: 'text' } }\n"
        "Dataset stock { models: [fct_stock] "
        "@tag('domain:stock.items') metric number_of_items { type: 'number' } }\n"
    )
    return page_project


def hidden(root: Path, *blocks: dict[str, object]) -> list[Problem]:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {"page": "Partners overview", "sections": [{"blocks": list(blocks)}]}
        )
    )
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    return [p for p in found if p.code == "pages.hidden_dimension"]


def test_rows_on_a_hidden_dimension_are_refused_with_the_field(project: Path) -> None:
    table = {"rows": "fct_stock.warehouse", "columns": ["number_of_items"]}
    [problem] = hidden(project, {"table": table})
    assert problem.field.endswith("table.rows")
    assert problem.value == "fct_stock.warehouse"
    assert "Remove hidden: true from fct_stock.warehouse" in problem.suggestion


def test_a_bare_name_on_a_hidden_dimension_is_refused(project: Path) -> None:
    [problem] = hidden(
        project, {"table": {"rows": "warehouse", "columns": ["number_of_items"]}}
    )
    assert problem.value == "warehouse"


def test_each_split_of_rows_is_checked(project: Path) -> None:
    table = {
        "rows": [
            {"dimension": "fct_stock.shelf", "button": "Shelf"},
            {"dimension": "fct_stock.warehouse", "button": "Warehouse"},
        ],
        "columns": ["number_of_items"],
    }
    [problem] = hidden(project, {"table": table})
    assert problem.field.endswith("rows.1.dimension")


def test_rows_on_a_shown_dimension_pass_beside_a_hidden_key(project: Path) -> None:
    # The model's hidden primary key is not what the table reads its rows by.
    table = {"rows": "fct_stock.shelf", "columns": ["number_of_items"]}
    assert hidden(project, {"table": table}) == []
