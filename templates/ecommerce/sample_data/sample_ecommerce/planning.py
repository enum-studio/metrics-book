"""The shop's budget: each planned metric's month a year earlier, plus 12%,
counted from the generated rows the way the marts count them. It covers whole
calendar years, so a period of any length inside them has a plan."""

from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Any

from .history import VAT_RATES, History, stream

type Rows = list[dict[str, Any]]

GROWTH = 1.12
NOISE = 0.03
METRICS = (
    "total_net_sales_excl_vat",
    "number_of_orders",
    "total_expected_contribution_profit_excl_vat",
    "total_marketing_spend_excl_vat",
    "number_of_new_customers",
)
NET, ORDERS, PROFIT, SPEND, NEW = METRICS


def budget(history: History, seed: int, tables: dict[str, Rows]) -> Rows:
    """Every month from 1 January of the year before the last day's year to 31
    December of the last day's year. A month's noise is its own."""
    actual = _actuals(tables)
    rows = []
    for n in range(24):
        month = _add_months(date(history.end.year - 1, 1, 1), n)
        last_year = actual[_add_months(month, -12)]
        rng = stream(seed, "budget", month)
        for metric in METRICS:
            noise = rng.uniform(1 - NOISE, 1 + NOISE)
            places = Decimal(1 if metric in (ORDERS, NEW) else "0.01")
            value = (last_year[metric] * Decimal(GROWTH * noise)).quantize(places)
            rows.append({"month_start_date": month, "metric": metric, "value": value})
    return rows


def _actuals(tables: dict[str, Rows]) -> dict[date, dict[str, Decimal]]:
    """By order month, test and cancelled orders and gift cards left out.
    Contribution profit takes back the cost of units refunded unsent or returned."""
    totals: dict[date, dict[str, Decimal]] = defaultdict(lambda: defaultdict(Decimal))
    orders: dict[str, tuple[dict[str, Decimal], Decimal]] = {}
    seen: set[str] = set()
    for order in tables["orders"]:
        if order["is_test"] or order["cancelled_at"] is not None:
            continue
        sums = totals[order["created_at"].date().replace(day=1)]
        vat = 1 + Decimal(str(VAT_RATES[order["shipping_country_code"]]))
        orders[order["order_id"]] = sums, vat
        sums[ORDERS] += 1
        if order["customer_id"] is not None and order["customer_id"] not in seen:
            seen.add(order["customer_id"])
            sums[NEW] += 1
        sums[PROFIT] += order["total_shipping_price"] / vat - order["transaction_fee"]
    cost = {v["variant_id"]: v["unit_cost"] for v in tables["variants"]}
    lines = {}
    for line in tables["order_lines"]:
        if line["order_id"] in orders and not line["is_gift_card"]:
            sums, vat = orders[line["order_id"]]
            unit_cost = lines[line["order_line_id"]] = cost[line["variant_id"]]
            paid = line["quantity"] * line["unit_price"] - line["total_discount"]
            sums[NET] += paid / vat
            sums[PROFIT] -= line["quantity"] * unit_cost
    for refund in tables["refunds"]:
        if refund["order_id"] not in orders:
            continue
        sums, vat = orders[refund["order_id"]]
        sums[PROFIT] -= refund["shipping_refund_amount"] / vat
        for refunded in refund["refund_lines"]:
            if refunded["order_line_id"] in lines:
                sums[NET] -= refunded["subtotal"] - refunded["total_tax"]
                if refund["reason"] != "goodwill":
                    unit_cost = lines[refunded["order_line_id"]]
                    sums[PROFIT] += refunded["quantity"] * unit_cost
    for name, costs in (
        ("fulfillments", ("shipping_cost", "packaging_cost")),
        ("returns", ("return_shipping_cost", "handling_cost")),
    ):
        for row in tables[name]:
            if row["order_id"] in orders:
                orders[row["order_id"]][0][PROFIT] -= sum(row[c] for c in costs)
    for row in tables["ad_spend"]:
        totals[row["date"].replace(day=1)][SPEND] += row["spend"]
    for sums in totals.values():
        sums[PROFIT] += sums[NET] - sums[SPEND]
    return totals


def _add_months(month: date, months: int) -> date:
    index = month.year * 12 + month.month - 1 + months
    return date(index // 12, index % 12 + 1, 1)
