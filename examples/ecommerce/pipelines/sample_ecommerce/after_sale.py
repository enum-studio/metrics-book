"""After the sale: lines cancelled for want of stock, goodwill, returns, refunds.

Each is drawn whole from the order's day, or for a month's kept returns from
its calendar month, whatever the run's end date; the rows show what has
happened by the end of the end date.
"""

import random
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any

from .history import RETURNS_SPIKE, RETURNS_SPIKE_DAYS, money, stream, yearly
from .orders import Line, Order
from .service import CARRIER_COST, Complaint, Fulfillment, by_day

GOODWILL_CATEGORIES = ("damaged_item", "quality", "wrong_item")
# The share of orders with any return, by sales channel.
RETURNING_ORDERS = {"web": 0.27, "app": 0.25, "marketplace": 0.37, "store": 0.085}
# In an order with returns, the chance a line comes back, by reason.
RETURN_REASONS = {
    "apparel": {
        "size_too_small": 0.090,
        "size_too_large": 0.090,
        "not_as_described": 0.070,
        "damaged": 0.015,
        "changed_mind": 0.090,
        "other": 0.025,
    },
    "footwear": {
        "size_too_small": 0.125,
        "size_too_large": 0.100,
        "not_as_described": 0.050,
        "damaged": 0.020,
        "changed_mind": 0.085,
        "other": 0.025,
    },
    "accessories": {
        "not_as_described": 0.080,
        "damaged": 0.035,
        "changed_mind": 0.100,
        "other": 0.020,
    },
    "home": {
        "not_as_described": 0.040,
        "damaged": 0.045,
        "changed_mind": 0.045,
        "other": 0.015,
    },
}
REJECTED_SHARE = 0.04
STORE_CREDIT_SHARE = 0.08
# The chance a size return is exchanged for the next size, by category; other
# returns are rarely exchanged.
SIZE_EXCHANGE_SHARE = {"footwear": 0.35, "apparel": 0.20}
OTHER_EXCHANGE_SHARE = 0.02
# Every calendar month keeps an accepted return for a size too small and one
# for another reason, so a month's returns split by reason at any scale. A run
# of scale 0.1 or more draws both in every month already.
KEPT_REASONS = ("size_too_small", "changed_mind")


@dataclass(slots=True, eq=False)
class Return:
    return_id: str
    line: Line
    requested_at: datetime
    received_at: datetime  # when it arrives, or would
    quantity: int
    reason: str
    rejected: bool
    resolution: str
    # The parcel's prepaid label, this line's share: before it arrives the label
    # covers every line in it, after it the lines not rejected.
    label_sent: int = 0
    label: int = 0
    handling: int = 0


@dataclass(slots=True, eq=False)
class Refund:
    refund_id: str
    order: Order
    created_at: datetime
    reason: str
    shipping: int = 0
    lines: list[tuple[Line, int]] = field(default_factory=list)


def refund_and_return(
    seed: int,
    orders: list[Order],
    shipped: dict[Order, list[Fulfillment]],
    complaints: list[Complaint],
) -> tuple[list[Refund], list[Return]]:
    complained: dict[Order, list[Complaint]] = defaultdict(list)
    for complaint in complaints:
        complained[complaint.order].append(complaint)
    refunds: list[Refund] = []
    returns: list[Return] = []

    def record(order: Order, refund: Refund | None) -> None:
        if refund is None:
            return
        refund.refund_id = f"ref_{order.order_number}{len(order.refunds) + 1:02d}"
        refunds.append(refund)
        for line, quantity in refund.lines:
            line.refunded += quantity
        order.refunds.append((refund.created_at, refund.lines))

    for day, placed in by_day(orders).items():
        rng = stream(seed, "returns", day)
        settle = stream(seed, "resolutions", day)
        for order in placed:
            fulfillments = shipped.get(order, [])
            if fulfillments and not all(line.fulfillable for line in order.lines):
                record(order, _out_of_stock(order, fulfillments[0]))
            for complaint in complained[order]:
                record(order, _goodwill(rng, complaint))
            handed_over = _handed_over(order, fulfillments)
            chance = RETURNING_ORDERS[order.channel]
            if handed_over is not None and rng.random() < chance:
                record(order, _return(rng, settle, order, handed_over, returns))
    returned = {r.line.order for r in returns}
    months: dict[date, list[Order]] = defaultdict(list)
    for order in orders:
        months[order.day.replace(day=1)].append(order)
    for month, wanted in _missing_reasons(months, returns).items():
        rng = stream(seed, "kept_returns", month)
        for order in months[month]:
            handed_over = _handed_over(order, shipped.get(order, []))
            if not wanted or handed_over is None or order in returned:
                continue
            for reason in wanted:
                line = _returnable(order, reason)
                if line is not None:
                    kept = line, reason
                    record(order, _return(rng, rng, order, handed_over, returns, kept))
                    wanted.remove(reason)
                    break
    refunds.sort(key=lambda r: r.created_at)
    returns.sort(key=lambda r: r.requested_at)
    return refunds, returns


