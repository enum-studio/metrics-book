"""Orders and their lines: when they are placed, by whom, and what is in them.

A day's first orders, each by a new customer, follow the demand curve. Each
new customer who comes back has their later orders planned on the day they
arrive: gaps of 18 to 50 "average days", counted on the demand clock, so
repeat orders follow the seasons. A day's orders are those first orders, the
customers due back that day and a few test orders, and every draw about them
comes from that day's own generators.

Everything an order goes through is drawn whatever the run's end date; only
what has happened by the end date is written out (order_rows).
"""

import random
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from itertools import accumulate
from typing import Any

from . import marketing
from .catalog import CATEGORY_WEIGHTS, Catalog, Customer, Variant, new_customer
from .history import (
    ANCHOR,
    CLOCK_UNITS,
    CUSTOMER_LIFETIME_DAYS,
    ONLINE_CHANNEL_WEIGHTS,
    ONLINE_CHANNELS,
    ONLINE_HOURS,
    STORE_HOURS,
    SUNDAY_MONDAY_EVENING_BOOST,
    VAT_RATES,
    History,
    at,
    hour_seconds,
    is_black_friday,
    money,
    poisson,
    stream,
)

REPEAT_SHARE = 0.34
CHURN = 0.147
GAP = (18.0, 50.0, 28.0)  # low, high and mode, in average days
# A new customer's share of the orders the curve expects; the customers coming
# back bring the rest.
NEW_SHARE = 0.305
TEST_SHARE = 0.005
TEST_CUSTOMERS = 4
CANCEL_SHARE = 0.035  # of online orders, so about 3% of all orders
CANCEL_REASONS = {"customer": 0.60, "fraud": 0.15, "inventory": 0.15, "other": 0.10}
# A line of a larger online order that could not be picked and is refunded unsent.
INVENTORY_CANCEL_SHARE = 0.012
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
    refunded: int = 0  # units refunded, at any time
    fulfillable: bool = True

    @property
    def value(self) -> int:
        return self.unit_price * self.quantity

    @property
    def is_gift_card(self) -> bool:
        return self.variant.product.category == "gift_card"


@dataclass(slots=True, eq=False)
class Order:
    """An order and, once service and after_sale have run, everything that
    ever happens to it. order_rows writes what has happened by the end date."""

    order_id: str
    order_number: int
    customer: Customer
    created_at: datetime
    day: date
    channel: str
    utm: tuple[str | None, str | None, str | None]
    country: str
    is_test: bool
    cancelled_at: datetime | None = None
    cancel_reason: str | None = None
    lines: list[Line] = field(default_factory=list)
    codes: list[tuple[str, int, str]] = field(default_factory=list)
    shipping: int = 0
    paid_in_cash: bool = False
    location_id: str | None = None
    city: str = ""
    city_centre: tuple[float, float] = (0.0, 0.0)
    identified: bool = True
    # When each parcel ships, and each refund with the units of each line on it.
    shipped_at: list[datetime] = field(default_factory=list)
    refunds: list[tuple[datetime, list[tuple[Line, int]]]] = field(default_factory=list)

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
                if v.product.category == category
                and (v.product.in_stores or not store)
                and v.carried[store]
            ]
            if pool:
                self.pools[category] = (pool, list(accumulate(v.weight for v in pool)))
        self.categories = list(self.pools)
        self.weights = [CATEGORY_WEIGHTS[c] for c in self.categories]

    def pick(self, rng: random.Random, day: date) -> Variant | None:
        for _ in range(50):
            category = rng.choices(self.categories, self.weights)[0]
            pool, cumulative = self.pools[category]
            variant = pool[bisect_right(cumulative, rng.random() * cumulative[-1])]
            if variant.sellable(day, self.store):
                return variant
        return None


# seconds after midnight, sales channel, customer, and "new", "returning" or "test"
type Slot = tuple[int, str, Customer, str]


def _channel(history: History, rng: random.Random, day: date) -> tuple[int, str]:
    """When an order of the day is placed and through which channel."""
    store = history.store_expected(day) / history.expected(day)
    if rng.random() < store:
        return hour_seconds(rng, STORE_HOURS), "store"
    hours = EVENING_HOURS if day.weekday() in (0, 6) else ONLINE_HOURS
    seconds = hour_seconds(rng, hours)
    return seconds, rng.choices(ONLINE_CHANNELS, ONLINE_CHANNEL_WEIGHTS)[0]


