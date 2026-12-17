import json
import re
from pathlib import Path

import pytest
import testkit
from testkit.reports import install_reports

from metrics_book.dataset_catalog import dataset_catalog
from metrics_book.report_catalog import report_catalog_json
from metrics_book.semantic_rules.aml import AmlReadError

EXAMPLE_METRICS = {
    "acquisition/acquisition.html": """
        ecommerce_marketing.acquisition_cost_payback_period_in_months
        ecommerce_marketing.acquisition_marketing_efficiency_ratio
        ecommerce_marketing.average_cost_per_click_excl_vat
        ecommerce_marketing.click_through_rate
        ecommerce_marketing.cost_per_thousand_impressions_excl_vat
        ecommerce_marketing.customer_acquisition_cost_excl_vat
        ecommerce_marketing.customer_lifetime_value_to_acquisition_cost_ratio
        ecommerce_marketing.marketing_efficiency_ratio
        ecommerce_marketing.platform_over_attribution_ratio
        ecommerce_marketing.platform_return_on_ad_spend
        ecommerce_marketing.return_on_ad_spend
        ecommerce_marketing.total_marketing_spend_excl_vat
    """,
    "customers/retention.html": """
        ecommerce_customers.average_365_day_gross_profit_per_new_customer_excl_vat
        ecommerce_customers.average_365_day_net_sales_per_new_customer_excl_vat
        ecommerce_customers.average_90_day_net_sales_per_new_customer_excl_vat
        ecommerce_customers.average_number_of_orders_per_customer
        ecommerce_customers.cohort_net_sales_retention_rate
        ecommerce_customers.cohort_retention_rate
        ecommerce_customers.median_days_to_second_order
        ecommerce_customers.number_of_active_customers
        ecommerce_customers.number_of_new_customers
        ecommerce_customers.number_of_returning_customers
        ecommerce_customers.repeat_purchase_rate_within_365_days
        ecommerce_customers.repeat_purchase_rate_within_90_days
        ecommerce_customers.returning_customer_rate
        ecommerce_customers.share_of_orders_with_identified_customer
    """,
    "executive/flash.html": """
        ecommerce_customers.number_of_new_customers
        ecommerce_customers.plan_number_of_new_customers
        ecommerce_customers.plan_variance_of_number_of_new_customers
        ecommerce_customers.returning_customer_rate
        ecommerce_marketing.customer_acquisition_cost_excl_vat
        ecommerce_marketing.marketing_efficiency_ratio
        ecommerce_marketing.plan_total_marketing_spend_excl_vat
        ecommerce_marketing.plan_variance_of_total_marketing_spend_excl_vat
        ecommerce_marketing.total_marketing_spend_excl_vat
        ecommerce_profit.gross_margin_rate
        ecommerce_profit.plan_total_expected_contribution_profit_excl_vat
        ecommerce_profit.plan_variance_of_total_expected_contribution_profit_excl_vat
        ecommerce_profit.total_expected_contribution_profit_excl_vat
        ecommerce_sales.average_order_value_excl_vat
        ecommerce_sales.number_of_orders
        ecommerce_sales.plan_number_of_orders
        ecommerce_sales.plan_total_net_sales_excl_vat
        ecommerce_sales.plan_variance_of_number_of_orders
        ecommerce_sales.plan_variance_of_total_net_sales_excl_vat
        ecommerce_sales.share_of_total_net_sales_excl_vat
        ecommerce_sales.total_net_sales_excl_vat
    """,
    "executive/profit.html": """
        ecommerce_profit.average_expected_contribution_profit_per_order_excl_vat
        ecommerce_profit.expected_contribution_margin_rate
        ecommerce_profit.first_order_contribution_to_acquisition_cost_ratio
        ecommerce_profit.gross_margin_rate
        ecommerce_profit.share_of_net_sales_with_cost_recorded
        ecommerce_profit.total_cost_of_goods_sold_excl_vat
        ecommerce_profit.total_expected_contribution_before_marketing_excl_vat
        ecommerce_profit.total_expected_contribution_profit_excl_vat
        ecommerce_profit.total_expected_return_losses_excl_vat
        ecommerce_profit.total_first_order_contribution_profit_excl_vat
        ecommerce_profit.total_gross_profit_excl_vat
        ecommerce_profit.total_order_costs_excl_vat
        ecommerce_profit.total_return_costs_excl_vat
        ecommerce_profit.total_shipping_revenue_excl_vat
    """,
    "operations/operations.html": """
        ecommerce_operations.complaint_rate
        ecommerce_operations.failed_delivery_rate
        ecommerce_operations.median_time_to_deliver_in_days
        ecommerce_operations.median_time_to_first_response_in_hours
        ecommerce_operations.median_time_to_resolve_complaint_in_hours
        ecommerce_operations.median_time_to_ship_in_hours
        ecommerce_operations.on_time_delivery_rate
        ecommerce_profit.total_return_costs_excl_vat
        ecommerce_returns.median_time_to_refund_in_days
        ecommerce_returns.return_rate_items
        ecommerce_returns.share_of_returns_exchanged
    """,
    "products/inventory.html": """
        ecommerce_inventory.full_price_sell_through_rate
        ecommerce_inventory.gross_margin_return_on_inventory
        ecommerce_inventory.inventory_turnover_ratio
        ecommerce_inventory.latest_share_of_variants_out_of_stock
        ecommerce_inventory.latest_total_dead_stock_value_at_cost_excl_vat
        ecommerce_inventory.latest_total_stock_value_at_cost_excl_vat
        ecommerce_inventory.latest_weeks_of_stock_cover
        ecommerce_inventory.number_of_variant_days_out_of_stock
        ecommerce_inventory.sell_through_rate
        ecommerce_inventory.total_estimated_lost_net_sales_excl_vat
    """,
    "products/merchandising.html": """
        ecommerce_inventory.full_price_sell_through_rate
        ecommerce_inventory.latest_total_stock_value_at_cost_excl_vat
        ecommerce_inventory.sell_through_rate
        ecommerce_returns.return_rate_items
        ecommerce_returns.return_rate_value
        ecommerce_returns.size_return_rate_items
        ecommerce_sales.average_markdown_depth
        ecommerce_sales.markdown_rate
        ecommerce_sales.number_of_orders
        ecommerce_sales.share_of_net_sales_at_full_price
        ecommerce_sales.share_of_orders_with_discount_code
        ecommerce_sales.share_of_total_net_sales_excl_vat
        ecommerce_sales.total_net_sales_excl_vat
    """,
    "site/funnel.html": """
        ecommerce_site.add_to_cart_rate
        ecommerce_site.average_net_sales_per_session_excl_vat
        ecommerce_site.cart_abandonment_rate
        ecommerce_site.conversion_rate
        ecommerce_site.engagement_rate
        ecommerce_site.number_of_sessions
        ecommerce_site.number_of_store_visits
        ecommerce_site.reached_checkout_rate
        ecommerce_site.store_conversion_rate
    """,
}


