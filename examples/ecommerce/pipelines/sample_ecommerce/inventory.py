"""Inventory: stock counted every Monday, and the receipts that refill it.

A warehouse carries a variant when it is expected to sell at least CARRY_UNITS
a year at the run's scale, so a small run stocks fewer variants, and nothing
sells from a warehouse that does not carry it. Each carried variant follows a
reorder point: when a week's sales would take stock below two weeks of its
expected sales, a receipt that week tops it up to 26 weeks. Stock follows the
scale: the cover is in weeks, and the smallest order is a share of the
full-size one.

Every two years, in a week of its own counted from ANCHOR, every carried
variant is counted and topped up to its level. From that count on its stock
depends on nothing before it, so a run starts each variant at the count
before its window and every Monday reads the same in every run. Stock only
moves by sales and receipts, so one Monday's count less the week's units sold
plus the week's units received is the next Monday's count; the one exception
is a discontinued variant, whose leftover goes back at its first count after
its last day.

A restock of a variant that sold out can be late from the supplier, by up to
two weeks. It is never later than the variant's next sale, so a late variant is
out of stock on the Mondays between and sells nothing meanwhile.

The best seller is the exception. It is restocked with what it will sell in the
next six weeks and never past its stock-out on 10 September, so its stock
reaches zero that day and stays there until the receipt on 1 October. Its
count falls in October, after the stock-out.
"""

import math
import random
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any

from .catalog import BRANDS, CATEGORY_WEIGHTS, Catalog, Variant
from .history import (
    ANCHOR,
    HISTORY_DAYS,
    ORDERS_AT_SCALE_ONE,
    STOCK_OUT,
    STOCK_OUT_DAYS,
    STORE_SHARE,
    History,
    at,
    money,
    stable_hash,
    stream,
)
from .orders import LINES_PER_ORDER, QUANTITIES, Order

COVER_WEEKS = 26
REORDER_WEEKS = 2
LATE_SHARE = 0.08
MAX_LATE_WEEKS = 2
MINIMUM_ORDER = 12
SUPPLIERS = 12
# Units a year a warehouse must expect to sell of a variant to carry it.
CARRY_UNITS = 1.2
COUNT_CYCLE_WEEKS = 104
# The best seller's restocks cover its sales this many days ahead.
HERO_COVER_DAYS = 42
# The Monday of one of its counts, every two years: in October, after the stock-out.
HERO_COUNT = date(2024, 10, 14)
WAREHOUSES = ("wh_cph", "wh_stores")  # by whether the stores sell it

type Receipt = tuple[datetime, Variant, str, int]


@dataclass(slots=True)
class Plan:
    level: int
    reorder: int


def carry(catalog: Catalog, scale: float) -> dict[tuple[Variant, bool], Plan]:
    """Which warehouse carries which variant, and the level and reorder point
    each carried one keeps, from the sales the picker would give it."""
    lines_per_order = sum(k * w for k, w in LINES_PER_ORDER.items())
    units_per_line = sum(k * w for k, w in QUANTITIES.items())
    plans: dict[tuple[Variant, bool], Plan] = {}
    minimum = max(1, round(MINIMUM_ORDER * scale))
    for store in (False, True):
        share = STORE_SHARE if store else 1 - STORE_SHARE
        lines = ORDERS_AT_SCALE_ONE * scale / HISTORY_DAYS * 365 * share
        lines *= lines_per_order
        pools: dict[str, list[Variant]] = defaultdict(list)
        for v in catalog.variants:
            if v.product.in_stores or not store:
                pools[v.product.category].append(v)
        weight = sum(CATEGORY_WEIGHTS[c] for c in pools)
        for category, pool in pools.items():
            if category == "gift_card":
                continue
            category_lines = lines * CATEGORY_WEIGHTS[category] / weight
            expected = _yearly(pool, category_lines)
            kept = [
                v for v in pool if v.hero or expected[v] * units_per_line >= CARRY_UNITS
            ]
            listed = [v for v in pool if _always_listed(v)] or pool
            if not set(listed) & set(kept):
                # A tiny run still sells every category: carry its most popular
                # variant, one listed on every day where it has one.
                kept.append(max(listed, key=lambda v: v.weight))
            for v in pool:
                carried = list(v.carried)
                carried[store] = v in kept
                v.carried = (carried[0], carried[1])
            if not kept:
                continue
            for v, line_rate in _yearly(kept, category_lines).items():
                weekly = line_rate * units_per_line / 52
                plans[v, store] = Plan(
                    level=max(minimum, round(weekly * COVER_WEEKS)),
                    reorder=math.ceil(weekly * REORDER_WEEKS),
                )
    return plans