def _new_customers(
    history: History, seed: int, day: date
) -> list[tuple[int, str, Customer]]:
    """The day's first orders, each by a new customer, and when each customer
    comes back. A cohort depends on its day alone: its size follows the demand
    curve, and its returns are planned on the demand clock, so repeat orders
    follow the seasons."""
    rng = stream(seed, "customers", day)
    count = poisson(rng, history.expected(day) * NEW_SHARE)
    slots = sorted(_channel(history, rng, day) for _ in range(count))
    cohort = []
    stamp = day.strftime("%Y%m%d")
    for ordinal, (seconds, channel) in enumerate(slots, 1):
        customer = new_customer(
            rng,
            f"cus_{stamp}{ordinal:04d}",
            at(day, seconds),
            channel == "store",
            REPEAT_SHARE,
        )
        if customer.repeater:
            index = (day - history.planned).days
            horizon = min(len(history.clock), index + CUSTOMER_LIFETIME_DAYS)
            while True:
                gap = round(rng.triangular(*GAP) * CLOCK_UNITS)
                target = history.clock[index] + gap
                index = bisect_left(history.clock, target, index + 1, horizon)
                if index >= horizon:
                    break
                customer.returns_on.append(history.planned + timedelta(days=index))
                if rng.random() < CHURN:
                    break
        cohort.append((seconds, channel, customer))
    return cohort


def generate_orders(
    history: History, catalog: Catalog, seed: int
) -> tuple[list["Order"], list[Customer]]:
    """Every order from `history.first` to `history.last`, in time order, and
    the staff accounts that place the test orders. Customers
    are planned from `history.planned`, so a returning customer's first order
    can lie before the days made here."""
    pickers = {store: _Picker(catalog, store) for store in (False, True)}
    returning: dict[date, list[Customer]] = defaultdict(list)
    first_orders: dict[date, list[tuple[int, str, Customer]]] = {}
    for day in history.days(history.planned, history.last):
        cohort = _new_customers(history, seed, day)
        if day >= history.first:
            first_orders[day] = cohort
        for _, _, customer in cohort:
            for later in customer.returns_on:
                returning[later].append(customer)
    staff = testers(seed)
    made: list[Order] = []
    for day in history.days(history.first, history.last):
        slots: list[Slot] = [(s, c, cust, "new") for s, c, cust in first_orders[day]]
        back = stream(seed, "returning", day)
        for customer in returning.get(day, []):
            seconds, channel = _channel(history, back, day)
            slots.append((seconds, channel, customer, "returning"))
        tests = stream(seed, "tests", day)
        for _ in range(poisson(tests, history.expected(day) * TEST_SHARE)):
            seconds, channel = _channel(history, tests, day)
            slots.append((seconds, channel, tests.choice(staff), "test"))
        slots.sort(key=lambda slot: (slot[0], slot[2].customer_id))
        made += _place(history, catalog, seed, pickers, day, slots)
    return made, staff


def testers(seed: int) -> list[Customer]:
    """The staff accounts that place the test orders: the shop's first customer
    records, cus_000001 to cus_000004, made before any window."""
    rng = stream(seed, "testers", ANCHOR)
    accounts = []
    for number in range(1, TEST_CUSTOMERS + 1):
        made = ANCHOR - timedelta(days=rng.randint(400, 900))
        moment = at(made, rng.randrange(7 * 3600, 16 * 3600))
        tester = new_customer(rng, f"cus_{number:06d}", moment, False, 0.0)
        tester.accepts_marketing = False
        accounts.append(tester)
    return accounts


def _place(
    history: History,
    catalog: Catalog,
    seed: int,
    pickers: dict[bool, _Picker],
    day: date,
    slots: list[Slot],
) -> list["Order"]:
    rng = stream(seed, "orders", day)
    stamp = day.strftime("%Y%m%d")
    orders = []
    for ordinal, (seconds, channel, customer, kind) in enumerate(slots, 1):
        is_new = kind == "new"
        moment = at(day, seconds)
        number = int(stamp) * 10_000 + ordinal
        order = Order(
            order_id=f"ord_{number}",
            order_number=number,
            customer=customer,
            created_at=moment,
            day=day,
            channel=channel,
            utm=(None, None, None),
            country=customer.country_code,
            is_test=kind == "test",
            paid_in_cash=channel == "store" and rng.random() < 0.2,
        )
        if channel in ("web", "app"):
            order.utm = marketing.landing(rng, day, is_new, order.country)
        orders.append(order)
        _fill(rng, pickers[channel == "store"], order)
        _discount(rng, order, is_new)
        _cancel(rng, order)
        _unfulfillable(rng, order)
    return orders


