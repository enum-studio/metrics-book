"""Daily exchange rates against the euro, the way a central bank publishes them:
one rate per currency on each weekday, none at weekends. The shop sells in EUR
only, so nothing in the sample needs converting; the rates are there so the
conversion rate base package builds and its tests run on real-looking gaps."""

import math
from datetime import date, timedelta
from decimal import Decimal

from .history import ANCHOR, History, stream

type Rows = list[dict[str, object]]

BASE_CURRENCY = "EUR"
# Each currency's central rate and how far it drifts over the years and moves in
# a day, as shares of the rate. The Danish krone is pegged to the euro, so it
# barely moves.
CURRENCIES = {
    "DKK": (Decimal("7.4600"), 0.0008, 0.0002),
    "SEK": (Decimal("11.2000"), 0.04, 0.004),
    "NOK": (Decimal("11.5000"), 0.04, 0.004),
    "GBP": (Decimal("0.8500"), 0.03, 0.003),
    "USD": (Decimal("1.0800"), 0.05, 0.004),
}
# Slow waves the rates drift on, in days.
WAVES = (1_461, 547, 173)
# A week before the first day, so the first day has a rate even when it is a
# Saturday or a Sunday.
DAYS_BEFORE_HISTORY = 7
SATURDAY = 5
PLACES = Decimal("0.0001")


def rate_on(seed: int, currency: str, day: date) -> Decimal:
    """A smooth drift of the date plus the day's own noise, so a day's rate is
    the same in every run."""
    centre, drift, daily = CURRENCIES[currency]
    phase = stream(seed, "exchange_rates", currency).random() * 2 * math.pi
    t = (day - ANCHOR).days
    wave = sum(
        math.sin(2 * math.pi * t / period + phase * (k + 1)) / (k + 1)
        for k, period in enumerate(WAVES)
    )
    noise = stream(seed, "exchange_rates", f"{currency}:{day}").gauss(0, daily)
    return (centre * Decimal(str(1 + drift * wave / 1.83 + noise))).quantize(PLACES)


def daily_rates(history: History, seed: int) -> Rows:
    """One row per weekday and currency, from a week before the first day to the
    last day."""
    first = history.start - timedelta(days=DAYS_BEFORE_HISTORY)
    weekdays = [
        day for day in history.days(first, history.end) if day.weekday() < SATURDAY
    ]
    return [
        {
            "date": day,
            "base_currency": BASE_CURRENCY,
            "currency": currency,
            "rate": rate_on(seed, currency, day),
        }
        for currency in CURRENCIES
        for day in weekdays
    ]