def _always_listed(variant: Variant) -> bool:
    return variant.product.created < ANCHOR and variant.product.discontinued is None


def _yearly(pool: list[Variant], lines: float) -> dict[Variant, float]:
    """A category's lines a year shared over its variants by popularity."""
    total = sum(v.weight for v in pool)
    return {v: lines * v.weight / total for v in pool}


def stock(
    history: History,
    seed: int,
    catalog: Catalog,
    plans: dict[tuple[Variant, bool], Plan],
    orders: list[Order],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    weekly: dict[tuple[Variant, bool], Counter[int]] = defaultdict(Counter)
    daily: dict[tuple[Variant, bool], Counter[date]] = defaultdict(Counter)
    for order in orders:
        if not order.counts:
            continue
        store = order.channel == "store"
        week = _week(order.day)
        for line in order.lines:
            if line.fulfillable and not line.is_gift_card:
                weekly[line.variant, store][week] += line.quantity
                daily[line.variant, store][order.day] += line.quantity
    snapshots: list[dict[str, Any]] = []
    receipts: list[Receipt] = []
    for variant in catalog.variants:
        for store in (False, True):
            plan = plans.get((variant, store))
            if plan is None:
                continue
            key = variant, store
            chain = _Chain(history, seed, key, plan, weekly[key], daily[key])
            snapshots += chain.follow(receipts)
    return snapshots, _receipt_rows(history, receipts)


def _week(day: date) -> int:
    return (day - ANCHOR).days // 7


def _monday(week: int) -> date:
    return ANCHOR + timedelta(weeks=week)


class _Chain:
    """One variant in one warehouse, Monday by Monday, from its count
    before the window."""

    def __init__(
        self,
        history: History,
        seed: int,
        key: tuple[Variant, bool],
        plan: Plan,
        sales: Counter[int],
        daily: Counter[date],
    ) -> None:
        variant, store = key
        self.history, self.seed, self.variant = history, seed, variant
        self.warehouse = WAREHOUSES[store]
        self.plan, self.sales, self.daily = plan, sales, daily
        if variant.hero:
            self.offset = _week(HERO_COUNT) % COUNT_CYCLE_WEEKS
        else:
            name = f"{variant.variant_id}:{self.warehouse}"
            self.offset = stable_hash(name) % COUNT_CYCLE_WEEKS

    def counted(self, week: int) -> bool:
        return (week - self.offset) % COUNT_CYCLE_WEEKS == 0

    def rng(self, day: object) -> random.Random:
        key = f"{self.variant.variant_id}:{self.warehouse}:{day}"
        return stream(self.seed, "inventory", key)

    def follow(self, receipts: list[Receipt]) -> list[dict[str, Any]]:
        history, variant, plan = self.history, self.variant, self.plan
        product = variant.product
        first_monday = _week(history.start - timedelta(days=1)) + 1
        # A week past the end date, so the receipts of the last week are made.
        last_monday = _week(history.end) + 1
        # The count two weeks or more before the window, so its receipt falls
        # before the window too.
        start = first_monday - 2
        start -= (start - self.offset) % COUNT_CYCLE_WEEKS
        end = last_monday
        if product.discontinued is not None:
            gone = _week(product.discontinued) + 1
            gone += (self.offset - gone) % COUNT_CYCLE_WEEKS
            end = min(end, gone - 1)
        if product.created > _monday(start):
            # A new product's first delivery comes on its first day.
            launched = _week(product.created) + 1
            rng = self.rng(product.created)
            first_week = self._days(product.created, _monday(launched))
            self._receive(receipts, rng, product.created, plan.level + first_week)
            start = launched
        else:
            # Each count's week draws from a generator of its own and the weeks
            # after it from another, so a run that starts after the count draws
            # what one that passed through it draws.
            start += 1
            rng = self.rng(_monday(start))
        on_hand = plan.level
        if variant.hero:
            on_hand = min(on_hand, self._hero_cap(_monday(start))[0])
        resume = 0
        rows = []
        for k in range(start, end + 1):
            monday = _monday(k)
            if history.start <= monday <= history.end:
                rows.append(
                    {
                        "snapshot_date": monday,
                        "variant_id": variant.variant_id,
                        "warehouse_id": self.warehouse,
                        "units_on_hand": on_hand,
                        "unit_cost": money(variant.unit_cost),
                    }
                )
            if k == end:
                break
            next_monday = _monday(k + 1)
            carried = on_hand - self.sales[k]
            target, point = plan.level, plan.reorder
            listed = product.listed(monday)
            counted = self.counted(k) and listed
            week_rng = self.rng(f"count {monday}") if counted else rng
            stocked_out = False
            if variant.hero:
                cap, stocked_out = self._hero_cap(next_monday)
                target, point = min(target, cap), min(point, cap)
            due = (listed and carried < point) or carried < 0 or counted
            late_ok = not counted and not variant.hero and k + 1 >= resume
            if due and carried == 0 and late_ok:
                late = rng.randint(1, MAX_LATE_WEEKS)
                if rng.random() < LATE_SHARE:
                    # Late from the supplier, but never past the variant's next sale.
                    resume = k + 1 + min(late, self._next_sale(k + 1) - k - 2)
            if carried >= 0 and k + 1 < resume and not counted:
                on_hand = carried
            elif due:
                target = target if listed else 0
                day = monday + timedelta(days=week_rng.randint(1, 4))
                if stocked_out:
                    stop = date(monday.year, *STOCK_OUT)
                    stop += timedelta(days=STOCK_OUT_DAYS)
                    day = min(max(day, stop), next_monday - timedelta(days=1))
                if target - carried > 0:
                    self._receive(receipts, week_rng, day, target - carried)
                on_hand = max(target, carried)
            else:
                on_hand = carried
            if counted:
                rng, resume = self.rng(next_monday), 0
        return rows

    def _receive(
        self, receipts: list[Receipt], rng: random.Random, day: date, units: int
    ) -> None:
        moment = at(day, rng.randrange(7 * 3600, 15 * 3600))
        receipts.append((moment, self.variant, self.warehouse, units))

    def _days(self, first: date, until: date) -> int:
        """Units sold from the first day up to the day before `until`."""
        return sum(
            self.daily[first + timedelta(days=n)] for n in range((until - first).days)
        )

    def _next_sale(self, week: int) -> int:
        for k in range(week, week + MAX_LATE_WEEKS + 3):
            if self.sales[k]:
                return k
        return week + 99

    def _hero_cap(self, next_monday: date) -> tuple[int, bool]:
        """What the best seller sells from next Monday until its cover ends or
        its stock-out starts, and whether this week is in the stock-out."""
        monday = next_monday - timedelta(days=7)
        out = date(monday.year, *STOCK_OUT)
        stocked_out = out <= monday < out + timedelta(days=STOCK_OUT_DAYS)
        start = date(next_monday.year, *STOCK_OUT)
        if next_monday >= start + timedelta(days=STOCK_OUT_DAYS):
            start = date(next_monday.year + 1, *STOCK_OUT)
        if start <= next_monday:
            return 0, stocked_out
        until = min(start, next_monday + timedelta(days=HERO_COVER_DAYS))
        return self._days(next_monday, until), stocked_out


def _receipt_rows(history: History, receipts: list[Receipt]) -> list[dict[str, Any]]:
    rows = []
    for moment, variant, warehouse, units in receipts:
        day = moment.date()
        if not history.start <= day <= history.end:
            continue
        supplier = BRANDS.index(variant.product.brand) % SUPPLIERS + 1
        number = f"{day:%Y%m%d}{variant.variant_id.removeprefix('var_')}"
        number += str(WAREHOUSES.index(warehouse))
        rows.append(
            {
                "receipt_id": f"rcp_{number}",
                "variant_id": variant.variant_id,
                "warehouse_id": warehouse,
                "received_at": moment,
                "units": units,
                "unit_cost": money(variant.unit_cost),
                "supplier_id": f"sup_{supplier:02d}",
                "purchase_order_number": f"PO-{number}",
            }
        )
    rows.sort(key=lambda row: (row["received_at"], row["receipt_id"]))
    return rows