def _handed_over(order: Order, fulfillments: list[Fulfillment]) -> datetime | None:
    if order.channel == "store" and order.counts:
        return order.created_at
    return fulfillments[0].delivered_at if fulfillments else None


def _missing_reasons(
    months: dict[date, list[Order]], returns: list[Return]
) -> dict[date, list[str]]:
    """The kept reasons each calendar month has no accepted return for:
    size_too_small, and changed_mind when the month has no other reason."""
    reasons: dict[date, set[str]] = {month: set() for month in months}
    for ret in returns:
        if not ret.rejected:
            reasons[ret.line.order.day.replace(day=1)].add(ret.reason)
    missing = {}
    for month, drawn in reasons.items():
        size, other = KEPT_REASONS
        wanted = [size] if size not in drawn else []
        if not drawn - {size}:
            wanted.append(other)
        if wanted:
            missing[month] = wanted
    return missing


def _returnable(order: Order, reason: str) -> Line | None:
    """The order's first line that can come back for this reason."""
    for line in order.lines:
        if (
            not line.is_gift_card
            and line.fulfillable
            and line.quantity > line.refunded
            and reason in RETURN_REASONS[line.variant.product.category]
        ):
            return line
    return None


def _out_of_stock(order: Order, first: Fulfillment) -> Refund:
    """The line that could not be picked is refunded unsent at the first parcel."""
    lines = [(line, line.quantity) for line in order.lines if not line.fulfillable]
    return Refund("", order, first.created_at, "cancellation", lines=lines)


def _goodwill(rng: random.Random, complaint: Complaint) -> Refund | None:
    """A damaged or wrong item is refunded and kept; a late parcel's shipping back."""
    order = complaint.order
    at = complaint.resolved_at or complaint.created_at + timedelta(days=1)
    if complaint.category in GOODWILL_CATEGORIES and rng.random() < 0.6:
        lines = [
            line
            for line in order.lines
            if line.fulfillable
            and not line.is_gift_card
            and line.refunded < line.quantity
        ]
        if lines:
            return Refund("", order, at, "goodwill", lines=[(rng.choice(lines), 1)])
    if complaint.category == "late_delivery" and order.shipping and rng.random() < 0.4:
        return Refund("", order, at, "goodwill", shipping=order.shipping)
    return None


