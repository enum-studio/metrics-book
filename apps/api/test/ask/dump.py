"""Prints a project's built page catalog and semantic nodes as JSON.

The Ask AI harness reads a project through the same two builders the product
does: `mb build`'s page catalog and the runner's semantic loader. It needs no
warehouse. The values a filter would list are not in it: they are taken from
the sample shop's own dbt tests and generator, to stand in for the query the
product makes.
"""

import dataclasses
import importlib
import json
import sys
from pathlib import Path

import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book_runner.catalog.semantic import read_semantic


def listed_values(root: Path) -> dict[str, list[str]]:
    """Values by `model.field`, and by bare field name for the generator's."""
    values: dict[str, list[str]] = {}
    for file in (root / "transform/models").rglob("marts.yml"):
        for model in yaml.safe_load(file.read_text()).get("models", []):
            for column in model.get("columns", []):
                for test in column.get("data_tests") or []:
                    if not isinstance(test, dict) or "accepted_values" not in test:
                        continue
                    rule = test["accepted_values"]
                    given = (rule.get("arguments") or rule).get("values")
                    if isinstance(given, list):
                        values[f"{model['name']}.{column['name']}"] = given
    # A field with no test of its own holds what its namesakes are tested for.
    for key, given in list(values.items()):
        held = values.setdefault(key.split(".", 1)[1], [])
        held.extend(each for each in given if each not in held)
    sys.path.insert(0, str(root / "sample_data"))
    catalog = importlib.import_module("sample_ecommerce.catalog")
    cities = importlib.import_module("sample_ecommerce.cities")
    marketing = importlib.import_module("sample_ecommerce.marketing")
    orders = importlib.import_module("sample_ecommerce.orders")
    service = importlib.import_module("sample_ecommerce.service")
    values["brand"] = list(catalog.BRANDS)
    values["product_category"] = list(catalog.CATEGORIES)
    values["product_subcategory"] = [
        each for held in catalog.CATEGORIES.values() for each in held
    ]
    values["shipping_city"] = [each for held in cities.CITIES.values() for each in held]
    values["device"] = list(marketing.DEVICE_SESSIONS)
    values["cancellation_reason"] = list(orders.CANCEL_REASONS)
    values["complaint_category"] = list(service.COMPLAINT_CATEGORIES)
    values["contact_channel"] = list(service.CONTACT_CHANNELS)
    values["campaign_name"] = [c.campaign_name for c in marketing.CAMPAIGNS]
    values["first_order_main_product_category"] = list(catalog.CATEGORIES)
    values["order_cost_type"] = ["shipping_out", "packaging", "payment_fees"]
    return values


def main() -> None:
    root = Path(sys.argv[1]).resolve()
    nodes = [dataclasses.asdict(node) for node in read_semantic(root).nodes.values()]
    catalog = json.loads(page_catalog_json(root))
    json.dump(
        {"catalog": catalog, "nodes": nodes, "listed": listed_values(root)},
        sys.stdout,
        default=list,
    )


if __name__ == "__main__":
    main()
