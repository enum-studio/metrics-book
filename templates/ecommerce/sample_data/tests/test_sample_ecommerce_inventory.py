"""The stock a mid-size fashion store runs, found in the rows at scale 0.1 and 1.

Stock follows the scale, so each figure over the last 365 days reads in the same
band at the dev build and at the full size. Each is computed as the template's
marts do: the stock of a day is the latest Monday's count, a product is dead
stock when nothing of it sold or came in for 91 days, and sales leave out
cancelled orders and gift cards.
"""

from collections import Counter, defaultdict
from collections.abc import Callable
from datetime import date, timedelta
from typing import Any

import pytest
from sample_data_support import END_DATE

type Rows = dict[str, list[dict[str, Any]]]

WINDOW = [END_DATE - timedelta(days=i) for i in range(364, -1, -1)]


def month_ends() -> list[date]:
    """The last day of each of the 12 complete months before the end date."""
    first = END_DATE.replace(day=1)
    ends = []
    for _ in range(12):
        ends.append(first - timedelta(days=1))
        first = ends[-1].replace(day=1)
    return ends


def inventory_figures(rows: Rows) -> dict[str, Any]:
    product_of = {v["variant_id"]: v["product_id"] for v in rows["variants"]}
    cost = {v["variant_id"]: float(v["unit_cost"]) for v in rows["variants"]}
    orders = {o["order_id"]: o for o in rows["orders"]}
    returned: Counter[str] = Counter()
    for item in rows["returns"]:
        if item["status"] == "received":
            returned[item["order_line_id"]] += item["quantity"]
    sold_per_day: Counter[date] = Counter()
    moved_on: dict[str, set[date]] = defaultdict(set)
    units_by_variant: Counter[str] = Counter()
    units_kept = cost_kept = 0.0
    for line in rows["order_lines"]:
        order = orders[line["order_id"]]
        if order["cancelled_at"] is not None or line["is_gift_card"]:
            continue
        day = order["created_at"].date()
        variant = line["variant_id"]
        sold_per_day[day] += line["quantity"]
        moved_on[product_of[variant]].add(day)
        units_by_variant[variant] += line["quantity"]
        if day >= WINDOW[0]:
            kept = line["quantity"] - returned[line["order_line_id"]]
            units_kept += kept
            cost_kept += kept * cost[variant]
    received = 0
    for receipt in rows["stock_receipts"]:
        day = receipt["received_at"].date()
        moved_on[product_of[receipt["variant_id"]]].add(day)
        received += receipt["units"] if day >= WINDOW[0] else 0

    units: Counter[date] = Counter()
    value: Counter[date] = Counter()
    product_value: dict[date, Counter[str]] = defaultdict(Counter)
    for count in rows["inventory_snapshots"]:
        at, on_hand = count["snapshot_date"], count["units_on_hand"]
        worth = on_hand * float(count["unit_cost"])
        units[at] += on_hand
        value[at] += worth
        product_value[at][product_of[count["variant_id"]]] += worth
    mondays = sorted(units)

    def counted(day: date) -> date:
        return max(monday for monday in mondays if monday <= day)

    def weeks_of_cover(day: date) -> float:
        last_28_days = sum(sold_per_day[day - timedelta(days=i)] for i in range(28))
        return units[counted(day)] / (last_28_days / 4)

    def dead_share(day: date) -> float:
        dead = 0.0
        for product, worth in product_value[counted(day)].items():
            last = max((d for d in moved_on[product] if d <= day), default=None)
            if last is None or (day - last).days >= 91:
                dead += worth
        return dead / value[counted(day)]

    best = units_by_variant.most_common(1)[0][0]
    other_zero_counts = {
        count["snapshot_date"]
        for count in rows["inventory_snapshots"]
        if count["units_on_hand"] == 0 and count["variant_id"] != best
    }
    ends = month_ends()
    return {
        "weeks_of_cover": sum(map(weeks_of_cover, ends)) / 12,
        "sell_through": units_kept / (units[counted(WINDOW[0])] + received),
        "dead_share": sum(map(dead_share, ends)) / 12,
        "turnover": cost_kept / (sum(value[counted(d)] for d in WINDOW) / 365),
        # The stock-out comes every September; this counts the last year's.
        "best_seller_days_out_of_stock": 7
        * sum(
            count["variant_id"] == best
            and count["units_on_hand"] == 0
            and count["snapshot_date"] >= WINDOW[0]
            for count in rows["inventory_snapshots"]
        ),
        "month_ends_with_other_stock_outs": sum(
            counted(end) in other_zero_counts for end in ends
        ),
    }


def test_the_best_seller_is_out_of_stock_21_days_at_scale_1_and_21_to_28_at_scale_0_1(
    figures: dict[str, Any], request: pytest.FixtureRequest
) -> None:
    days = figures["best_seller_days_out_of_stock"]
    if request.node.callspec.id.endswith("scale_1"):
        assert days == 21
    else:
        assert 21 <= days <= 28


@pytest.fixture(scope="module", params=[0.1, 1.0], ids=["scale_0.1", "scale_1"])
def figures(
    request: pytest.FixtureRequest, generate_rows: Callable[..., Rows]
) -> dict[str, Any]:
    if request.param == 1.0:
        return inventory_figures(request.getfixturevalue("rows"))
    return inventory_figures(generate_rows(42, request.param))


def test_stock_covers_12_to_26_weeks_of_sales(figures: dict[str, Any]) -> None:
    assert 12 <= figures["weeks_of_cover"] <= 26


def test_55_to_80_percent_of_the_stock_available_in_a_year_sells_and_stays_sold(
    figures: dict[str, Any],
) -> None:
    assert 0.55 <= figures["sell_through"] <= 0.80


def test_dead_stock_is_5_to_15_percent_of_stock_value_at_cost(
    figures: dict[str, Any],
) -> None:
    assert 0.05 <= figures["dead_share"] <= 0.15


def test_stock_turns_over_2_to_4_times_a_year(figures: dict[str, Any]) -> None:
    assert 2 <= figures["turnover"] <= 4


def test_other_variants_than_the_best_seller_are_out_of_stock_at_month_ends(
    figures: dict[str, Any],
) -> None:
    assert figures["month_ends_with_other_stock_outs"] >= 5
