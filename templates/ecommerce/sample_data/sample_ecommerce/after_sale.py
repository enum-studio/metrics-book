"""After the sale: lines cancelled for want of stock, goodwill, returns, refunds."""

import random
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from .history import RETURNS_SPIKE_DAYS, RETURNS_SPIKE_OFFSET, History, money
from .orders import Line, Order
from .service import CARRIER_COST, Complaint, Fulfillment

INVENTORY_CANCEL_SHARE = 0.012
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


@dataclass(slots=True, eq=False)
class Return:
    line: Line
    requested_at: datetime
    received_at: datetime | None
    quantity: int
    reason: str
    status: str
    resolution: str
    label: int = 0  # the parcel's prepaid label, its share on this line
    handling: int = 0


@dataclass(slots=True, eq=False)
class Refund:
    order: Order
    created_at: datetime
    reason: str
    shipping: int = 0
    lines: list[tuple[Line, int]] = field(default_factory=list)


def refund_and_return(
    history: History,
    rng: random.Random,
    settle: random.Random,
    orders: list[Order],
    shipped: dict[Order, list[Fulfillment]],
    complaints: list[Complaint],
) -> tuple[list[Refund], list[Return]]:
    complained: dict[Order, list[Complaint]] = defaultdict(list)
    for complaint in complaints:
        complained[complaint.order].append(complaint)
    refunds: list[Refund] = []
    returns: list[Return] = []

    def record(refund: Refund | None) -> None:
        if refund is None or refund.created_at > history.end_at:
            return
        refunds.append(refund)
        for line, quantity in refund.lines:
            line.refunded += quantity
        refund.order.updated_at = max(refund.order.updated_at, refund.created_at)
        whole = all(line.refunded == line.quantity for line in refund.order.lines)
        refund.order.financial_status = "refunded" if whole else "partially_refunded"

    for order in orders:
        fulfillments = shipped.get(order, [])
        if fulfillments and rng.random() < INVENTORY_CANCEL_SHARE:
            record(_out_of_stock(rng, order, fulfillments[0]))
        for complaint in complained[order]:
            record(_goodwill(rng, complaint))
        if order.channel == "store" and order.counts:
            handed_over: datetime | None = order.created_at
        else:
            handed_over = fulfillments[0].delivered_at if fulfillments else None
        if handed_over is not None and rng.random() < RETURNING_ORDERS[order.channel]:
            record(_return(history, rng, settle, order, handed_over, returns))
    refunds.sort(key=lambda r: r.created_at)
    returns.sort(key=lambda r: r.requested_at)
    return refunds, returns


def _out_of_stock(
    rng: random.Random, order: Order, first: Fulfillment
) -> Refund | None:
    """One line of a larger order could not be picked, so it is refunded unsent."""
    lines = [line for line in order.lines if not line.is_gift_card]
    if len(order.lines) < 2 or not lines:
        return None
    line = rng.choice(lines)
    line.fulfillable = False
    order.fulfillment_status = "partial"
    return Refund(
        order, first.created_at, "cancellation", lines=[(line, line.quantity)]
    )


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
            return Refund(order, at, "goodwill", lines=[(rng.choice(lines), 1)])
    if complaint.category == "late_delivery" and order.shipping and rng.random() < 0.4:
        return Refund(order, at, "goodwill", shipping=order.shipping)
    return None


def _return(
    history: History,
    rng: random.Random,
    settle: random.Random,
    order: Order,
    handed_over: datetime,
    returns: list[Return],
) -> Refund | None:
    """One parcel back per order; the refund follows once it is received, if the
    customer chose one. `settle` draws the resolutions and the costs."""
    in_store = order.channel == "store"
    requested = handed_over + timedelta(days=rng.uniform(1, 21 if in_store else 14))
    if requested > history.end_at:
        return None
    offset = history.offset(history.day_index(requested))
    spike = 0 <= offset - RETURNS_SPIKE_OFFSET < RETURNS_SPIKE_DAYS
    received = requested if in_store else requested + timedelta(days=rng.uniform(3, 8))
    refund = Refund(order, received + timedelta(hours=rng.uniform(2, 48)), "return")
    parcel: list[Return] = []
    for line in order.lines:
        left = line.quantity - line.refunded
        if line.is_gift_card or not line.fulfillable or left == 0:
            continue
        reason = _reason(rng, line.variant.product.category, spike)
        if reason is None:
            continue
        quantity = left if left == 1 or rng.random() < 0.7 else 1
        if received <= history.end_at:
            status = "rejected" if rng.random() < REJECTED_SHARE else "received"
        elif requested + timedelta(days=1) <= history.end_at:
            status = "in_transit"
        else:
            status = "requested"
        arrived = received if status in ("received", "rejected") else None
        exchange = OTHER_EXCHANGE_SHARE
        if reason.startswith("size_"):
            exchange = SIZE_EXCHANGE_SHARE[line.variant.product.category]
        resolution = settle.choices(
            ("refund", "exchange", "store_credit"),
            (1 - exchange - STORE_CREDIT_SHARE, exchange, STORE_CREDIT_SHARE),
        )[0]
        ret = Return(line, requested, arrived, quantity, reason, status, resolution)
        returns.append(ret)
        if status != "rejected":
            parcel.append(ret)
        if status == "received":
            ret.handling = settle.randint(150, 250) + 40 * (quantity - 1)
            if resolution == "refund":
                refund.lines.append((line, quantity))
    if parcel and not in_store:
        label = CARRIER_COST[order.country] + settle.randint(-30, 60)
        for ret in parcel:
            ret.label = label // len(parcel)
        parcel[0].label += label % len(parcel)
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


def refund_rows(refunds: list[Refund]) -> list[dict[str, Any]]:
    rows = []
    for number, refund in enumerate(refunds, 1):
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
                "refund_id": f"ref_{number:06d}",
                "order_id": refund.order.order_id,
                "created_at": refund.created_at,
                "reason": refund.reason,
                "shipping_refund_amount": money(refund.shipping),
                "refund_lines": lines,
            }
        )
    return rows


def return_rows(returns: list[Return]) -> list[dict[str, Any]]:
    return [
        {
            "return_id": f"ret_{number:06d}",
            "order_id": r.line.order.order_id,
            "order_line_id": r.line.line_id,
            "requested_at": r.requested_at,
            "received_at": r.received_at,
            "quantity": r.quantity,
            "reason": r.reason,
            "status": r.status,
            "resolution": r.resolution,
            "return_shipping_cost": money(r.label),
            "handling_cost": money(r.handling),
        }
        for number, r in enumerate(returns, 1)
    ]
