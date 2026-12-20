"""dlt source `sample_ecommerce`: three years of an omnichannel retailer, generated.

docs/design/sample_data.md is the contract: the resources, their columns, the
sizes at scale 1 and the patterns the template's metrics look for.
"""

import random
from collections import Counter
from collections.abc import Iterable, Iterator
from datetime import UTC, date, datetime, timedelta
from typing import Any

import dlt
from dlt.common.schema.typing import TColumnSchema, TTableSchemaColumns
from dlt.extract.items import DataItemWithMeta
from dlt.extract.resource import DltResource

from . import (
    after_sale,
    catalog,
    cities,
    exchange_rates,
    inventory,
    marketing,
    orders,
    planning,
    service,
)
from .history import HISTORY_DAYS, ONLINE_CHANNEL_WEIGHTS, History, excl_vat

type Rows = list[dict[str, Any]]

PAGE_ROWS = 1000
PRIMARY_KEYS: dict[str, str | tuple[str, ...]] = {
    "customers": "customer_id",
    "products": "product_id",
    "variants": "variant_id",
    "orders": "order_id",
    "order_lines": "order_line_id",
    "refunds": "refund_id",
    "returns": "return_id",
    "fulfillments": "fulfillment_id",
    "ad_spend": ("date", "platform", "campaign_id"),
    "web_sessions": ("date", "channel", "device"),
    "inventory_snapshots": ("snapshot_date", "variant_id", "warehouse_id"),
    "stock_receipts": "receipt_id",
    "complaints": "complaint_id",
    "store_visits": ("date", "location_id"),
    "budget": ("month_start_date", "metric"),
    "rates": ("date", "currency"),
}
MONEY = {
    "variants": ("price", "unit_cost"),
    "orders": (
        "subtotal_price",
        "total_discounts",
        "total_shipping_price",
        "total_tax",
        "total_price",
        "transaction_fee",
    ),
    "order_lines": ("original_unit_price", "unit_price", "total_discount"),
    "refunds": ("shipping_refund_amount",),
    "returns": ("return_shipping_cost", "handling_cost"),
    "fulfillments": ("shipping_cost", "packaging_cost"),
    "ad_spend": ("spend", "platform_conversion_value"),
    "inventory_snapshots": ("unit_cost",),
    "stock_receipts": ("unit_cost",),
    # Amounts and counts: the plan for the two counts shares the column.
    "budget": ("value",),
}
TIMESTAMPS = {
    "customers": ("created_at", "updated_at"),
    "products": ("created_at", "updated_at"),
    "variants": ("created_at", "updated_at"),
    "orders": ("created_at", "updated_at", "cancelled_at"),
    "refunds": ("created_at",),
    "returns": ("requested_at", "received_at"),
    "fulfillments": ("created_at", "delivered_at"),
    "stock_receipts": ("received_at",),
    "complaints": ("created_at", "first_response_at", "resolved_at"),
}
DATES = {
    "fulfillments": ("promised_delivery_date",),
    "ad_spend": ("date",),
    "web_sessions": ("date",),
    "inventory_snapshots": ("snapshot_date",),
    "store_visits": ("date",),
    "budget": ("month_start_date",),
    "rates": ("date",),
}
# Text columns that cannot always be inferred from a small run.
TEXT = {
    "variants": ("size",),
    "orders": (
        "customer_id",
        "location_id",
        "landing_utm_source",
        "landing_utm_medium",
        "landing_utm_campaign",
        "cancel_reason",
    ),
    "complaints": (
        "complaint_id",
        "order_id",
        "category",
        "contact_channel",
    ),
}
# Rates keep six decimals, more than money's four.
RATES = {"rates": ("rate",)}


# A list inside a row, an order's discount codes or a refund's lines, loads as
# one JSON column on its row, and dbt staging unnests it (docs/standards/
# pipelines.md, Nested data). dlt writes each Decimal in it as a JSON string,
# so money keeps its four decimals.
@dlt.source(name="sample_ecommerce", max_table_nesting=0)
def source(
    seed: int = 42, scale: float = 1.0, end_date: str | None = None
) -> Iterable[DltResource]:
    """The history of the 1,095 days up to `end_date` (an ISO date, default yesterday
    in UTC). The same arguments give the same rows in the same order.

    Each resource yields its rows in pages and can be read once: once dlt has
    extracted a table, nothing holds its rows any more."""
    if scale <= 0:
        raise ValueError(f"scale must be above 0, got {scale}")
    if end_date is None:
        end = datetime.now(UTC).date() - timedelta(days=1)
    else:
        end = date.fromisoformat(end_date)
    return [
        dlt.resource(
            _pages(rows),
            name=name,
            # Every run regenerates the whole history up to its end date, so
            # each table is replaced: merge would keep the rows of an earlier
            # day's history that the new one no longer has.
            write_disposition="replace",
            primary_key=PRIMARY_KEYS[name],
            columns=_columns(name),
        )
        for name, rows in generate(seed, scale, end).items()
    ]


