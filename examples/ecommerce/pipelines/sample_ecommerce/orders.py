"""Orders and their lines: when they are placed, by whom, and what is in them.

The day's order count comes from the demand curve. Returning customers take
the slots first when they are due; new customers fill the rest. A returning
customer's next order is due a gap of 18 to 50 "average days" later, counted
on the demand curve, so repeat orders follow the seasons instead of crowding
out new customers in a quiet month.
"""

import heapq
import random
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from itertools import accumulate, count
from typing import Any

from . import marketing
from .catalog import CATEGORY_WEIGHTS, Catalog, Customer, Variant, new_customer
from .history import (
    HISTORY_DAYS,
    ONLINE_CHANNEL_WEIGHTS,
    ONLINE_CHANNELS,
    ONLINE_HOURS,
    STORE_HOURS,
    SUNDAY_MONDAY_EVENING_BOOST,
    VAT_RATES,
    History,
    hour_seconds,
    money,
    poisson,
)

REPEAT_SHARE = 0.37
CHURN = 0.14
GAP = (18.0, 50.0, 28.0)  # low, high and mode, in average days
TEST_SHARE = 0.005
TEST_CUSTOMERS = 4
CANCEL_SHARE = 0.035  # of online orders, so about 3% of all orders
CANCEL_REASONS = {"customer": 0.60, "fraud": 0.15, "inventory": 0.15, "other": 0.10}
LINES_PER_ORDER = {1: 0.32, 2: 0.27, 3: 0.18, 4: 0.11, 5: 0.07, 6: 0.05}
QUANTITIES = {1: 0.88, 2: 0.10, 3: 0.02}
LOCATIONS = {"loc_cph": 0.50, "loc_aar": 0.30, "loc_sto": 0.20}
STORE_COUNTRIES = {"loc_cph": "DK", "loc_aar": "DK", "loc_sto": "SE"}
ANONYMOUS_STORE_SHARE = 0.40
# Store orders per visit, Monday first: shoppers come to buy on Saturdays.
STORE_CONVERSION = (0.18, 0.18, 0.19, 0.19, 0.20, 0.24, 0.19)
SHIPPING = 495
FREE_SHIPPING_FROM = 7_500
EVENING_HOURS = tuple(
    w * SUNDAY_MONDAY_EVENING_BOOST if 18 <= hour <= 21 else w
    for hour, w in enumerate(ONLINE_HOURS)
)


@dataclass(slots=True, eq=False)
class Line:
    line_id: str
    order: "Order"
    variant: Variant
    quantity: int
    original_unit_price: int
    unit_price: int
    total_discount: int = 0
    refunded: int = 0  # units refunded so far
    fulfillable: bool = True

    @property
    def value(self) -> int:
        return self.unit_price * self.quantity

    @property
    def is_gift_card(self) -> bool:
        return self.variant.product.category == "gift_card"


@dataclass(slots=True, eq=False)
class Order:
    order_id: str
    order_number: int
    customer: Customer
    created_at: datetime
    day: int
    channel: str
    utm: tuple[str | None, str | None, str | None]
    country: str
    is_test: bool
    updated_at: datetime
    cancelled_at: datetime | None = None
    cancel_reason: str | None = None
    lines: list[Line] = field(default_factory=list)
    codes: list[tuple[str, int, str]] = field(default_factory=list)
    shipping: int = 0
    paid_in_cash: bool = False
    financial_status: str = "paid"
    fulfillment_status: str = "unfulfilled"
    location_id: str | None = None
    city: str = ""
    city_centre: tuple[float, float] = (0.0, 0.0)
    identified: bool = True

    @property
    def vat_rate(self) -> float:
        return VAT_RATES[self.country]

    @property
    def subtotal(self) -> int:
        return sum(line.value - line.total_discount for line in self.lines)

    @property
    def total_price(self) -> int:
        return self.subtotal + self.shipping

    @property
    def counts(self) -> bool:
        """Neither a test nor cancelled: an order that sold something."""
        return not self.is_test and self.cancelled_at is None


