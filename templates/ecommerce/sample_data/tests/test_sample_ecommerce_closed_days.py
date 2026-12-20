"""A closed day reads the same on every run day.

Two runs whose end dates are a day apart, and two a month apart, share all of
their windows but the edges. Every total by its own date (orders placed,
refunds paid, spend, sessions, store visits, stock) is equal on each day both
cover, and every total by order date, the later events of the order included,
is equal for each order date at least 120 days before the earlier end. Refunds
count only orders inside the window, so refunds paid are compared from 120
days after the later window starts.
"""

from collections import Counter, defaultdict
from collections.abc import Callable
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

import pytest
from sample_data_support import END_DATE

type Rows = dict[str, list[dict[str, Any]]]

SCALE = 0.02
SETTLE_DAYS = 120
HISTORY_DAYS = 1095


@pytest.fixture(scope="module", params=[1, 30], ids=["a_day_apart", "a_month_apart"])
def runs(
    request: pytest.FixtureRequest, generate_rows: Callable[..., Rows]
) -> tuple[Rows, Rows, date]:
    earlier_end = END_DATE - timedelta(days=request.param)
    earlier = generate_rows(seed=42, scale=SCALE, end_date=earlier_end)
    later = generate_rows(seed=42, scale=SCALE, end_date=END_DATE)
    return earlier, later, earlier_end


def shared_days(earlier_end: date) -> list[date]:
    first = END_DATE - timedelta(days=HISTORY_DAYS - 1)
    return [first + timedelta(days=n) for n in range((earlier_end - first).days + 1)]


def by_date(rows: list[dict[str, Any]], column: str) -> dict[date, list[Any]]:
    """The rows of each day, in the order the run gives them."""
    days: dict[date, list[Any]] = defaultdict(list)
    for row in rows:
        moment = row[column]
        days[moment.date() if hasattr(moment, "hour") else moment].append(row)
    return days


def order_date_totals(rows: Rows) -> dict[date, tuple[int, Decimal, int, Decimal]]:
    """Per order date: orders that went ahead, net sales excl VAT after refunds,
    units returned, and the costs of shipping and returns."""
    went_ahead = {
        o["order_id"]: o["created_at"].date()
        for o in rows["orders"]
        if not o["is_test"] and o["cancelled_at"] is None
    }
    orders: Counter[date] = Counter(went_ahead.values())
    net: dict[date, Decimal] = defaultdict(Decimal)
    for line in rows["order_lines"]:
        day = went_ahead.get(line["order_id"])
        if day is not None:
            paid = line["quantity"] * line["unit_price"] - line["total_discount"]
            net[day] += paid / Decimal(str(1 + line["vat_rate"]))
    for refund in rows["refunds"]:
        day = went_ahead.get(refund["order_id"])
        if day is not None:
            for line in refund["refund_lines"]:
                net[day] -= line["subtotal"] - line["total_tax"]
    returned: Counter[date] = Counter()
    costs: dict[date, Decimal] = defaultdict(Decimal)
    for ret in rows["returns"]:
        day = went_ahead.get(ret["order_id"])
        if day is not None:
            returned[day] += ret["quantity"]
            costs[day] += ret["return_shipping_cost"] + ret["handling_cost"]
    for parcel in rows["fulfillments"]:
        day = went_ahead.get(parcel["order_id"])
        if day is not None:
            costs[day] += parcel["shipping_cost"] + parcel["packaging_cost"]
    return {
        day: (orders[day], net[day], returned[day], costs[day])
        for day in set(orders) | set(net)
    }


def test_order_date_totals_hold_from_120_days_after_the_order(
    runs: tuple[Rows, Rows, date],
) -> None:
    earlier, later, earlier_end = runs
    closed = [
        d for d in shared_days(earlier_end) if d <= earlier_end - timedelta(SETTLE_DAYS)
    ]
    before, after = order_date_totals(earlier), order_date_totals(later)
    assert len(closed) > 900
    for day in closed:
        assert before.get(day) == after.get(day), day
    # A refund lands after its order: 1 March's net sales change in April, so
    # the last days before the end are not closed yet.
    assert any(before.get(d) != after.get(d) for d in shared_days(earlier_end)[-60:])


