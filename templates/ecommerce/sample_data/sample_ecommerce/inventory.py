"""Inventory: stock counted every Monday, and the receipts that refill it.

Each variant and warehouse follows a reorder point: when a week's sales would
take stock below four weeks of cover, a receipt that week tops it up to twenty
weeks of its own sales rate. Stock only moves by sales and receipts, so one
Monday's count less the week's units sold plus the week's units received is the
next Monday's count.

Stock follows the scale. The cover is in weeks, so units grow and shrink with
the orders, and the smallest order is a share of the full-size one. A variant
nobody has bought yet is not on the shelf, and one nobody ever buys is never
stocked, so a small run does not hold a unit of everything.

A restock of a variant that sold out can be late from the supplier, by up to
two weeks. It is never later than the variant's next sale, so a late
variant is out of stock on the Mondays between and sells nothing meanwhile.

The best seller is the exception. Before its stock-out, refills are capped at
what it will sell until the stock-out starts, so stock reaches zero that day
and stays there until the receipt on the first day after. A week with no sale
before the stock-out starts it a week early: stock cannot leave without a sale.
"""

import math
import random
from collections import defaultdict
from typing import Any

from .catalog import BRANDS, Catalog, Variant
from .history import HISTORY_DAYS, History, money
from .orders import Order

COVER_WEEKS = 20
REORDER_WEEKS = 4
STOCK_AHEAD_WEEKS = 4
LATE_SHARE = 0.05
MAX_LATE_WEEKS = 2
MINIMUM_ORDER = 12
SUPPLIERS = 12

type Receipt = tuple[int, Variant, str, int]  # day, variant, warehouse, units


def stock(
    history: History, rng: random.Random, catalog: Catalog, orders: list[Order]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    first_monday = (7 - history.start.weekday()) % 7
    mondays = list(range(first_monday, HISTORY_DAYS, 7))
    # Units sold per week from each Monday; index 0 holds the days before the first.
    weekly: dict[tuple[Variant, str], list[int]] = defaultdict(
        lambda: [0] * (len(mondays) + 1)
    )
    hero_daily = [0] * HISTORY_DAYS
    for order in orders:
        if not order.counts:
            continue
        warehouse = "wh_stores" if order.channel == "store" else "wh_cph"
        week = (order.day - first_monday) // 7 + 1
        for line in order.lines:
            if line.fulfillable and not line.is_gift_card:
                weekly[line.variant, warehouse][week] += line.quantity
                if line.variant is catalog.hero:
                    hero_daily[order.day] += line.quantity
    snapshots: list[dict[str, Any]] = []
    receipts: list[Receipt] = []
    for variant in catalog.variants:
        if variant.product.category == "gift_card":
            continue
        stocked = ("wh_cph", "wh_stores") if variant.product.in_stores else ("wh_cph",)
        for warehouse in stocked:
            sales = weekly[variant, warehouse]
            snapshots += _follow(
                history, rng, variant, warehouse, mondays, sales, hero_daily, receipts
            )
    return snapshots, _receipt_rows(history, rng, receipts)


def _follow(
    history: History,
    rng: random.Random,
    variant: Variant,
    warehouse: str,
    mondays: list[int],
    sales: list[int],
    hero_daily: list[int],
    receipts: list[Receipt],
) -> list[dict[str, Any]]:
    """One variant in one warehouse, Monday by Monday."""
    first_monday, weeks = mondays[0], len(mondays)
    # The smallest order follows the scale, but is never below one unit.
    minimum = max(1, round(MINIMUM_ORDER * history.scale))
    created = variant.product.created_day
    listed_until = variant.product.discontinued_day
    start = 0 if created < 0 else (created - first_monday) // 7 + 1
    if start >= weeks:
        return []
    first_sale = next((week for week, units in enumerate(sales) if units), None)
    if first_sale is None:
        return []
    end = weeks if listed_until is None else (listed_until - first_monday) // 7 + 1
    # A variant nobody has bought yet is not on the shelf: it comes in a few
    # weeks before its first sale.
    arrives = max(start, first_sale - STOCK_AHEAD_WEEKS)
    rate = sum(sales[arrives : end + 1]) / max(1, min(end, weeks) - arrives)
    level = max(minimum, round(rate * COVER_WEEKS))
    reorder = math.ceil(rate * REORDER_WEEKS)
    if arrives > start:
        day = mondays[arrives - 1] + rng.randint(1, 4)
        receipts.append((day, variant, warehouse, level))
    elif created >= 0:
        receipts.append((created, variant, warehouse, level + sales[start]))
    start = arrives
    on_hand = level
    blocked = variant.blocked
    next_sale = [weeks + 99] * (weeks + 2)
    for week in range(weeks, -1, -1):
        next_sale[week] = week if sales[week] else next_sale[week + 1]
    resume = 0
    rows = []
    for k in range(start, weeks):
        rows.append(
            {
                "snapshot_date": history.dates[mondays[k]],
                "variant_id": variant.variant_id,
                "warehouse_id": warehouse,
                "units_on_hand": on_hand,
                "unit_cost": money(variant.unit_cost),
            }
        )
        if k + 1 == weeks:
            break
        monday, next_monday = mondays[k], mondays[k + 1]
        carried = on_hand - sales[k + 1]
        target, point = level, reorder
        if blocked and next_monday < blocked.stop:
            # What it sells from next Monday until the stock-out starts.
            cap = sum(hero_daily[next_monday : blocked.start])
            target, point = min(level, cap), min(reorder, cap)
        listed = listed_until is None or monday < listed_until
        due = (listed and carried < point) or carried < 0
        if due and carried == 0 and not blocked and k + 1 >= resume:
            late = rng.randint(1, MAX_LATE_WEEKS)
            if rng.random() < LATE_SHARE:
                # Late from the supplier, but never past the variant's next sale.
                resume = k + 1 + min(late, next_sale[k + 2] - k - 3)
        if carried >= 0 and k + 1 < resume:
            on_hand = carried
        elif due:
            target = target if listed else 0
            day = monday + rng.randint(1, 4)
            if blocked.start <= monday < blocked.stop:
                day = min(max(day, blocked.stop), next_monday - 1)
            receipts.append((day, variant, warehouse, target - carried))
            on_hand = target
        else:
            on_hand = carried
    return rows


def _receipt_rows(
    history: History, rng: random.Random, receipts: list[Receipt]
) -> list[dict[str, Any]]:
    receipts.sort(key=lambda receipt: receipt[0])
    rows = []
    for number, (day, variant, warehouse, units) in enumerate(receipts, 1):
        at = history.at(day, rng.randrange(7 * 3600, 15 * 3600))
        supplier = BRANDS.index(variant.product.brand) % SUPPLIERS + 1
        rows.append(
            {
                "receipt_id": f"rcp_{number:06d}",
                "variant_id": variant.variant_id,
                "warehouse_id": warehouse,
                "received_at": at,
                "units": units,
                "unit_cost": money(variant.unit_cost),
                "supplier_id": f"sup_{supplier:02d}",
                "purchase_order_number": f"PO-{at.year}-{number:05d}",
            }
        )
    return rows