class _Picker:
    """Draws a variant by popularity, keeping the category mix steady."""

    def __init__(self, catalog: Catalog, store: bool) -> None:
        self.store = store
        self.pools: dict[str, tuple[list[Variant], list[float]]] = {}
        for category in CATEGORY_WEIGHTS:
            pool = [
                v
                for v in catalog.variants
                if v.product.category == category and (v.product.in_stores or not store)
            ]
            if pool:
                self.pools[category] = (pool, list(accumulate(v.weight for v in pool)))
        self.categories = list(self.pools)
        self.weights = [CATEGORY_WEIGHTS[c] for c in self.categories]

    def pick(self, rng: random.Random, day: int) -> Variant | None:
        for _ in range(50):
            category = rng.choices(self.categories, self.weights)[0]
            pool, cumulative = self.pools[category]
            variant = pool[bisect_right(cumulative, rng.random() * cumulative[-1])]
            if variant.sellable(day, self.store):
                return variant
        return None


def generate_orders(
    history: History, catalog: Catalog, rng: random.Random
) -> tuple[list[Order], list[Customer]]:
    pickers = {store: _Picker(catalog, store) for store in (False, True)}
    # The curve before the launch ramp: a new store has fewer, not slower, customers.
    expected = [
        (online + store) / launch
        for online, store, launch in zip(
            history.online_expected,
            history.store_expected,
            history.launch,
            strict=True,
        )
    ]
    average = sum(expected) / len(expected)
    clock = list(accumulate(e / average for e in expected))
    customers: list[Customer] = []
    testers: list[Customer] = []
    due: list[tuple[int, int, Customer]] = []
    orders: list[Order] = []
    line_numbers = count(1)
    for day in range(HISTORY_DAYS):
        slots = _slots(history, rng, day)
        tests = [rng.random() < TEST_SHARE for _ in slots]
        regular = [i for i, test in enumerate(tests) if not test]
        returning: list[Customer] = []
        while due and due[0][0] <= day:
            _, tiebreak, customer = heapq.heappop(due)
            if len(returning) < len(regular):
                returning.append(customer)
            else:
                heapq.heappush(due, (day + 1, tiebreak, customer))
        taken = dict(zip(rng.sample(regular, len(returning)), returning, strict=True))
        for i, (seconds, channel) in enumerate(slots):
            at = history.at(day, seconds)
            if tests[i]:
                customer = _tester(history, rng, customers, testers, at)
            elif i in taken:
                customer = taken[i]
            else:
                in_store = channel == "store"
                number = len(customers) + 1
                customer = new_customer(
                    history, rng, number, at, in_store, REPEAT_SHARE
                )
                customers.append(customer)
            number = len(orders) + 1
            order = Order(
                order_id=f"ord_{number:07d}",
                order_number=1000 + number,
                customer=customer,
                created_at=at,
                day=day,
                channel=channel,
                utm=(None, None, None),
                country=customer.country_code,
                is_test=tests[i],
                updated_at=at,
                paid_in_cash=channel == "store" and rng.random() < 0.2,
            )
            if channel in ("web", "app"):
                offset, is_new = history.offset(day), customer.orders == 0
                order.utm = marketing.landing(rng, offset, is_new, order.country)
            orders.append(order)
            _fill(
                history, catalog, rng, pickers[channel == "store"], order, line_numbers
            )
            _discount(history, rng, order, customer.orders == 0)
            _cancel(history, rng, order)
            customer.orders += 1
            customer.last_order_at = at
            if customer.repeater and (customer.orders == 1 or rng.random() > CHURN):
                next_day = bisect_left(clock, clock[day] + rng.triangular(*GAP))
                if next_day < HISTORY_DAYS:
                    heapq.heappush(due, (next_day, number, customer))
    return orders, customers


def _slots(history: History, rng: random.Random, day: int) -> list[tuple[int, str]]:
    """The day's orders as (seconds after midnight, sales channel), in time order."""
    hours = EVENING_HOURS if history.dates[day].weekday() in (0, 6) else ONLINE_HOURS
    slots = [
        (
            hour_seconds(rng, hours),
            rng.choices(ONLINE_CHANNELS, ONLINE_CHANNEL_WEIGHTS)[0],
        )
        for _ in range(poisson(rng, history.online_expected[day]))
    ]
    slots += [
        (hour_seconds(rng, STORE_HOURS), "store")
        for _ in range(poisson(rng, history.store_expected[day]))
    ]
    return sorted(slots)