def test_legacy_reports_keep_their_audience_and_name_existing_datasets(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "shop", template="ecommerce")
    install_reports(root)

    result = report_catalog_json(root)

    assert result.isascii()
    reports = json.loads(result)["reports"]
    assert len(reports) == 8
    assert [report["path"] for report in reports] == sorted(
        report["path"] for report in reports
    )
    for report in reports:
        html = (root / "semantic/apps" / report["path"]).read_text()
        lede = re.search(r'<p class="caption">(.*?)</p>', html, re.DOTALL)
        assert lede is not None
        sentence = " ".join(lede[1].split()).split(".")[0] + "."
        assert report["description"] == sentence.replace(
            ", set against the same days last year", ""
        )
    assert all(report["audience"] == ["viewer"] for report in reports)
    dataset_names = {dataset["name"] for dataset in dataset_catalog(root)}
    assert all(
        dataset in dataset_names for report in reports for dataset in report["datasets"]
    )
    assert {report["path"]: report["metrics"] for report in reports} == {
        f"fixtures/ecommerce/{path}": metrics.split()
        for path, metrics in EXAMPLE_METRICS.items()
    }


def test_a_report_with_a_non_literal_query_is_refused(tmp_path: Path) -> None:
    report = tmp_path / "semantic/apps/sales/overview.html"
    report.parent.mkdir(parents=True)
    report.write_text("app.createQuery('sales', {dataset: 'sales', aql: getAql()});\n")
    (report.parent / "_meta.yaml").write_text(
        "apps:\n  overview.html:\n    name: Overview\n    audience: [viewer]\n"
    )

    with pytest.raises(AmlReadError, match="literal"):
        report_catalog_json(tmp_path)


def test_report_metrics_belong_to_each_declarations_dataset(tmp_path: Path) -> None:
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (tmp_path / "semantic/sales.dataset.aml").write_text(
        "Dataset sales { metric total {} metric count {} metric filtered {} "
        "metric quoted {} metric commented {} metric unused {} }"
    )
    (tmp_path / "semantic/returns.dataset.aml").write_text(
        "Dataset returns { metric total {} metric count {} metric filtered {} "
        "metric quoted {} metric commented {} metric unused {} }"
    )
    (apps / "_meta.yaml").write_text(
        "apps:\n  overview.html:\n    name: Overview\n    audience: [viewer]\n"
        "    owner: data@example.com\n  filters.html:\n    name: Filters\n"
        "    audience: [viewer]\n    owner: data@example.com\n"
    )
    (apps / "overview.html").write_text(
        """app.createQuery('sales', {dataset: 'sales', aql: `
          explore { measures { total, label: 'quoted', other: "quoted" }
            // commented
            /* commented and unused */
          }
        `});
        app.createQuery('returns', {dataset: 'returns', aql: `
          explore { measures { count } }
        `});
        app.createFilter('minimum', {dataset: 'sales', field: 'filtered'});
        """
    )
    (apps / "filters.html").write_text(
        "app.createFilter('minimum', {dataset: 'returns', field: 'filtered'});"
    )

    reports = json.loads(report_catalog_json(tmp_path))["reports"]

    assert {report["path"]: report["metrics"] for report in reports} == {
        "filters.html": ["returns.filtered"],
        "overview.html": ["returns.count", "sales.filtered", "sales.total"],
    }