def generate(seed: int, scale: float, end: date) -> dict[str, Rows]:
    history = History(end, scale)

    def stream(area: str) -> random.Random:
        """Each area draws from its own generator, so one area's draws never
        shift another's."""
        return random.Random(f"{seed}:{area}")

    shop = catalog.build_catalog(history, stream("catalog"))
    placed, customers = orders.generate_orders(history, shop, stream("orders"))
    orders.in_stores(stream("stores"), placed)
    shipped = service.ship(history, stream("shipping"), placed)
    cities.destinations(stream("cities"), placed, shipped)
    complaints = service.complain(history, stream("complaints"), placed, shipped)
    service.respond(history, stream("responses"), complaints)
    refunds, returns = after_sale.refund_and_return(
        history, stream("returns"), stream("resolutions"), placed, shipped, complaints
    )
    snapshots, receipts = inventory.stock(history, stream("inventory"), shop, placed)
    web_orders: Counter[tuple[int, str]] = Counter()
    affiliate_sales = [0] * HISTORY_DAYS
    last_click: dict[tuple[date, str], tuple[int, int]] = {}
    for order in placed:
        if order.channel in ("web", "app"):
            web_orders[order.day, marketing.SESSION_CHANNEL[order.utm[1]]] += 1
        value = excl_vat(order.subtotal, order.vat_rate)
        if order.utm[1] == "affiliate" and order.counts:
            affiliate_sales[order.day] += value
        if order.utm[2] is not None and order.counts:
            key = history.dates[order.day], order.utm[2]
            orders_so_far, value_so_far = last_click.get(key, (0, 0))
            last_click[key] = orders_so_far + 1, value_so_far + value
    web_share = sum(ONLINE_CHANNEL_WEIGHTS[:2]) / sum(ONLINE_CHANNEL_WEIGHTS)
    expected_web = [e * web_share for e in history.online_expected]
    sessions = marketing.web_sessions(
        history, stream("sessions"), web_orders, expected_web, stream("devices")
    )
    marketing.purchases_and_engagement(
        history, stream("engagement"), sessions, web_orders
    )
    spend = marketing.ad_spend(history, stream("spend"), affiliate_sales, sessions)
    marketing.platform_conversions(history, stream("attribution"), spend, last_click)
    tables = {
        "customers": catalog.customer_rows(customers),
        "products": catalog.product_rows(shop),
        "variants": catalog.variant_rows(shop),
        "orders": orders.order_rows(placed),
        "order_lines": orders.line_rows(placed),
        "refunds": after_sale.refund_rows(refunds),
        "returns": after_sale.return_rows(returns),
        "fulfillments": service.fulfillment_rows(shipped),
        "ad_spend": spend,
        "web_sessions": sessions,
        "inventory_snapshots": snapshots,
        "stock_receipts": receipts,
        "complaints": service.complaint_rows(complaints),
        "store_visits": orders.store_visits(history, stream("store_visits"), placed),
    }
    tables["budget"] = planning.budget(history, stream("budget"), tables)
    tables["rates"] = exchange_rates.daily_rates(history, stream("exchange_rates"))
    return tables


def _pages(rows: Rows) -> Iterator[Rows | DataItemWithMeta]:
    """The rows, PAGE_ROWS at a time. The generator holds the only reference to
    the list, so the rows are freed when dlt has read the last page, and not
    held through normalize and load. At scale 1 that is about 500 MiB."""
    if not rows:
        # Empty JSONL has no columns. Extraction hints override pipeline.run's format.
        yield dlt.mark.with_hints(
            dlt.mark.materialize_table_schema(),
            dlt.mark.make_hints(file_format="insert_values"),
        )
    for start in range(0, len(rows), PAGE_ROWS):
        yield rows[start : start + PAGE_ROWS]


def _columns(name: str) -> TTableSchemaColumns:
    columns: TTableSchemaColumns = {}
    for column in MONEY.get(name, ()):
        columns[column] = _decimal(column)
    for column in RATES.get(name, ()):
        columns[column] = {
            "name": column,
            "data_type": "decimal",
            "precision": 18,
            "scale": 6,
        }
    for column in TIMESTAMPS.get(name, ()):
        columns[column] = {"name": column, "data_type": "timestamp", "timezone": True}
    for column in DATES.get(name, ()):
        columns[column] = {"name": column, "data_type": "date"}
    for column in TEXT.get(name, ()):
        columns[column] = {"name": column, "data_type": "text"}
    return columns


def _decimal(column: str) -> TColumnSchema:
    return {"name": column, "data_type": "decimal", "precision": 18, "scale": 4}