def _tester(
    history: History,
    rng: random.Random,
    customers: list[Customer],
    testers: list[Customer],
    at: datetime,
) -> Customer:
    """Staff accounts that place the test orders."""
    if len(testers) == TEST_CUSTOMERS:
        return rng.choice(testers)
    tester = new_customer(history, rng, len(customers) + 1, at, False, 0.0)
    tester.accepts_marketing = False
    customers.append(tester)
    testers.append(tester)
    return tester


def _fill(
    history: History,
    catalog: Catalog,
    rng: random.Random,
    picker: _Picker,
    order: Order,
    line_numbers: Iterator[int],
) -> None:
    wanted = rng.choices(list(LINES_PER_ORDER), list(LINES_PER_ORDER.values()))[0]
    chosen: list[Variant] = []
    for _ in range(wanted * 3):
        variant = picker.pick(rng, order.day)
        if variant is not None and variant not in chosen:
            chosen.append(variant)
        if len(chosen) == wanted:
            break
    for variant in chosen:
        category = variant.product.category
        quantity = 1
        if category != "gift_card":
            quantity = rng.choices(list(QUANTITIES), list(QUANTITIES.values()))[0]
        original = catalog.list_price(variant, order.day)
        depth = _sale_depth(rng, history.dates[order.day], category)
        line = Line(
            line_id=f"oli_{next(line_numbers):08d}",
            order=order,
            variant=variant,
            quantity=quantity,
            original_unit_price=original,
            unit_price=(original * (100 - depth) + 50) // 100,
        )
        order.lines.append(line)


def _sale_depth(rng: random.Random, day: date, category: str) -> int:
    """Percent off the list price: the January sale is deep, July's is lighter."""
    if category == "gift_card":
        return 0
    if (day.month == 1 or (day.month == 12 and day.day >= 27)) and category != "home":
        return rng.choice((30, 40, 50)) if rng.random() < 0.55 else 0
    if day.month == 7:
        return rng.choice((20, 30)) if rng.random() < 0.2 else 0
    return 20 if rng.random() < 0.05 else 0


def _discount(history: History, rng: random.Random, order: Order, is_new: bool) -> None:
    """Discount codes and the home bundle deal, spread over the lines, then shipping."""
    eligible = [line for line in order.lines if not line.is_gift_card]
    online = order.channel in ("web", "app")
    code: tuple[str, str, int] | None = None
    if history.black_friday[order.day] and order.channel != "marketplace":
        if rng.random() < 0.78:
            year = history.dates[order.day].year % 100
            code = (f"BLACKFRIDAY{year}", "percentage", 20)
    elif online and is_new and order.customer.accepts_marketing and rng.random() < 0.3:
        code = ("WELCOME10", "percentage", 10)
    elif online and order.utm[1] == "email" and rng.random() < 0.4:
        code = ("NEWSLETTER15", "percentage", 15)
    elif online and rng.random() < 0.04 and sum(li.value for li in eligible) >= 15_000:
        code = ("SAVE20", "fixed_amount", 2_000)
    if code is not None and eligible:
        name, kind, amount = code
        if kind == "percentage":
            shares = [round(line.value * amount / 100) for line in eligible]
        else:
            shares = _spread(amount, [line.value for line in eligible])
        for line, share in zip(eligible, shares, strict=True):
            line.total_discount += share
        order.codes.append((name, sum(shares), kind))
    home = [line for line in eligible if line.variant.product.category == "home"]
    if sum(line.quantity for line in home) >= 3:
        for line in home:
            line.total_discount += round((line.value - line.total_discount) * 0.10)
    if online and order.subtotal < FREE_SHIPPING_FROM:
        if not order.codes and rng.random() < 0.05:
            order.codes.append(("FREESHIP", SHIPPING, "free_shipping"))
        else:
            order.shipping = SHIPPING