def _fill(rng: random.Random, picker: _Picker, order: Order) -> None:
    wanted = rng.choices(list(LINES_PER_ORDER), list(LINES_PER_ORDER.values()))[0]
    chosen: list[Variant] = []
    for _ in range(wanted * 3):
        variant = picker.pick(rng, order.day)
        if variant is not None and variant not in chosen:
            chosen.append(variant)
        if len(chosen) == wanted:
            break
    for number, variant in enumerate(chosen, 1):
        category = variant.product.category
        quantity = 1
        if category != "gift_card":
            quantity = rng.choices(list(QUANTITIES), list(QUANTITIES.values()))[0]
        original = variant.list_price(order.day)
        depth = _sale_depth(rng, order.day, category)
        line = Line(
            line_id=f"oli_{order.order_number}{number:02d}",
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


def _discount(rng: random.Random, order: Order, is_new: bool) -> None:
    """Discount codes and the home bundle deal, spread over the lines, then shipping."""
    eligible = [line for line in order.lines if not line.is_gift_card]
    online = order.channel in ("web", "app")
    code: tuple[str, str, int] | None = None
    if is_black_friday(order.day) and order.channel != "marketplace":
        if rng.random() < 0.78:
            year = order.day.year % 100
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


def _cancel(rng: random.Random, order: Order) -> None:
    """Cancelled within a day; order_rows shows it once the end date reaches it."""
    if order.channel == "store" or order.is_test or rng.random() >= CANCEL_SHARE:
        return
    order.cancelled_at = order.created_at + timedelta(
        seconds=rng.randrange(600, 23 * 3600)
    )
    reasons = list(CANCEL_REASONS)
    order.cancel_reason = rng.choices(reasons, list(CANCEL_REASONS.values()))[0]


def _unfulfillable(rng: random.Random, order: Order) -> None:
    """One line of a larger online order could not be picked; after_sale refunds
    it unsent when the first parcel ships, and it never leaves the stock."""
    if order.channel == "store" or not order.counts:
        return
    lines = [line for line in order.lines if not line.is_gift_card]
    if rng.random() < INVENTORY_CANCEL_SHARE and len(order.lines) >= 2 and lines:
        rng.choice(lines).fulfillable = False


def in_stores(seed: int, orders: list[Order]) -> None:
    """The store of each store order, whose country the order takes, and the
    orders with no customer on them: every marketplace order, and store orders
    paid without a receipt email."""
    for order in orders:
        if order.channel == "marketplace":
            order.identified = False
        elif order.channel == "store":
            rng = stream(seed, "stores", order.order_id)
            location = rng.choices(list(LOCATIONS), list(LOCATIONS.values()))
            order.location_id = location[0]
            order.country = STORE_COUNTRIES[order.location_id]
            order.identified = rng.random() >= ANONYMOUS_STORE_SHARE


def store_visits(
    history: History, seed: int, orders: list[Order]
) -> list[dict[str, Any]]:
    """Visits around the day's expected store orders over the conversion, and
    never fewer than the orders the store took."""
    sold = Counter(
        (o.day, o.location_id) for o in orders if o.channel == "store" and not o.is_test
    )
    rows = []
    for d in history.dates:
        rng = stream(seed, "store_visits", d)
        for location, share in LOCATIONS.items():
            visits = history.store_expected(d) * share / STORE_CONVERSION[d.weekday()]
            visits = max(round(visits * rng.uniform(0.9, 1.1)), sold[d, location])
            rows.append({"date": d, "location_id": location, "visits": visits})
    return rows


def order_rows(orders: list[Order], end_at: datetime) -> list[dict[str, Any]]:
    """Each order as it stands at the end of the end date."""
    rows = []
    for o in orders:
        latitude, longitude = o.city_centre
        total = o.total_price
        cancelled = (
            o.cancelled_at if o.cancelled_at and o.cancelled_at <= end_at else None
        )
        if cancelled is not None or o.paid_in_cash:
            fee = 0
        elif o.channel == "store":
            fee = round(total * 0.009)
        else:
            fee = round(total * 0.014) + 25
        shipped = [moment for moment in o.shipped_at if moment <= end_at]
        refunds = [(moment, lines) for moment, lines in o.refunds if moment <= end_at]
        updated = max([o.created_at, *shipped, *(moment for moment, _ in refunds)])
        financial = "paid"
        if cancelled is not None:
            updated, financial = max(updated, cancelled), "voided"
        elif refunds:
            refunded: Counter[Line] = Counter()
            for _, lines in refunds:
                for line, quantity in lines:
                    refunded[line] += quantity
            whole = all(refunded[line] == line.quantity for line in o.lines)
            financial = "refunded" if whole else "partially_refunded"
        if o.channel == "store":
            fulfillment = "fulfilled" if o.counts else "unfulfilled"
        elif not shipped:
            fulfillment = "unfulfilled"
        elif len(shipped) < len(o.shipped_at) or not all(
            line.fulfillable for line in o.lines
        ):
            fulfillment = "partial"
        else:
            fulfillment = "fulfilled"
        source, medium, campaign = o.utm
        rows.append(
            {
                "order_id": o.order_id,
                "order_number": o.order_number,
                "customer_id": o.customer.customer_id if o.identified else None,
                "created_at": o.created_at,
                "updated_at": updated,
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
                "financial_status": financial,
                "fulfillment_status": fulfillment,
                "cancelled_at": cancelled,
                "cancel_reason": o.cancel_reason if cancelled else None,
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
