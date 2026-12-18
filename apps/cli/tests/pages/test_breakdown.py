"""A tile's breakdown: one named in metric_values.yml, resolved by the catalog."""

import json
from pathlib import Path
from typing import Any

import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

COUNTRY = "dim_ecommerce_high_level__countries.shipping_country_code"
CATEGORY = "dim_products_base__products.product_category"
VALUES = {
    "value_order": {COUNTRY: ["DK", "SE"]},
    "datasets": {
        "ecommerce_sales": {"breakdowns": {"country": COUNTRY, "category": CATEGORY}}
    },
    "metrics": {
        "ecommerce_sales.number_of_orders": {"breakdowns": ["country", "category"]},
        "ecommerce_sales.total_net_sales_excl_vat": {"breakdowns": ["country"]},
    },
}


def write(root: Path, tiles: dict[str, Any]) -> None:
    document = {
        "page": "Sales overview",
        "filters": ["period"],
        "sections": [{"blocks": [{"kpi_tiles": tiles}]}],
    }
    (root / "pages/sales").mkdir(exist_ok=True)
    (root / "pages/sales/overview.yml").write_text(yaml.safe_dump(document))
    (root / "semantic/metric_values.yml").write_text(yaml.safe_dump(VALUES))


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def test_the_catalog_takes_a_breakdowns_field_and_order_from_metric_values(
    pivot_project: Path,
) -> None:
    write(
        pivot_project,
        {
            "title": "Scale",
            "breakdown": "country",
            "metrics": [
                "total_net_sales_excl_vat",
                {"metric": "number_of_orders", "breakdown": "category"},
                {"metric": "number_of_orders", "breakdown": "none"},
            ],
        },
    )
    assert findings(pivot_project) == []
    catalog = json.loads(page_catalog_json(pivot_project))
    page = next(p for p in catalog["pages"] if p["path"] == "sales/overview")
    tiles = page["sections"][0]["blocks"][0]["kpi_tiles"]
    assert "breakdown" not in tiles
    assert tiles["metrics"] == [
        {
            "metric": "total_net_sales_excl_vat",
            "dataset": "ecommerce_sales",
            "breakdown": {"by": COUNTRY, "order": ["DK", "SE"]},
        },
        {
            "metric": "number_of_orders",
            "dataset": "ecommerce_sales",
            "breakdown": {"by": CATEGORY, "order": []},
        },
        {"metric": "number_of_orders", "dataset": "ecommerce_sales"},
    ]


def test_the_catalog_carries_the_names_of_stored_values(pivot_project: Path) -> None:
    write(pivot_project, {"metrics": ["number_of_orders"]})
    names = {"shoes": "Shoes & Boots"}
    (pivot_project / "semantic/metric_values.yml").write_text(
        yaml.safe_dump(VALUES | {"value_names": {CATEGORY: names}})
    )
    catalog = json.loads(page_catalog_json(pivot_project))
    named = {entry["field"]: entry for entry in catalog["value_names"]}
    assert named[CATEGORY]["names"] == names
    assert "ecommerce_sales" in named[CATEGORY]["datasets"]
    # The countries' primary key: its values may be ids, as a customer id is,
    # but a field called customer_id says so itself.
    assert named[COUNTRY]["key"] is True
    assert not [field for field in named if field.endswith("_id")]


def test_a_breakdown_the_metric_does_not_offer_is_refused(pivot_project: Path) -> None:
    write(
        pivot_project,
        {
            "breakdown": "category",
            "metrics": ["number_of_orders", "total_net_sales_excl_vat"],
        },
    )
    [problem] = findings(pivot_project)
    assert problem.code == "pages.breakdown_not_offered"
    assert problem.value == "total_net_sales_excl_vat by category"
    assert problem.suggestion == (
        "Give total_net_sales_excl_vat a breakdown of its own: country, none; or add "
        "category under datasets.ecommerce_sales.breakdowns and to "
        "metrics.ecommerce_sales.total_net_sales_excl_vat.breakdowns"
    )


def test_an_unknown_metric_in_an_entry_is_refused(pivot_project: Path) -> None:
    write(pivot_project, {"metrics": [{"metric": "number_of_order"}]})
    [problem] = findings(pivot_project)
    assert problem.code == "pages.unknown_metric"
    assert problem.suggestion == "number_of_orders"
