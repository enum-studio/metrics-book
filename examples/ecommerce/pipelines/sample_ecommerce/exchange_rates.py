"""Daily exchange rates against the euro, the way a central bank publishes them:
one rate per currency on each weekday, none at weekends. The shop sells in EUR
only, so nothing in the sample needs converting; the rates are there so the
conversion rate base package builds and its tests run on real-looking gaps."""

import random
from datetime import timedelta
from decimal import Decimal

from .history import History

type Rows = list[dict[str, object]]

BASE_CURRENCY = "EUR"
# Each currency's first rate and how far it moves in a day, as a share of the rate.
# The Danish krone is pegged to the euro, so it barely moves.
CURRENCIES = {
    "DKK": (Decimal("7.4600"), 0.0002),
    "SEK": (Decimal("11.2000"), 0.004),
    "NOK": (Decimal("11.5000"), 0.004),
    "GBP": (Decimal("0.8500"), 0.003),
    "USD": (Decimal("1.0800"), 0.004),
}
# A week before the first day, so the first day has a rate even when it is a
# Saturday or a Sunday.
DAYS_BEFORE_HISTORY = 7
SATURDAY = 5
PLACES = Decimal("0.0001")


def daily_rates(history: History, rng: random.Random) -> Rows:
    """One row per weekday and currency, from a week before the first day to the
    last day, each rate a random walk from the one before."""
    first = history.start - timedelta(days=DAYS_BEFORE_HISTORY)
    days = (history.end - first).days + 1
    weekdays = [
        day
        for day in (first + timedelta(days=n) for n in range(days))
        if day.weekday() < SATURDAY
    ]
    rows: Rows = []
    for currency, (first_rate, daily_move) in CURRENCIES.items():
        rate = first_rate
        for day in weekdays:
            rows.append(
                {
                    "date": day,
                    "base_currency": BASE_CURRENCY,
                    "currency": currency,
                    "rate": rate,
                }
            )
            move = Decimal(str(1 + rng.gauss(0, daily_move)))
            rate = (rate * move).quantize(PLACES)
    return rows
