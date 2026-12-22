"""The metrics a drawn table lists: figures its rows are, of its own dataset."""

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
        "Model fct_figures { "
        "dimension row_id { type: 'text' primary_key: true } "
        "dimension figure { type: 'text' } }\n"
        "Dataset shop { models: [fct_figures] "
        "@tag('domain:shop.figures') metric number_of_rows { type: 'number' } "
        "@tag('domain:shop.figures') metric number_of_figures { type: 'number' } }\n"
        "Dataset other { models: [fct_figures] "
        "@tag('domain:other.figures') metric number_of_others { type: 'number' } }\n"
    )
    return page_project


def table(**more: Any) -> dict[str, Any]:
    return {
        "table": {
            "rows": "fct_figures.row_id",
            "dataset": "shop",
            "columns": [{"dimension": "fct_figures.figure"}],
            "draw": "comparison",
            **more,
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
        if found.code != "blocks.unused_script"
    ]


def test_a_drawn_table_may_list_metrics_of_its_dataset(project: Path) -> None:
    block = table(metrics=["shop.number_of_rows", "shop.number_of_figures"])
    assert findings(project, block) == []
    catalog = json.loads(page_catalog_json(project))
    page = next(p for p in catalog["pages"] if p["path"] == "sales/overview")
    listed = page["sections"][0]["blocks"][0]["table"]["metrics"]
    assert [(m["dataset"], m["metric"]) for m in listed] == [
        ("shop", "number_of_rows"),
        ("shop", "number_of_figures"),
    ]


def test_a_table_nothing_draws_takes_no_metrics(project: Path) -> None:
    block = table(metrics=["shop.number_of_rows"])
    del block["table"]["draw"]
    [found] = findings(project, block)
    assert found.code == "pages.table_metrics_need_draw"


def test_the_table_must_name_the_dataset_the_metrics_are_of(project: Path) -> None:
    block = table(metrics=["shop.number_of_rows"])
    del block["table"]["dataset"]
    [found] = findings(project, block)
    assert found.code == "pages.table_metrics_need_dataset"


def test_a_metric_of_another_dataset_is_refused(project: Path) -> None:
    [found] = findings(project, table(metrics=["other.number_of_others"]))
    assert found.code == "pages.unknown_metric"
    assert found.value == "other.number_of_others"


def test_a_metric_the_project_does_not_have_is_refused_with_the_nearest(
    project: Path,
) -> None:
    [found] = findings(project, table(metrics=["shop.number_of_row"]))
    assert found.code == "pages.unknown_metric"
    assert "shop.number_of_rows" in found.suggestion


def test_a_metric_named_twice_is_refused_by_the_schema(project: Path) -> None:
    [found] = findings(
        project, table(metrics=["shop.number_of_rows", "shop.number_of_rows"])
    )
    assert found.code == "semantic_document"
    assert found.field == "sections.0.blocks.0.table.metrics"
