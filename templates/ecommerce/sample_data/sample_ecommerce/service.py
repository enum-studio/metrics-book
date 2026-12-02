"""Service: shipping online orders, and the complaints that follow."""

import random
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Any

from .history import History, money
from .orders import Order

CARRIERS = {
    "DK": {"postnord": 0.7, "gls": 0.3},
    "SE": {"postnord": 1.0},
    "DE": {"dhl": 1.0},
    "NL": {"dhl": 0.4, "gls": 0.6},
}
PROMISED_DAYS = {"DK": 2, "SE": 3, "DE": 3, "NL": 3}
CARRIER_COST = {"DK": 450, "SE": 590, "DE": 520, "NL": 540}  # cents excl VAT
SPLIT_SHARE = 0.06
LATE_SHARE = 0.08
FAILED_SHARE = 0.01
COMPLAINT_CATEGORIES = {
    "damaged_item": 0.3,
    "wrong_item": 0.2,
    "quality": 0.3,
    "missing_item": 0.1,
    "other": 0.1,
}
CONTACT_CHANNELS = {"email": 0.50, "chat": 0.35, "phone": 0.15}
# Hours to the first reply, as the mu and sigma of a lognormal distribution.
FIRST_RESPONSE = {"email": (1.4, 0.8), "chat": (-2.5, 0.6), "phone": (-3.5, 0.5)}


@dataclass(slots=True, eq=False)
class Fulfillment:
    order: Order
    created_at: datetime
    carrier: str
    status: str
    promised_delivery_date: date
    delivered_at: datetime | None
    shipping_cost: int
    packaging_cost: int

    @property
    def late(self) -> bool:
        if self.delivered_at is None:
            return self.status == "in_transit"
        return self.delivered_at.date() > self.promised_delivery_date


@dataclass(slots=True, eq=False)
class Complaint:
    order: Order
    created_at: datetime
    category: str
    contact_channel: str
    resolved_at: datetime | None
    first_response_at: datetime | None = None


def ship(
    history: History, rng: random.Random, orders: list[Order]
) -> dict[Order, list[Fulfillment]]:
    """Fulfillments of every online order that sold; stores hand goods over."""
    shipped: dict[Order, list[Fulfillment]] = {}
    for order in orders:
        if order.channel == "store" and order.counts:
            order.fulfillment_status = "fulfilled"
        if order.channel == "store" or not order.counts:
            continue
        parts = [order.created_at + timedelta(hours=rng.lognormvariate(3.0, 0.5))]
        if len(order.lines) > 1 and rng.random() < SPLIT_SHARE:
            parts.append(parts[0] + timedelta(hours=rng.uniform(24, 96)))
        made = [_fulfillment(history, rng, order, at) for at in parts]
        fulfillments = [f for f in made if f is not None]
        if fulfillments:
            shipped[order] = fulfillments
            order.updated_at = max(order.updated_at, fulfillments[-1].created_at)
            partly = len(fulfillments) < len(parts)
            order.fulfillment_status = "partial" if partly else "fulfilled"
    return shipped


def _fulfillment(
    history: History, rng: random.Random, order: Order, at: datetime
) -> Fulfillment | None:
    if at > history.end_at:
        return None
    days = PROMISED_DAYS[order.country]
    transit = timedelta(hours=rng.uniform(18, 24 * days - 4))
    if rng.random() < LATE_SHARE:
        transit += timedelta(days=rng.randint(1, 4))
    delivered: datetime | None = at + transit
    status = "delivered"
    if rng.random() < FAILED_SHARE:
        delivered, status = None, "failed"
    elif at + transit > history.end_at:
        delivered, status = None, "in_transit"
    carriers = CARRIERS[order.country]
    return Fulfillment(
        order=order,
        created_at=at,
        carrier=rng.choices(list(carriers), list(carriers.values()))[0],
        status=status,
        promised_delivery_date=at.date() + timedelta(days=days),
        delivered_at=delivered,
        shipping_cost=CARRIER_COST[order.country] + rng.randint(-30, 60),
        packaging_cost=rng.randint(90, 140),
    )


def complain(
    history: History,
    rng: random.Random,
    orders: list[Order],
    shipped: dict[Order, list[Fulfillment]],
) -> list[Complaint]:
    """Late parcels draw most complaints; a few delivered orders draw the rest."""
    complaints = []
    for order in orders:
        if not order.counts:
            continue
        if order.channel == "store":
            if rng.random() >= 0.004:
                continue
            at = order.created_at + timedelta(days=rng.uniform(1, 30))
            category = "quality" if rng.random() < 0.6 else "other"
        elif order not in shipped:
            continue
        else:
            first = shipped[order][0]
            promised = datetime.combine(first.promised_delivery_date, time(), UTC)
            if first.status == "failed" and rng.random() < 0.3:
                at, category = (
                    promised + timedelta(days=rng.uniform(1, 3)),
                    "missing_item",
                )
            elif first.late and first.status != "failed" and rng.random() < 0.14:
                at = promised + timedelta(days=1, hours=rng.uniform(0, 36))
                category = "late_delivery"
            elif first.delivered_at is not None and rng.random() < 0.014:
                at = first.delivered_at + timedelta(days=rng.uniform(0.5, 10))
                category = rng.choices(
                    list(COMPLAINT_CATEGORIES), list(COMPLAINT_CATEGORIES.values())
                )[0]
            else:
                continue
        if at > history.end_at:
            continue
        resolved_at = at + timedelta(hours=rng.lognormvariate(2.9, 0.8))
        still_open = rng.random() < 0.02 or resolved_at > history.end_at
        resolved = None if still_open else resolved_at
        channel = rng.choices(list(CONTACT_CHANNELS), list(CONTACT_CHANNELS.values()))
        complaints.append(Complaint(order, at, category, channel[0], resolved))
    complaints.sort(key=lambda c: c.created_at)
    return complaints


def respond(history: History, rng: random.Random, complaints: list[Complaint]) -> None:
    """The first reply, never after the resolution and not yet if still to come."""
    for complaint in complaints:
        hours = rng.lognormvariate(*FIRST_RESPONSE[complaint.contact_channel])
        at = complaint.created_at + timedelta(hours=hours)
        if complaint.resolved_at is not None:
            complaint.first_response_at = min(at, complaint.resolved_at)
        elif at <= history.end_at:
            complaint.first_response_at = at


def fulfillment_rows(shipped: dict[Order, list[Fulfillment]]) -> list[dict[str, Any]]:
    fulfillments = sorted(
        (f for parts in shipped.values() for f in parts), key=lambda f: f.created_at
    )
    return [
        {
            "fulfillment_id": f"ful_{number:06d}",
            "order_id": f.order.order_id,
            "created_at": f.created_at,
            "carrier": f.carrier,
            "status": f.status,
            "promised_delivery_date": f.promised_delivery_date,
            "delivered_at": f.delivered_at,
            "shipping_cost": money(f.shipping_cost),
            "packaging_cost": money(f.packaging_cost),
        }
        for number, f in enumerate(fulfillments, 1)
    ]


def complaint_rows(complaints: list[Complaint]) -> list[dict[str, Any]]:
    return [
        {
            "complaint_id": f"cpl_{number:06d}",
            "order_id": c.order.order_id,
            "created_at": c.created_at,
            "category": c.category,
            "contact_channel": c.contact_channel,
            "first_response_at": c.first_response_at,
            "resolved_at": c.resolved_at,
        }
        for number, c in enumerate(complaints, 1)
    ]
