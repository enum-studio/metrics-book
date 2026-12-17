from pathlib import Path

import pytest
import testkit
import yaml


@pytest.fixture
def page_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = testkit.project(tmp_path / "project")
    monkeypatch.chdir(root)
    (root / "semantic/models/partners.aml").write_text(
        "Model partners { dimension partner_id { type: 'text' primary_key: true } "
        "dimension partner { type: 'text' } "
        "dimension joined_date { type: 'date' } "
        "dimension country { type: 'text' } "
        "dimension account_manager { type: 'text' } "
        "dimension joined_date { type: 'date' } "
        "dimension latitude { type: 'number' } "
        "dimension longitude { type: 'number' } }\n"
        "Dataset sales { models: [partners] "
        "@tag('domain:sales.partners') metric number_of_partners { type: 'number' } }"
    )
    note_field = {"name": "text", "type": "text", "max": 2000}
    for relative, document in (
        (
            "records/partner_note.yml",
            {
                "entity": "partners.partner",
                "key": "partners.partner_id",
                "fields": [note_field],
                "edit": "own",
            },
        ),
        (
            "actions/add_note.yml",
            {
                "label": "Add note",
                "entity": "partners.partner",
                "fields": [note_field],
                "target": {"records": "partner_note"},
                "roles": ["account_manager"],
            },
        ),
        (
            "alerts/partner_alerts.yml",
            {
                "metric": "number_of_partners",
                "when": {"above": 10},
                "grain": "week",
                "severity": "warning",
                "notify": ["owner"],
            },
        ),
    ):
        (root / relative).parent.mkdir(exist_ok=True)
        (root / relative).write_text(yaml.safe_dump(document, sort_keys=False))
    tree = root / "semantic/metric_tree/sales/metric_tree.yml"
    tree.parent.mkdir(parents=True)
    tree.write_text(
        "roots: [number_of_partners]\n"
        "edges:\n"
        "  - parent: number_of_partners\n"
        "    operator: sum\n"
        "    children:\n"
        "      - { metric: new_partners }\n"
        "      - { metric: lost_partners, sign: -1 }\n"
        "  - parent: number_of_partners\n"
        "    operator: product\n"
        "    children: [{ metric: partner_groups }, { metric: partners_per_group }]\n"
    )
    shell = {
        "groups": [
            {
                "name": "Partners",
                "pages": [
                    "partners/overview",
                    {"page": "partners/[partner]", "badge": "number_of_partners"},
                ],
            }
        ],
        "filters": [
            {"name": "period", "kind": "period", "default": "month_to_date"},
            {"name": "country", "dimension": "partners.country"},
            {"name": "compare", "kind": "compare", "default": "prior_year"},
            {"name": "currency", "kind": "currency", "default": "EUR"},
        ],
    }
    (root / "shell.yml").write_text(yaml.safe_dump(shell))
    pages = root / "pages/partners"
    pages.mkdir(parents=True, exist_ok=True)
    (pages / "overview.yml").write_text("page: Partners overview\nsections: []\n")
    (pages / "[partner].yml").write_text("page: Partner\nsections: []\n")
    return root


@pytest.fixture
def pivot_project(page_project: Path) -> Path:
    """The page project with the ecommerce sales dataset a pivot reads."""
    (page_project / "semantic/models/ecommerce_sales.aml").write_text(
        "Model dim_ecommerce_high_level__countries { dimension shipping_country_code "
        "{ type: 'text' primary_key: true } }\n"
        "Model dim_ecommerce_high_level__channels { dimension channel "
        "{ type: 'text' primary_key: true } }\n"
        "Model dim_products_base__products { dimension product_id "
        "{ type: 'text' primary_key: true } dimension product_category "
        "{ type: 'text' } }\n"
        "Dataset ecommerce_sales { models: [dim_ecommerce_high_level__countries, "
        "dim_ecommerce_high_level__channels, dim_products_base__products] "
        "metric number_of_orders { type: 'number' } "
        "metric total_net_sales_excl_vat { type: 'number' } }\n"
    )
    # The profit lines the profit and loss block's example names.
    (page_project / "semantic/models/ecommerce_profit.aml").write_text(
        "Dataset ecommerce_profit { models: [dim_ecommerce_high_level__countries] "
        + " ".join(
            f"metric {name} {{ type: 'number' }}"
            for name in (
                "total_net_sales_on_order_lines_excl_vat",
                "total_cost_of_goods_sold_excl_vat",
                "total_gross_profit_excl_vat",
                "total_order_costs_excl_vat",
                "total_return_costs_excl_vat",
                "gross_margin_rate",
            )
        )
        + " }\n"
    )
    return page_project