def _spread(amount: int, values: list[int]) -> list[int]:
    """A fixed amount spread over lines by value, the rounding on the largest."""
    total = sum(values)
    shares = [min(v, amount * v // total) for v in values]
    largest = values.index(max(values))
    shares[largest] = min(values[largest], shares[largest] + amount - sum(shares))
    return shares


def _cancel(history: History, rng: random.Random, order: Order) -> None:
    if order.channel == "store" or order.is_test or rng.random() >= CANCEL_SHARE:
        return
    at = order.created_at + timedelta(seconds=rng.randrange(600, 23 * 3600))
    if at > history.end_at:
        return
    order.cancelled_at = order.updated_at = at
    reasons = list(CANCEL_REASONS)
    order.cancel_reason = rng.choices(reasons, list(CANCEL_REASONS.values()))[0]
    order.financial_status = "voided"


def in_stores(rng: random.Random, orders: list[Order]) -> None:
    """The store of each store order, whose country the order takes, and the
    orders with no customer on them: every marketplace order, and store orders
    paid without a receipt email."""
    for order in orders:
        if order.channel == "marketplace":
            order.identified = False
        elif order.channel == "store":
            location = rng.choices(list(LOCATIONS), list(LOCATIONS.values()))
            order.location_id = location[0]
            order.country = STORE_COUNTRIES[order.location_id]
            order.identified = rng.random() >= ANONYMOUS_STORE_SHARE


def store_visits(
    history: History, rng: random.Random, orders: list[Order]
) -> list[dict[str, Any]]:
    """Visits around the day's expected store orders over the conversion, and
    never fewer than the orders the store took."""
    sold = Counter(
        (o.day, o.location_id) for o in orders if o.channel == "store" and not o.is_test
    )
    rows = []
    for day, d in enumerate(history.dates):
        for location, share in LOCATIONS.items():
            visits = history.store_expected[day] * share / STORE_CONVERSION[d.weekday()]
            visits = max(round(visits * rng.uniform(0.9, 1.1)), sold[day, location])
            rows.append({"date": d, "location_id": location, "visits": visits})
    return rows


def order_rows(orders: list[Order]) -> list[dict[str, Any]]:
    rows = []
    for o in orders:
        latitude, longitude = o.city_centre
        total = o.total_price
        if o.cancelled_at is not None or o.paid_in_cash:
            fee = 0
        elif o.channel == "store":
            fee = round(total * 0.009)
        else:
            fee = round(total * 0.014) + 25
        source, medium, campaign = o.utm
        rows.append(
            {
                "order_id": o.order_id,
                "order_number": o.order_number,
                "customer_id": o.customer.customer_id if o.identified else None,
                "created_at": o.created_at,
                "updated_at": o.updated_at,
                "sales_channel": o.channel,
                "location_id": o.location_id,
                "landing_utm_source": source,
                "landing_utm_medium": medium,
                "landing_utm_campaign": campaign,
                "currency": "EUR",
                "shipping_country_code": o.country,
                "shipping_city": o.city,
                "shipping_latitude": latitude,
                "shipping_longitude": longitude,
                "financial_status": o.financial_status,
                "fulfillment_status": o.fulfillment_status,
                "cancelled_at": o.cancelled_at,
                "cancel_reason": o.cancel_reason,
                "is_test": o.is_test,
                "subtotal_price": money(o.subtotal),
                "total_discounts": money(sum(li.total_discount for li in o.lines)),
                "total_shipping_price": money(o.shipping),
                "total_tax": money(round(total * o.vat_rate / (1 + o.vat_rate))),
                "total_price": money(total),
                "transaction_fee": money(fee),
                "discount_codes": [
                    {"code": code, "amount": money(amount), "type": kind}
                    for code, amount, kind in o.codes
                ],
            }
        )
    return rows


def line_rows(orders: list[Order]) -> list[dict[str, Any]]:
    return [
        {
            "order_line_id": li.line_id,
            "order_id": o.order_id,
            "product_id": li.variant.product.product_id,
            "variant_id": li.variant.variant_id,
            "quantity": li.quantity,
            "original_unit_price": money(li.original_unit_price),
            "unit_price": money(li.unit_price),
            "total_discount": money(li.total_discount),
            "vat_rate": o.vat_rate,
            "is_gift_card": li.is_gift_card,
        }
        for o in orders
        for li in o.lines
    ]
