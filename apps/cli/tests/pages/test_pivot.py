"""The pivot block: mb check's refusals and the page catalog's dataset."""

import json
from pathlib import Path

import pytest
import yaml

from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

COUNTRIES = "dim_ecommerce_high_level__countries"
PRODUCTS = "dim_products_base__products"
SESSIONS = "fct_web_analytics_base__daily_sessions"
ROWS = f"{COUNTRIES}.shipping_country_code"
COLUMNS = f"{PRODUCTS}.product_category"

# Beside the sales dataset the pivot_project fixture writes: a second and
# third dataset over the same models with a metric of their own, and a model
# no dataset shares with the countries.
SITE = (
    f"Model {SESSIONS} {{ dimension daily_sessions_sk "
    "{ type: 'text' primary_key: true } "
    "dimension channel { type: 'text' } }\n"
    f"Dataset ecommerce_marketing {{ models: [{COUNTRIES}, {PRODUCTS}] "
    "metric total_net_sales_excl_vat { type: 'number' } }\n"
    f"Dataset ecommerce_profit {{ models: [{COUNTRIES}, {PRODUCTS}] "
    "metric total_net_sales_excl_vat { type: 'number' } }\n"
    f"Dataset ecommerce_site {{ models: [{SESSIONS}] "
    "metric number_of_sessions { type: 'number' } }"
)


def write_pivot(root: Path, pivot: dict[str, object]) -> None:
    document = {
        "page": "Sales overview",
        "filters": ["period"],
        "sections": [{"blocks": [{"pivot": pivot}]}],
    }
    (root / "pages/sales").mkdir(exist_ok=True)
    (root / "pages/sales/overview.yml").write_text(yaml.safe_dump(document))


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def pivot_of(root: Path) -> dict[str, object]:
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == "sales/overview")
    block: dict[str, object] = page["sections"][0]["blocks"][0]["pivot"]
    return block


BASE = {"rows": ROWS, "columns": COLUMNS}


def test_a_pivot_one_dataset_answers_passes_and_the_catalog_names_it(
    pivot_project: Path,
) -> None:
    write_pivot(pivot_project, {**BASE, "metrics": ["number_of_orders"]})
    assert findings(pivot_project) == []
    pivot = pivot_of(pivot_project)
    assert pivot["dataset"] == "ecommerce_sales"
    assert pivot["metrics"] == [
        {"metric": "number_of_orders", "dataset": "ecommerce_sales"}
    ]
    assert pivot["columns"] == COLUMNS


def test_a_pivot_refuses_unknown_dimensions_and_metrics(pivot_project: Path) -> None:
    write_pivot(
        pivot_project,
        {
            "rows": f"{COUNTRIES}.shipping_country_cod",
            "columns": COLUMNS,
            "metrics": ["nope"],
        },
    )
    problems = {p.code: p for p in findings(pivot_project)}
    assert problems["pages.unknown_dimension"].field.endswith(".pivot.rows")
    assert problems["pages.unknown_dimension"].suggestion == ROWS
    assert problems["pages.unknown_metric"].field.endswith(".pivot.metrics.0")
    # Unknown names are refused once; the dataset rule waits for real names.
    assert "pages.pivot_dataset" not in problems


def test_a_pivot_refuses_the_same_dimension_twice(pivot_project: Path) -> None:
    write_pivot(
        pivot_project,
        {
            "rows": ROWS,
            "columns": ROWS,
            "metrics": ["number_of_orders"],
        },
    )
    [problem] = findings(pivot_project)
    assert problem.code == "pages.pivot_same_dimension"
    assert problem.field.endswith(".pivot.columns")
    assert problem.value == ROWS
    assert "two different dimensions" in problem.rule
    assert "table" in problem.suggestion


def test_a_pivot_several_datasets_answer_must_name_one(pivot_project: Path) -> None:
    (pivot_project / "semantic/models/site.aml").write_text(SITE)
    write_pivot(pivot_project, {**BASE, "metrics": ["total_net_sales_excl_vat"]})
    [problem] = findings(pivot_project)
    assert problem.code == "pages.pivot_dataset"
    assert problem.field.endswith(".pivot.dataset")
    assert problem.value == "ecommerce_marketing, ecommerce_profit, ecommerce_sales"
    assert problem.suggestion == (
        "Set dataset to ecommerce_marketing or ecommerce_profit or ecommerce_sales"
    )
    with pytest.raises(RefusalError):
        page_catalog_json(pivot_project)

    write_pivot(
        pivot_project,
        {
            **BASE,
            "metrics": ["total_net_sales_excl_vat"],
            "dataset": "ecommerce_marketing",
        },
    )
    assert findings(pivot_project) == []
    assert pivot_of(pivot_project)["metrics"] == [
        {"metric": "total_net_sales_excl_vat", "dataset": "ecommerce_marketing"}
    ]


def test_a_pivot_refuses_a_metric_no_dataset_of_its_dimensions_holds(
    pivot_project: Path,
) -> None:
    (pivot_project / "semantic/models/site.aml").write_text(SITE)
    write_pivot(
        pivot_project,
        {
            **BASE,
            "metrics": ["number_of_orders", "number_of_sessions"],
            "dataset": "ecommerce_sales",
        },
    )
    [problem] = findings(pivot_project)
    assert problem.code == "pages.pivot_dataset"
    assert problem.field.endswith(".pivot.metrics")
    assert problem.value == "number_of_orders, number_of_sessions"
    assert (
        "ecommerce_marketing or ecommerce_profit or ecommerce_sales"
        in problem.suggestion
    )


def test_a_pivot_refuses_dimensions_no_dataset_shares(pivot_project: Path) -> None:
    (pivot_project / "semantic/models/site.aml").write_text(SITE)
    write_pivot(
        pivot_project,
        {
            "rows": ROWS,
            "columns": f"{SESSIONS}.channel",
            "metrics": ["number_of_sessions"],
        },
    )
    [problem] = findings(pivot_project)
    assert problem.code == "pages.pivot_dataset"
    assert problem.field.endswith(".pivot.columns")
    assert problem.value == f"{SESSIONS}.channel"
    assert (
        "ecommerce_marketing or ecommerce_profit or ecommerce_sales"
        in problem.suggestion
    )
