"""The calendar every resource shares, and the demand curve orders follow.

Every day is a calendar date. A day's rows come from generators seeded with
the seed, the area and that date, and every pattern sits at a calendar date
counted from ANCHOR, so a day reads the same whatever the run's `end_date`.
The window is the 1,095 days up to `end_date`; state that crosses days, such
as customers coming back and stock, looks back a bounded number of days
before the window and never depends on where the window starts.
"""

import math
import random
from collections.abc import Sequence
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal

# A Monday before any window the sample shows: weeks, cycles and the slow
# patterns count from it.
ANCHOR = date(2023, 1, 2)
HISTORY_DAYS = 1095
# Over 1,095 days on the curve.
ORDERS_AT_SCALE_ONE = 85_300
# An order number is the day and its ordinal, with room for 9,999 orders a day.
# The busiest day holds about 370 orders at scale 1, so 10 keeps well clear.
MAX_SCALE = 10.0
# A customer's last order comes at most this long after their first.
CUSTOMER_LIFETIME_DAYS = 730
# Stock is counted every two years (104 weeks) and a variant's chain starts at
# its count at least two weeks before the window's first Monday, so at most 105
# weeks before the window: its first week's sales are the earliest it reads.
STOCK_LOOKBACK_DAYS = 105 * 7
# Restocks are planned from the sales of the weeks ahead, so orders are made
# for these days after end_date too; none of them is emitted.
LOOKAHEAD_DAYS = 56
# Every later event of an order (shipping, delivery, complaint, return, refund)
# falls within this many days of it.
SETTLE_DAYS = 120

# Structural changes happen once.
PRICE_RISE = date(2025, 3, 1)
TRACKING_CHANGE = date(2025, 11, 1)
TRACKING_CHANGE_RAMP_DAYS = 60
# Seasonal ones repeat every year: (month, day) of their start.
SPEND_SHIFT = (6, 1)
SPEND_RAMP_DAYS = 90
RETURNS_SPIKE = (7, 1)
RETURNS_SPIKE_DAYS = 60
STOCK_OUT = (9, 10)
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


def yearly(day: date, start: tuple[int, int], days: int) -> bool:
    """Whether the day falls in this year's run of a seasonal pattern."""
    first = date(day.year, *start)
    return first <= day < first + timedelta(days=days)


def stock_out(year: int) -> range:
    """The best seller's stock-out of a year, as ordinal days."""
    first = date(year, *STOCK_OUT).toordinal()
    return range(first, first + STOCK_OUT_DAYS)


def _mean(weekday: Sequence[float]) -> float:
    """The curve's average over three fixed years, so a day's level never
    depends on the window around it."""
    days = [ANCHOR + timedelta(days=n) for n in range(HISTORY_DAYS)]
    return sum(season(d) * weekday[d.weekday()] for d in days) / len(days)


ONLINE_MEAN = _mean(ONLINE_WEEKDAY)
STORE_MEAN = _mean(STORE_WEEKDAY)


# Millionths of an average day: the unit of the demand clock.
CLOCK_UNITS = 1_000_000


def clock_weight(day: date) -> int:
    """A day's share of an average day on the demand clock, in CLOCK_UNITS: a
    function of the date alone, whatever the scale or the window."""
    online = (1 - STORE_SHARE) * ONLINE_WEEKDAY[day.weekday()] / ONLINE_MEAN
    store = STORE_SHARE * STORE_WEEKDAY[day.weekday()] / STORE_MEAN
    return round(season(day) * (online + store) * CLOCK_UNITS)


class History:
    """The window and the days around it the generator makes.

    `first` to `last` are the days orders are made for: the stock look-back
    before the window and the look-ahead after it. Customers are planned from
    a lifetime before `first`."""

    def __init__(self, end: date, scale: float) -> None:
        self.end = end
        self.scale = scale
        self.start = end - timedelta(days=HISTORY_DAYS - 1)
        self.end_at = datetime.combine(end, time(23, 59, 59), UTC)
        self.first = self.start - timedelta(days=STOCK_LOOKBACK_DAYS)
        self.last = end + timedelta(days=LOOKAHEAD_DAYS)
        self.planned = self.first - timedelta(days=CUSTOMER_LIFETIME_DAYS)
        self.dates = [self.start + timedelta(days=i) for i in range(HISTORY_DAYS)]
        per_day = ORDERS_AT_SCALE_ONE * scale / HISTORY_DAYS
        self.online_per_day = per_day * (1 - STORE_SHARE) / ONLINE_MEAN
        self.store_per_day = per_day * STORE_SHARE / STORE_MEAN
        # The demand clock: a day's share of an average day in millionths,
        # summed from `planned`. Customers come back a number of average days
        # later. The shares are whole numbers, so the clock between two days
        # is the same whatever `planned` is.
        span = (self.last - self.planned).days + CUSTOMER_LIFETIME_DAYS + 1
        self.clock: list[int] = []
        total = 0
        for n in range(span):
            total += clock_weight(self.planned + timedelta(days=n))
            self.clock.append(total)

    def online_expected(self, day: date) -> float:
        return self.online_per_day * season(day) * ONLINE_WEEKDAY[day.weekday()]

    def store_expected(self, day: date) -> float:
        return self.store_per_day * season(day) * STORE_WEEKDAY[day.weekday()]

    def expected(self, day: date) -> float:
        return self.online_expected(day) + self.store_expected(day)

    def in_window(self, day: date) -> bool:
        return self.start <= day <= self.end

    def in_window_months(self, day: date) -> bool:
        """Whether the day falls in a calendar month the window touches. The
        look-back and the look-ahead hold every order of those months."""
        last = date(self.end.year + self.end.month // 12, self.end.month % 12 + 1, 1)
        return self.start.replace(day=1) <= day < last

    def days(self, first: date, last: date) -> list[date]:
        return [first + timedelta(days=n) for n in range((last - first).days + 1)]


def stream(seed: int, area: str, key: object) -> random.Random:
    """The generator of one area on one day (or one other calendar key): it
    draws nothing for any other day, so no day shifts another."""
    return random.Random(f"{seed}:{area}:{key}")


def stable_hash(text: str) -> int:
    """A hash that is the same in every process, unlike hash()."""
    return int.from_bytes(random.Random(text).randbytes(4), "big")


def at(day: date, seconds: float) -> datetime:
    """Seconds after midnight UTC of a day."""
    return datetime.combine(day, time(), UTC) + timedelta(seconds=round(seconds))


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