def _return(
    rng: random.Random,
    settle: random.Random,
    order: Order,
    handed_over: datetime,
    returns: list[Return],
    kept: tuple[Line, str] | None = None,
) -> Refund | None:
    """One parcel back per order; the refund follows once it is received, if the
    customer chose one. `settle` draws the resolutions and the costs. A kept
    return sends back only its line, for its reason, and is accepted."""
    in_store = order.channel == "store"
    requested = handed_over + timedelta(days=rng.uniform(1, 21 if in_store else 14))
    spike = yearly(requested.date(), RETURNS_SPIKE, RETURNS_SPIKE_DAYS)
    received = requested if in_store else requested + timedelta(days=rng.uniform(3, 8))
    refund = Refund("", order, received + timedelta(hours=rng.uniform(2, 48)), "return")
    parcel: list[Return] = []
    sent: list[Return] = []
    for line in order.lines:
        left = line.quantity - line.refunded
        if line.is_gift_card or not line.fulfillable or left == 0:
            continue
        if kept is None:
            reason = _reason(rng, line.variant.product.category, spike)
        else:
            reason = kept[1] if line is kept[0] else None
        if reason is None:
            continue
        quantity = left if left == 1 or rng.random() < 0.7 else 1
        rejected = kept is None and rng.random() < REJECTED_SHARE
        exchange = OTHER_EXCHANGE_SHARE
        if reason.startswith("size_"):
            exchange = SIZE_EXCHANGE_SHARE[line.variant.product.category]
        resolution = settle.choices(
            ("refund", "exchange", "store_credit"),
            (1 - exchange - STORE_CREDIT_SHARE, exchange, STORE_CREDIT_SHARE),
        )[0]
        ret = Return(
            f"ret_{line.line_id.removeprefix('oli_')}",
            line,
            requested,
            received,
            quantity,
            reason,
            rejected,
            resolution,
        )
        returns.append(ret)
        sent.append(ret)
        if not rejected:
            parcel.append(ret)
            ret.handling = settle.randint(150, 250) + 40 * (quantity - 1)
            if resolution == "refund":
                refund.lines.append((line, quantity))
    if sent and not in_store:
        label = CARRIER_COST[order.country] + settle.randint(-30, 60)
        if parcel:
            for ret in parcel:
                ret.label = label // len(parcel)
            parcel[0].label += label % len(parcel)
        for ret in sent:
            ret.label_sent = label // len(sent)
        sent[0].label_sent += label % len(sent)
    return refund if refund.lines else None


def _reason(rng: random.Random, category: str, spike: bool) -> str | None:
    """Why a line comes back, or None; footwear runs small during the spike."""
    draw = rng.random()
    for reason, chance in RETURN_REASONS[category].items():
        doubled = spike and category == "footwear" and reason == "size_too_small"
        weight = chance * 2 if doubled else chance
        if draw < weight:
            return reason
        draw -= weight
    return None


def refund_rows(refunds: list[Refund], end_at: datetime) -> list[dict[str, Any]]:
    rows = []
    for refund in refunds:
        if refund.created_at > end_at:
            continue
        rate = refund.order.vat_rate
        lines = []
        for line, quantity in refund.lines:
            net = line.value - line.total_discount
            subtotal = round(net * quantity / line.quantity)
            lines.append(
                {
                    "order_line_id": line.line_id,
                    "quantity": quantity,
                    "subtotal": money(subtotal),
                    "total_tax": money(round(subtotal * rate / (1 + rate))),
                }
            )
        rows.append(
            {
                "refund_id": refund.refund_id,
                "order_id": refund.order.order_id,
                "created_at": refund.created_at,
                "reason": refund.reason,
                "shipping_refund_amount": money(refund.shipping),
                "refund_lines": lines,
            }
        )
    return rows


def return_rows(returns: list[Return], end_at: datetime) -> list[dict[str, Any]]:
    rows = []
    for r in returns:
        if r.requested_at > end_at:
            continue
        arrived = r.received_at <= end_at
        if arrived:
            status = "rejected" if r.rejected else "received"
        elif r.requested_at + timedelta(days=1) <= end_at:
            status = "in_transit"
        else:
            status = "requested"
        rows.append(
            {
                "return_id": r.return_id,
                "order_id": r.line.order.order_id,
                "order_line_id": r.line.line_id,
                "requested_at": r.requested_at,
                "received_at": r.received_at if arrived else None,
                "quantity": r.quantity,
                "reason": r.reason,
                "status": status,
                "resolution": r.resolution,
                "return_shipping_cost": money(r.label if arrived else r.label_sent),
                "handling_cost": money(r.handling if status == "received" else 0),
            }
        )
    return rows