def test_metric_alias_is_not_listed_as_a_report_dependency(tmp_path: Path) -> None:
    semantic = tmp_path / "semantic"
    apps = semantic / "apps"
    apps.mkdir(parents=True)
    (semantic / "sales.dataset.aml").write_text(
        "Dataset sales { metric total_net_sales {} metric number_of_orders {} }"
    )
    (apps / "_meta.yaml").write_text(
        "apps:\n  overview.html:\n    audience: [viewer]\n    owner: data@example.com\n"
    )
    (apps / "overview.html").write_text(
        "app.createQuery('sales', {dataset: 'sales', aql: `explore { measures { "
        "total_net_sales: number_of_orders } }`});"
    )

    reports = json.loads(report_catalog_json(tmp_path))["reports"]

    assert reports[0]["metrics"] == ["sales.number_of_orders"]


def test_unlisted_report_names_the_metadata_that_must_list_it(tmp_path: Path) -> None:
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    report = apps / "unlisted.html"
    report.write_text("<!doctype html>")
    meta = apps / "_meta.yaml"
    meta.write_text("apps: {}\n")

    with pytest.raises(AmlReadError) as failure:
        report_catalog_json(tmp_path)

    assert str(report) in str(failure.value)
    assert str(meta) in str(failure.value)
    assert "list" in str(failure.value)


def test_report_folder_keeps_its_name_and_order(tmp_path: Path) -> None:
    apps = tmp_path / "semantic/apps"
    (apps / "executive").mkdir(parents=True)
    (apps / "_meta.yaml").write_text(
        "folders:\n  executive: {name: Leadership, order: 2}\n"
    )
    (apps / "executive/_meta.yaml").write_text(
        "apps:\n  flash.html: {audience: [viewer], owner: data@example.com, order: 3}\n"
    )
    (apps / "executive/flash.html").write_text("<!doctype html>")
    report = json.loads(report_catalog_json(tmp_path))["reports"][0]
    assert report["order"] == 3
    assert report["folder"] == {"path": "executive", "label": "Leadership", "order": 2}


def test_malformed_folder_metadata_names_the_file(tmp_path: Path) -> None:
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    meta = apps / "_meta.yaml"
    meta.write_text("folders: [\n")
    with pytest.raises(AmlReadError, match=r"_meta.yaml:2:"):
        report_catalog_json(tmp_path)


def test_invalid_report_image_cannot_be_baked(tmp_path: Path) -> None:
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "_meta.yaml").write_text(
        "apps:\n  flash.html: {audience: [viewer], owner: data@example.com}\n"
    )
    (apps / "flash.html").write_text(
        '<head><meta name="description" content="Sales">'
        '<meta property="og:image" content="https://exa mple.com/x.png"></head>'
    )
    with pytest.raises(AmlReadError, match=r"og:image.*HTTPS"):
        report_catalog_json(tmp_path)


def test_a_report_carries_what_it_declares_and_nothing_when_it_declares_nothing(
    tmp_path: Path,
) -> None:
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    entry = "{audience: [viewer], owner: data@example.com%s}"
    (tmp_path / "actions").mkdir()
    (tmp_path / "actions/log_note.yml").write_text("label: Log note\nconfirm: true\n")
    # An action that calls a connection is asked about, whatever its file says.
    (tmp_path / "actions/notify.yml").write_text(
        "label: Notify\nconfirm: false\ntarget: {connection: crm, operation: send}\n"
    )
    declared = (
        ", actions: [log_note, notify], records: [note], "
        "link: 'stores/[store]', links: ['p/[p]']"
    )
    (apps / "_meta.yaml").write_text(
        f"apps:\n  a.html: {entry % declared}\n  b.html: {entry % ''}\n"
    )
    for name in ("a.html", "b.html"):
        (apps / name).write_text("<!doctype html>")
    first, second = json.loads(report_catalog_json(tmp_path))["reports"]
    assert (first["actions"], first["link"], first["links"]) == (
        [
            {"name": "log_note", "label": "Log note", "confirm": True},
            {"name": "notify", "label": "Notify", "confirm": True},
        ],
        "stores/[store]",
        ["p/[p]"],
    )
    assert first["records"] == ["note"]
    assert not {"actions", "records", "link", "links"} & second.keys()