def test_every_row_of_a_closed_order_is_the_same(
    runs: tuple[Rows, Rows, date],
) -> None:
    earlier, later, earlier_end = runs
    first = shared_days(earlier_end)[0]
    last = earlier_end - timedelta(SETTLE_DAYS)

    def closed(rows: Rows) -> set[str]:
        return {
            o["order_id"]
            for o in rows["orders"]
            if first <= o["created_at"].date() <= last
        }

    ids = closed(earlier)
    assert ids == closed(later)
    for name in (
        "orders",
        "order_lines",
        "refunds",
        "returns",
        "fulfillments",
        "complaints",
    ):
        mine = [row for row in earlier[name] if row["order_id"] in ids]
        theirs = [row for row in later[name] if row["order_id"] in ids]
        assert sorted(map(repr, mine)) == sorted(map(repr, theirs)), name


@pytest.mark.parametrize(
    ("name", "column"),
    [
        ("ad_spend", "date"),
        ("web_sessions", "date"),
        ("store_visits", "date"),
        ("inventory_snapshots", "snapshot_date"),
        ("stock_receipts", "received_at"),
        ("rates", "date"),
    ],
)
def test_event_date_rows_are_the_same_on_every_shared_day(
    runs: tuple[Rows, Rows, date], name: str, column: str
) -> None:
    earlier, later, earlier_end = runs
    before, after = by_date(earlier[name], column), by_date(later[name], column)
    days = shared_days(earlier_end)
    assert sum(len(before[d]) for d in days) > 0, name
    for day in days:
        assert sorted(map(repr, before[day])) == sorted(map(repr, after[day])), (
            name,
            day,
        )


def test_orders_placed_and_refunds_paid_are_the_same_on_every_shared_day(
    runs: tuple[Rows, Rows, date],
) -> None:
    earlier, later, earlier_end = runs
    days = shared_days(earlier_end)
    placed = [
        Counter(o["created_at"].date() for o in rows["orders"])
        for rows in (earlier, later)
    ]
    for day in days:
        assert placed[0][day] == placed[1][day], day

    def paid(rows: Rows) -> dict[date, Decimal]:
        totals: dict[date, Decimal] = defaultdict(Decimal)
        for refund in rows["refunds"]:
            amount = refund["shipping_refund_amount"] + sum(
                line["subtotal"] for line in refund["refund_lines"]
            )
            totals[refund["created_at"].date()] += amount
        return totals

    before, after = paid(earlier), paid(later)
    settled = [d for d in days if d >= days[0] + timedelta(SETTLE_DAYS)]
    assert sum(before[d] for d in settled) > 0
    for day in settled:
        assert before[day] == after[day], day


def test_new_customers_by_first_order_in_the_window_hold_after_its_first_120_days(
    runs: tuple[Rows, Rows, date],
) -> None:
    """The marts call a customer new on their first order inside the window, so
    a customer whose first order has left it is new again at their next order.
    That next order is one gap at most after the window's start, and the gap is
    under 120 days, so from then on both runs count the same new customers."""
    earlier, later, earlier_end = runs

    def new_customers(rows: Rows) -> Counter[date]:
        first: dict[str, date] = {}
        for o in sorted(rows["orders"], key=lambda o: o["created_at"]):
            if not o["is_test"] and o["customer_id"] is not None:
                first.setdefault(o["customer_id"], o["created_at"].date())
        return Counter(first.values())

    before, after = new_customers(earlier), new_customers(later)
    days = shared_days(earlier_end)
    settled = [d for d in days if d >= days[0] + timedelta(SETTLE_DAYS)]
    assert sum(before[d] for d in settled) > 0
    for day in settled:
        assert before[day] == after[day], day
