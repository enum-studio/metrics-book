"""The calendar every resource shares, and the demand curve orders follow.

Days are indexed 0 to 1094: the store opened on day 0, and day 1094 is
`end_date`. Patterns are placed by their offset from `end_date` (day 0 in
docs/design/sample_data.md), so they stay in the history whatever the run date.
"""

import math
import random
from collections.abc import Sequence
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal

HISTORY_DAYS = 1095
# Over the history on the full curve; the launch ramp takes about 3,200 off.
ORDERS_AT_SCALE_ONE = 90_000
# The store opened on day 0: its demand climbs from 35% of the curve to all of it.
LAUNCH_LEVEL = 0.35
LAUNCH_DAYS = 120

PRICE_RISE_OFFSET = -425
SPEND_OFFSET = -180
SPEND_RAMP_DAYS = 90
RETURNS_SPIKE_OFFSET = -120
RETURNS_SPIKE_DAYS = 60
STOCK_OUT_OFFSET = -75
STOCK_OUT_DAYS = 21

COUNTRIES = ("DK", "SE", "DE", "NL")
COUNTRY_WEIGHTS = (0.35, 0.25, 0.25, 0.15)
VAT_RATES = {"DK": 0.25, "SE": 0.25, "DE": 0.19, "NL": 0.21}

ONLINE_CHANNELS = ("web", "app", "marketplace")
ONLINE_CHANNEL_WEIGHTS = (0.55, 0.20, 0.10)
STORE_SHARE = 0.15

# Monday first. Online peaks on Sunday and Monday, stores on Saturday.
ONLINE_WEEKDAY = (1.18, 0.95, 0.90, 0.88, 0.82, 0.90, 1.37)
STORE_WEEKDAY = (0.70, 0.75, 0.80, 0.95, 1.15, 1.85, 0.80)
# UTC hours 0 to 11, then 12 to 23; Danish evenings are 18 to 21 UTC.
ONLINE_HOURS = (
    *(0.40, 0.25, 0.15, 0.10, 0.10, 0.20, 0.50, 0.90, 1.10, 1.20, 1.30, 1.40),
    *(1.50, 1.40, 1.30, 1.30, 1.40, 1.60, 2.00, 2.40, 2.50, 2.10, 1.50, 0.80),
)
SUNDAY_MONDAY_EVENING_BOOST = 1.6
STORE_HOURS = (0,) * 9 + (0.6, 1.0, 1.3, 1.5, 1.5, 1.4, 1.4, 1.2, 0.8) + (0,) * 6

# January to October; November and December follow Black Friday.
MONTH_LEVEL = (1.05, 0.80, 0.85, 0.85, 0.90, 0.85, 0.60, 0.80, 0.85, 0.90)
BLACK_FRIDAY_LEVEL = 3.36


def black_friday_window(year: int) -> tuple[date, date]:
    """Thanksgiving, the fourth Thursday of November, to Cyber Monday."""
    first = date(year, 11, 1)
    thanksgiving = first + timedelta(days=(3 - first.weekday()) % 7 + 21)
    return thanksgiving, thanksgiving + timedelta(days=4)


def is_black_friday(day: date) -> bool:
    start, end = black_friday_window(day.year)
    return start <= day <= end


def season(day: date) -> float:
    """Order level of a day against a yearly average near 0.96."""
    if is_black_friday(day):
        return BLACK_FRIDAY_LEVEL
    if day.month == 11:
        return 1.13 if day < black_friday_window(day.year)[0] else 1.50
    if day.month == 12:
        if day.day <= 23:
            return 1.71
        return 0.80 if day.day <= 26 else 1.20
    return MONTH_LEVEL[day.month - 1]


class History:
    def __init__(self, end: date, scale: float) -> None:
        self.end = end
        self.scale = scale
        self.start = end - timedelta(days=HISTORY_DAYS - 1)
        self.midnight = datetime.combine(self.start, time(), UTC)
        self.end_at = datetime.combine(end, time(23, 59, 59), UTC)
        self.dates = [self.start + timedelta(days=i) for i in range(HISTORY_DAYS)]
        self.season = [season(d) for d in self.dates]
        self.black_friday = [is_black_friday(d) for d in self.dates]
        levels = list(zip(self.season, self.dates, strict=True))
        online = [s * ONLINE_WEEKDAY[d.weekday()] for s, d in levels]
        store = [s * STORE_WEEKDAY[d.weekday()] for s, d in levels]
        orders = ORDERS_AT_SCALE_ONE * scale
        self.launch = [
            min(1.0, LAUNCH_LEVEL + (1 - LAUNCH_LEVEL) * day / LAUNCH_DAYS)
            for day in range(HISTORY_DAYS)
        ]
        self.online_expected = launched(
            scaled(online, orders * (1 - STORE_SHARE)), self.launch
        )
        self.store_expected = launched(scaled(store, orders * STORE_SHARE), self.launch)

    def day_of_offset(self, offset: int) -> int:
        return offset + HISTORY_DAYS - 1

    def offset(self, day: int) -> int:
        return day - (HISTORY_DAYS - 1)

    def at(self, day: int, seconds: float) -> datetime:
        """Day index (negative before the history) plus seconds after midnight UTC."""
        return self.midnight + timedelta(days=day, seconds=round(seconds))

    def day_index(self, moment: datetime) -> int:
        return (moment.date() - self.start).days


def scaled(values: Sequence[float], total: float) -> list[float]:
    factor = total / sum(values)
    return [v * factor for v in values]


def launched(values: Sequence[float], launch: Sequence[float]) -> list[float]:
    return [v * share for v, share in zip(values, launch, strict=True)]


def poisson(rng: random.Random, mean: float) -> int:
    if mean >= 30:
        return max(0, round(rng.gauss(mean, math.sqrt(mean))))
    limit, count, product = math.exp(-mean), 0, rng.random()
    while product > limit:
        count += 1
        product *= rng.random()
    return count


def hour_seconds(rng: random.Random, weights: Sequence[float]) -> int:
    hour = rng.choices(range(24), weights)[0]
    return hour * 3600 + rng.randrange(3600)


def money(cents: int) -> Decimal:
    return Decimal(cents).scaleb(-2)


def excl_vat(cents: int, vat_rate: float) -> int:
    return round(cents / (1 + vat_rate))
