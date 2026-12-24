"""Service: shipping online orders, and the complaints that follow.

Each is drawn whole from the order's day, whatever the run's end date; the
rows show what has happened by the end of the end date.
"""

import random
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Any

from .history import money, stream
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
# The longest a parcel waits to ship and a complaint to be answered or
# resolved, so every event of an order settles within SETTLE_DAYS of it.
MAX_WAIT = timedelta(days=7)
MAX_RESOLUTION = timedelta(days=30)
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
    fulfillment_id: str
    order: Order
    created_at: datetime
    carrier: str
    failed: bool
    promised_delivery_date: date
    delivered_at: datetime | None  # None only when it failed
    shipping_cost: int
    packaging_cost: int

    @property
    def late(self) -> bool:
        if self.delivered_at is None:
            return False
        return self.delivered_at.date() > self.promised_delivery_date


@dataclass(slots=True, eq=False)
class Complaint:
    complaint_id: str
    order: Order
    created_at: datetime
    category: str
    contact_channel: str
    resolved_at: datetime | None  # None when it is never resolved
    first_response_at: datetime


def by_day(orders: list[Order]) -> dict[date, list[Order]]:
    days: dict[date, list[Order]] = defaultdict(list)
    for order in orders:
        days[order.day].append(order)
    return days


def ship(seed: int, orders: list[Order]) -> dict[Order, list[Fulfillment]]:
    """Fulfillments of every online order that sold; stores hand goods over."""
    shipped: dict[Order, list[Fulfillment]] = {}
    for day, placed in by_day(orders).items():
        rng = stream(seed, "shipping", day)
        for order in placed:
            if order.channel == "store" or not order.counts:
                continue
            wait = min(timedelta(hours=rng.lognormvariate(3.0, 0.5)), MAX_WAIT)
            parts = [order.created_at + wait]
            if len(order.lines) > 1 and rng.random() < SPLIT_SHARE:
                parts.append(parts[0] + timedelta(hours=rng.uniform(24, 96)))
            shipped[order] = [
                _fulfillment(rng, order, number, moment)
                for number, moment in enumerate(parts, 1)
            ]
            order.shipped_at = parts
    return shipped


def _fulfillment(
    rng: random.Random, order: Order, number: int, moment: datetime
) -> Fulfillment:
    days = PROMISED_DAYS[order.country]
    transit = timedelta(hours=rng.uniform(18, 24 * days - 4))
    if rng.random() < LATE_SHARE:
        transit += timedelta(days=rng.randint(1, 4))
    failed = rng.random() < FAILED_SHARE
    carriers = CARRIERS[order.country]
    return Fulfillment(
        fulfillment_id=f"ful_{order.order_number}{number:02d}",
        order=order,
        created_at=moment,
        carrier=rng.choices(list(carriers), list(carriers.values()))[0],
        failed=failed,
        promised_delivery_date=moment.date() + timedelta(days=days),
        delivered_at=None if failed else moment + transit,
        shipping_cost=CARRIER_COST[order.country] + rng.randint(-30, 60),
        packaging_cost=rng.randint(90, 140),
    )


def complain(
    seed: int, orders: list[Order], shipped: dict[Order, list[Fulfillment]]
) -> list[Complaint]:
    """Late parcels draw most complaints; a few delivered orders draw the rest."""
    complaints = []
    for day, placed in by_day(orders).items():
        rng = stream(seed, "complaints", day)
        replies = stream(seed, "responses", day)
        for order in placed:
            complaint = _complaint(rng, order, shipped)
            if complaint is None:
                continue
            moment, category = complaint
            hours = rng.lognormvariate(2.9, 0.8)
            resolved_at = moment + min(timedelta(hours=hours), MAX_RESOLUTION)
            never = rng.random() < 0.02
            channels = list(CONTACT_CHANNELS)
            channel = rng.choices(channels, list(CONTACT_CHANNELS.values()))[0]
            reply = replies.lognormvariate(*FIRST_RESPONSE[channel])
            first = moment + min(timedelta(hours=reply), MAX_RESOLUTION)
            complaints.append(
                Complaint(
                    complaint_id=f"cpl_{order.order_number}01",
                    order=order,
                    created_at=moment,
                    category=category,
                    contact_channel=channel,
                    resolved_at=None if never else resolved_at,
                    first_response_at=first if never else min(first, resolved_at),
                )
            )
    complaints.sort(key=lambda c: c.created_at)
    return complaints


def _complaint(
    rng: random.Random, order: Order, shipped: dict[Order, list[Fulfillment]]
) -> tuple[datetime, str] | None:
    if not order.counts:
        return None
    if order.channel == "store":
        if rng.random() >= 0.004:
            return None
        moment = order.created_at + timedelta(days=rng.uniform(1, 30))
        return moment, "quality" if rng.random() < 0.6 else "other"
    first = shipped[order][0]
    promised = datetime.combine(first.promised_delivery_date, time(), UTC)
    if first.failed and rng.random() < 0.3:
        return promised + timedelta(days=rng.uniform(1, 3)), "missing_item"
    if first.late and rng.random() < 0.14:
        return promised + timedelta(days=1, hours=rng.uniform(0, 36)), "late_delivery"
    if first.delivered_at is not None and rng.random() < 0.014:
        moment = first.delivered_at + timedelta(days=rng.uniform(0.5, 10))
        categories = list(COMPLAINT_CATEGORIES)
        return moment, rng.choices(categories, list(COMPLAINT_CATEGORIES.values()))[0]
    return None


def fulfillment_rows(
    shipped: dict[Order, list[Fulfillment]], end_at: datetime
) -> list[dict[str, Any]]:
    fulfillments = sorted(
        (f for parts in shipped.values() for f in parts if f.created_at <= end_at),
        key=lambda f: f.created_at,
    )
    rows = []
    for f in fulfillments:
        delivered = f.delivered_at
        if f.failed:
            status = "failed"
        elif delivered is not None and delivered <= end_at:
            status = "delivered"
        else:
            delivered, status = None, "in_transit"
        rows.append(
            {
                "fulfillment_id": f.fulfillment_id,
                "order_id": f.order.order_id,
                "created_at": f.created_at,
                "carrier": f.carrier,
                "status": status,
                "promised_delivery_date": f.promised_delivery_date,
                "delivered_at": delivered,
                "shipping_cost": money(f.shipping_cost),
                "packaging_cost": money(f.packaging_cost),
            }
        )
    return rows


def complaint_rows(
    complaints: list[Complaint], end_at: datetime
) -> list[dict[str, Any]]:
    rows = []
    for c in complaints:
        if c.created_at > end_at:
            continue
        resolved = c.resolved_at if c.resolved_at and c.resolved_at <= end_at else None
        first = c.first_response_at if c.first_response_at <= end_at else None
        rows.append(
            {
                "complaint_id": c.complaint_id,
                "order_id": c.order.order_id,
                "created_at": c.created_at,
                "category": c.category,
                "contact_channel": c.contact_channel,
                "first_response_at": first,
                "resolved_at": resolved,
            }
        )
    return rows
