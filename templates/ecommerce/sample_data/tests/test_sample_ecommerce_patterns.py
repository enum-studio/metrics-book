"""Each pattern in docs/design/sample_data.md, found in the rows at scale 1.

Patterns sit at calendar dates: the structural ones happen once, the seasonal
ones every year. The end date is 24 October 2026.
"""

from collections import Counter, defaultdict
from collections.abc import Callable
from datetime import date, timedelta
from itertools import pairwise
from statistics import median
from typing import Any

import pytest
from sample_data_support import END_DATE

type Rows = dict[str, list[dict[str, Any]]]


def day(offset: int) -> date:
    return END_DATE + timedelta(days=offset)


def orders_per_day(rows: Rows) -> Counter[date]:
    return Counter(o["created_at"].date() for o in rows["orders"] if not o["is_test"])


def mean_per_day(per_day: Counter[date], days: list[date]) -> float:
    return sum(per_day[d] for d in days) / len(days)


def last_two_years() -> list[date]:
    """The 730 days reports read."""
    return [day(-i) for i in range(730)]


def order_dates(rows: Rows) -> dict[str, date]:
    return {o["order_id"]: o["created_at"].date() for o in rows["orders"]}


def test_online_peaks_on_sunday_and_monday_evenings_and_stores_on_saturday(
    rows: Rows,
) -> None:
    online: Counter[int] = Counter()
    evenings: Counter[int] = Counter()
    store: Counter[int] = Counter()
    for order in rows["orders"]:
        weekday = order["created_at"].weekday()
        if order["sales_channel"] == "store":
            store[weekday] += 1
            continue
        online[weekday] += 1
        if weekday in (0, 6):
            evenings[order["created_at"].hour] += 1
    assert {weekday for weekday, _ in online.most_common(2)} == {0, 6}
    assert 18 <= evenings.most_common(1)[0][0] <= 21
    assert store.most_common(1)[0][0] == 5


def test_sunday_and_monday_evenings_are_busier_than_the_evenings_of_other_days(
    rows: Rows,
) -> None:
    online: Counter[int] = Counter()
    evening: Counter[int] = Counter()
    for order in rows["orders"]:
        if order["sales_channel"] != "store":
            weekday = order["created_at"].weekday()
            online[weekday] += 1
            evening[weekday] += 18 <= order["created_at"].hour <= 21
    share = {weekday: evening[weekday] / online[weekday] for weekday in online}
    others = max(share[weekday] for weekday in range(1, 6))
    assert min(share[0], share[6]) >= 1.15 * others


def test_november_and_december_run_well_above_the_year_and_july_dips(
    rows: Rows,
) -> None:
    per_day = orders_per_day(rows)
    days = last_two_years()
    average = mean_per_day(per_day, days)
    peak = mean_per_day(per_day, [d for d in days if d.month in (11, 12)])
    july = mean_per_day(per_day, [d for d in days if d.month == 7])
    assert 1.45 <= peak / average <= 1.75
    assert july / average <= 0.7


def test_the_january_sale_marks_down_far_more_lines(rows: Rows) -> None:
    dates = order_dates(rows)
    lines: Counter[bool] = Counter()
    on_sale: Counter[bool] = Counter()
    for line in rows["order_lines"]:
        if line["is_gift_card"]:
            continue
        ordered = dates[line["order_id"]]
        if ordered.month == 7 or (ordered.month == 12 and ordered.day >= 27):
            continue
        january = ordered.month == 1
        lines[january] += 1
        on_sale[january] += line["unit_price"] < line["original_unit_price"]
    assert on_sale[True] / lines[True] >= 0.35
    assert on_sale[False] / lines[False] <= 0.08


def test_black_friday_weekend_sells_three_and_a_half_normal_days_with_codes(
    rows: Rows,
) -> None:
    window: set[date] = set()
    for year in {d.year for d in last_two_years()}:
        first = date(year, 11, 1)
        thanksgiving = first + timedelta(days=(3 - first.weekday()) % 7 + 21)
        window |= {thanksgiving + timedelta(days=i) for i in range(5)}
    window &= set(last_two_years())
    assert len(window) == 10
    per_day = orders_per_day(rows)
    ratio = mean_per_day(per_day, sorted(window)) / mean_per_day(
        per_day, last_two_years()
    )
    assert 3.0 <= ratio <= 4.0
    coded: Counter[bool] = Counter()
    placed: Counter[bool] = Counter()
    for order in rows["orders"]:
        inside = order["created_at"].date() in window
        placed[inside] += 1
        coded[inside] += any(c["type"] == "percentage" for c in order["discount_codes"])
    assert coded[True] / placed[True] >= 0.6
    assert coded[False] / placed[False] <= 0.2


def test_footwear_list_prices_rise_eight_percent_from_1_march_2025(
    rows: Rows,
) -> None:
    dates = order_dates(rows)
    category = {p["product_id"]: p["category"] for p in rows["products"]}
    prices: dict[tuple[str, bool], set[Any]] = defaultdict(set)
    for line in rows["order_lines"]:
        after = dates[line["order_id"]] >= date(2025, 3, 1)
        prices[line["variant_id"], after].add(line["original_unit_price"])
    product = {v["variant_id"]: v["product_id"] for v in rows["variants"]}
    footwear_compared = 0
    for (variant, after), seen in prices.items():
        if after or (variant, True) not in prices:
            continue
        (before_price,) = seen
        (after_price,) = prices[variant, True]
        if category[product[variant]] == "footwear":
            assert abs(float(after_price / before_price) - 1.08) < 0.001
            footwear_compared += 1
        else:
            assert after_price == before_price
    assert footwear_compared >= 100


def test_paid_social_takes_half_of_paid_spend_from_september_to_december(
    rows: Rows,
) -> None:
    """A quarter until 1 June, climbing to half by the end of August, and back
    to a quarter with January's budget."""
    spend: dict[tuple[bool, str], Any] = defaultdict(int)
    days = set(last_two_years())
    for row in rows["ad_spend"]:
        if row["platform"] not in ("google_ads", "meta_ads", "tiktok_ads"):
            continue
        month = row["date"].month
        if row["date"] in days and (month <= 5 or month >= 9):
            social = row["platform"] != "google_ads"
            spend[month >= 9, "social" if social else "search"] += row["spend"]

    def social_share(late: bool) -> float:
        social, search = spend[late, "social"], spend[late, "search"]
        return float(social / (social + search))

    assert 0.23 <= social_share(False) <= 0.27
    assert 0.47 <= social_share(True) <= 0.53


def test_footwear_returns_for_size_too_small_double_from_1_july(
    rows: Rows,
) -> None:
    dates = order_dates(rows)
    category = {p["product_id"]: p["category"] for p in rows["products"]}
    footwear = {
        line["order_line_id"]
        for line in rows["order_lines"]
        if category[line["product_id"]] == "footwear"
    }
    sold: Counter[str] = Counter()
    for line in rows["order_lines"]:
        if line["order_line_id"] in footwear:
            sold[_period(dates[line["order_id"]])] += 1
    returned: Counter[tuple[str, str]] = Counter()
    for ret in rows["returns"]:
        if ret["order_line_id"] in footwear:
            returned[_period(ret["requested_at"].date()), ret["reason"]] += 1

    def change(reasons: list[str]) -> float:
        def rate(period: str) -> float:
            return sum(returned[period, reason] for reason in reasons) / sold[period]

        return rate("spike") / rate("baseline")

    small = "size_too_small"
    others = sorted({reason for _, reason in returned} - {small})
    assert 1.6 <= change([small]) <= 2.5
    # About 50 size_too_large returns fall in the spike, too few to hold a tight
    # band, so the other reasons are held together: no spike, no doubling of any.
    assert 0.75 <= change(others) <= 1.3
    assert change(["size_too_large"]) <= 1.6


def _period(when: date) -> str:
    """This year's spike, 60 days from 1 July, and the 300 days right before it."""
    spike = date(2026, 7, 1)
    if spike <= when < spike + timedelta(days=60):
        return "spike"
    return "baseline" if spike - timedelta(days=300) <= when < spike else "other"


def test_the_best_seller_is_out_of_stock_for_21_days_from_10_september(
    rows: Rows,
) -> None:
    dates = order_dates(rows)
    units: Counter[str] = Counter()
    for line in rows["order_lines"]:
        units[line["variant_id"]] += line["quantity"]
    best = units.most_common(1)[0][0]
    window = {date(2026, 9, 10) + timedelta(days=i) for i in range(21)}
    sold_in_window = [
        line
        for line in rows["order_lines"]
        if line["variant_id"] == best and dates[line["order_id"]] in window
    ]
    assert sold_in_window == []
    counted = {
        s["snapshot_date"]: s["units_on_hand"]
        for s in rows["inventory_snapshots"]
        if s["variant_id"] == best
    }
    inside = [units for when, units in counted.items() if when in window]
    assert len(inside) == 3
    assert inside == [0, 0, 0]
    assert counted[min(window) - timedelta(days=min(window).weekday() or 7)] > 0
    assert counted[max(d for d in counted if d not in window)] > 0


def test_test_and_cancelled_orders_are_rare_and_cancelled_ones_never_ship(
    rows: Rows,
) -> None:
    orders = rows["orders"]
    tests = [o for o in orders if o["is_test"]]
    cancelled = [o for o in orders if o["cancelled_at"] is not None]
    assert 0.004 <= len(tests) / len(orders) <= 0.006
    assert 0.025 <= len(cancelled) / len(orders) <= 0.035
    shipped = {f["order_id"] for f in rows["fulfillments"]}
    for order in cancelled:
        assert order["cancelled_at"] - order["created_at"] < timedelta(days=1)
        assert order["financial_status"] == "voided"
        assert order["fulfillment_status"] == "unfulfilled"
        assert order["cancel_reason"] is not None
        assert order["order_id"] not in shipped


def test_a_third_of_customers_come_back_20_to_60_days_after_their_last_order(
    rows: Rows,
) -> None:
    placed: dict[str, list[Any]] = defaultdict(list)
    for order in rows["orders"]:
        if not order["is_test"] and order["customer_id"] is not None:
            placed[order["customer_id"]].append(order["created_at"])
    repeat = [times for times in placed.values() if len(times) > 1]
    assert 0.30 <= len(repeat) / len(placed) <= 0.40
    gaps = [
        (later - earlier).days for times in repeat for earlier, later in pairwise(times)
    ]
    assert 20 <= median(gaps) <= 60
    assert sum(20 <= gap <= 60 for gap in gaps) / len(gaps) >= 0.6


def test_meta_claims_more_after_its_tracking_change_on_1_november_2025(
    rows: Rows,
) -> None:
    last_click: Counter[tuple[date, str]] = Counter()
    for order in rows["orders"]:
        campaign = order["landing_utm_campaign"]
        if campaign and not order["is_test"] and order["cancelled_at"] is None:
            last_click[order["created_at"].date(), campaign] += 1
    claimed: Counter[tuple[str, str]] = Counter()
    clicked: Counter[tuple[str, str]] = Counter()
    for row in rows["ad_spend"]:
        when = row["date"]
        change = date(2025, 11, 1)
        ramped = change + timedelta(days=60)
        period = "before" if when < change else "after" if when >= ramped else "ramp"
        claimed[row["platform"], period] += row["platform_conversions"]
        clicked[row["platform"], period] += last_click[row["date"], row["campaign_id"]]

    def factor(platform: str, period: str) -> float:
        return claimed[platform, period] / clicked[platform, period]

    assert 1.40 <= factor("meta_ads", "before") <= 1.50
    assert 1.80 <= factor("meta_ads", "after") <= 1.90
    for period in ("before", "after"):
        assert 1.50 <= factor("tiktok_ads", period) <= 1.80
        assert 1.10 <= factor("google_ads", period) <= 1.30
        assert factor("email", period) == 1.0
        assert 1.00 <= factor("affiliate", period) <= 1.10


def test_exchanges_peak_with_the_footwear_size_returns(rows: Rows) -> None:
    dates = order_dates(rows)
    category = {p["product_id"]: p["category"] for p in rows["products"]}
    footwear = {
        line["order_line_id"]
        for line in rows["order_lines"]
        if category[line["product_id"]] == "footwear"
    }
    sold: Counter[str] = Counter()
    for line in rows["order_lines"]:
        if line["order_line_id"] in footwear:
            sold[_period(dates[line["order_id"]])] += 1
    exchanged: Counter[str | tuple[bool, bool]] = Counter()
    for ret in rows["returns"]:
        exchange = ret["resolution"] == "exchange"
        exchanged[ret["reason"].startswith("size_"), exchange] += 1
        if exchange and ret["order_line_id"] in footwear:
            exchanged[_period(ret["requested_at"].date())] += 1
    size, other = (exchanged[s, True] / exchanged[s, False] for s in (True, False))
    assert size >= 4 * other
    # Size returns rise by half in the spike; about 60 footwear exchanges fall
    # in it, so the band allows for their spread.
    spike, baseline = (exchanged[p] / sold[p] for p in ("spike", "baseline"))
    assert spike >= 1.2 * baseline


def test_every_whole_month_of_a_small_run_splits_its_returns_by_reason(
    generate_rows: Callable[..., Rows],
) -> None:
    """At scale 0.01 the draws leave many months without a size return; the
    kept returns give every whole month of the window an accepted
    size_too_small return and an accepted return for another reason."""
    small = generate_rows(seed=42, scale=0.01, end_date=END_DATE)
    reasons: defaultdict[str, set[str]] = defaultdict(set)
    for ret in small["returns"]:
        if ret["status"] != "rejected":
            reasons[ret["order_id"][4:10]].add(ret["reason"])
    first = END_DATE - timedelta(days=1094)
    month = date(first.year + first.month // 12, first.month % 12 + 1, 1)
    months = []
    while (
        end := date(month.year + month.month // 12, month.month % 12 + 1, 1)
    ) <= END_DATE:
        months.append(month.strftime("%Y%m"))
        month = end
    assert len(months) == 35
    lacking = [
        (m, sorted(reasons[m]))
        for m in months
        if "size_too_small" not in reasons[m] or not reasons[m] - {"size_too_small"}
    ]
    assert lacking == []


def test_stores_convert_about_a_fifth_of_their_visits_and_most_on_saturday(
    rows: Rows,
) -> None:
    sold: Counter[int] = Counter()
    for order in rows["orders"]:
        if order["sales_channel"] == "store" and not order["is_test"]:
            sold[order["created_at"].weekday()] += 1
    visits: Counter[int] = Counter()
    for row in rows["store_visits"]:
        visits[row["date"].weekday()] += row["visits"]
    assert 0.18 <= sum(sold.values()) / sum(visits.values()) <= 0.22
    conversion = {weekday: sold[weekday] / visits[weekday] for weekday in visits}
    assert max(conversion, key=conversion.__getitem__) == 5


def test_parcels_to_the_slow_cities_are_late_about_three_times_as_often(
    rows: Rows,
) -> None:
    from sample_ecommerce.cities import SLOW_CITIES

    city = {o["order_id"]: o["shipping_city"] for o in rows["orders"]}
    arrived: Counter[bool] = Counter()
    late: Counter[bool] = Counter()
    for parcel in rows["fulfillments"]:
        if parcel["status"] != "delivered":
            continue
        slow = city[parcel["order_id"]] in SLOW_CITIES
        arrived[slow] += 1
        late[slow] += parcel["delivered_at"].date() > parcel["promised_delivery_date"]
    shares = {slow: late[slow] / arrived[slow] for slow in arrived}
    assert 2.2 <= shares[True] / shares[False] <= 4.5


def test_a_citys_taste_and_basket_stand_out_in_its_orders(rows: Rows) -> None:
    """Over the year to date, the default period of the page that maps them."""
    from sample_ecommerce.cities import BASKETS, TASTES

    category = {p["product_id"]: p["category"] for p in rows["products"]}
    city = {
        o["order_id"]: o["shipping_city"]
        for o in rows["orders"]
        if not o["is_test"]
        and o["cancelled_at"] is None
        and o["created_at"].date() >= date(END_DATE.year, 1, 1)
    }
    sold: dict[str, Counter[str]] = defaultdict(Counter)
    for line in rows["order_lines"]:
        name = category[line["product_id"]]
        if line["order_id"] in city and name != "gift_card":
            value = line["quantity"] * line["unit_price"] - line["total_discount"]
            sold[city[line["order_id"]]][name] += value
    everywhere = sum(sold.values(), Counter())
    average = {name: everywhere[name] / everywhere.total() for name in everywhere}
    for name, taste in TASTES.items():
        lifts = {
            part: sold[name][part] / sold[name].total() - average[part]
            for part in average
        }
        assert max(lifts, key=lifts.__getitem__) in taste, (name, lifts)
        assert max(lifts.values()) >= 0.05, (name, lifts)
    placed = Counter(city.values())
    basket = {name: float(sold[name].total()) / placed[name] for name in BASKETS}
    big = [basket[name] for name, lean in BASKETS.items() if lean >= 0.5]
    small = [basket[name] for name, lean in BASKETS.items() if lean <= -0.5]
    assert min(big) > 1.1 * max(small), basket


def test_a_citys_taste_moves_no_number_but_the_citys(
    generate_rows: Callable[..., Rows], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every total by month, country, product and customer stays: with and
    without the tastes, every table holds the same rows but for the city."""
    from sample_ecommerce import cities

    tasted = generate_rows(seed=42, scale=0.05)
    monkeypatch.setattr(cities, "TASTES", {})
    monkeypatch.setattr(cities, "BASKETS", {})
    plain = generate_rows(seed=42, scale=0.05)
    of_the_city = {"shipping_city", "shipping_latitude", "shipping_longitude"}
    assert [o["shipping_city"] for o in tasted["orders"]] != [
        o["shipping_city"] for o in plain["orders"]
    ]
    for run in (tasted, plain):
        for order in run["orders"]:
            for column in of_the_city:
                del order[column]
    assert tasted == plain


def first_orders(rows: Rows) -> list[dict[str, Any]]:
    """Each identified customer's first order that went ahead."""
    seen: set[str] = set()
    first = []
    for order in sorted(rows["orders"], key=lambda o: o["created_at"]):
        customer = order["customer_id"]
        if order["is_test"] or order["cancelled_at"] or customer is None:
            continue
        if customer not in seen:
            seen.add(customer)
            first.append(order)
    return first


def test_the_repeat_base_brings_no_flood_of_new_customers_in_q4(
    rows: Rows,
) -> None:
    new = Counter(o["created_at"].date() for o in first_orders(rows))
    second_year = [day(-729 + i) for i in range(365)]
    q4 = mean_per_day(new, [d for d in second_year if d.month >= 10])
    spring = mean_per_day(new, [d for d in second_year if 3 <= d.month <= 5])
    assert q4 <= 2.5 * spring


def order_money(rows: Rows) -> dict[str, tuple[float, float, float, float]]:
    """Per order that went ahead, gift cards left out: net sales excl VAT, its
    refunds, the cost of its units, and the cost of the units sent back."""
    refunded: dict[str, float] = defaultdict(float)
    units_back: Counter[str] = Counter()
    for refund in rows["refunds"]:
        for line in refund["refund_lines"]:
            amount = line["subtotal"] - line["total_tax"]
            refunded[line["order_line_id"]] += float(amount)
            if refund["reason"] != "goodwill":
                units_back[line["order_line_id"]] += line["quantity"]
    cost = {v["variant_id"]: float(v["unit_cost"]) for v in rows["variants"]}
    went_ahead = {
        o["order_id"]
        for o in rows["orders"]
        if not o["is_test"] and not o["cancelled_at"]
    }
    sums: dict[str, tuple[float, float, float, float]] = {}
    for line in rows["order_lines"]:
        order, line_id = line["order_id"], line["order_line_id"]
        if order not in went_ahead or line["is_gift_card"]:
            continue
        paid = line["quantity"] * line["unit_price"] - line["total_discount"]
        unit_cost = cost[line["variant_id"]]
        net, refunds, units, back = sums.get(order, (0.0, 0.0, 0.0, 0.0))
        sums[order] = (
            net + float(paid) / (1 + line["vat_rate"]),
            refunds + refunded[line_id],
            units + line["quantity"] * unit_cost,
            back + units_back[line_id] * unit_cost,
        )
    return sums


def test_marketing_spend_buys_a_customer_for_about_their_first_orders_profit(
    rows: Rows,
) -> None:
    last_year = {day(-i) for i in range(365)}
    spend = sum(
        float(row["spend"]) for row in rows["ad_spend"] if row["date"] in last_year
    )
    money = order_money(rows)
    in_year = [o for o in rows["orders"] if o["created_at"].date() in last_year]
    net_sales = sum(
        money[o["order_id"]][0] - money[o["order_id"]][1]
        for o in in_year
        if o["order_id"] in money
    )
    first = [o for o in first_orders(rows) if o["created_at"].date() in last_year]
    first_profit = sum(
        money[o["order_id"]][0] - money[o["order_id"]][2]
        for o in first
        if o["order_id"] in money
    )
    acquisition_cost, first_order_profit = spend / len(first), first_profit / len(first)
    assert 3.5 <= net_sales / spend <= 5.5
    assert 1.0 <= acquisition_cost / first_order_profit <= 1.6


def assert_cohorts_pay_back_in_month_one_to_four_and_q4_ones_no_sooner(
    rows: Rows,
) -> None:
    """The cohorts of the last 24 months that have 12 finished months: the
    month a cohort's gross profit passes its acquisition month's spend."""

    def month_index(moment: date) -> int:
        return moment.year * 12 + moment.month - 1

    spend: dict[int, float] = defaultdict(float)
    for row in rows["ad_spend"]:
        spend[month_index(row["date"])] += float(row["spend"])
    cohort = {
        o["customer_id"]: month_index(o["created_at"].date())
        for o in first_orders(rows)
    }
    money = order_money(rows)
    profit: dict[tuple[int, int], float] = defaultdict(float)
    for order in rows["orders"]:
        if order["order_id"] in money and order["customer_id"] in cohort:
            net, refunds, units, back = money[order["order_id"]]
            acquired = cohort[order["customer_id"]]
            month = month_index(order["created_at"].date()) - acquired
            profit[acquired, month] += net - refunds - units + back
    last = month_index(END_DATE)
    payback: dict[int, int] = {}
    for acquired in range(last - 23, last - 11):
        earned = [profit[acquired, month] for month in range(12)]
        paid_back = [m for m in range(12) if sum(earned[: m + 1]) >= spend[acquired]]
        payback[acquired] = min(paid_back, default=12)
    assert 1 <= median(payback.values()) <= 4
    q4 = [months for acquired, months in payback.items() if acquired % 12 >= 9]
    spring = [
        months for acquired, months in payback.items() if acquired % 12 in (2, 3, 4)
    ]
    assert sum(q4) / len(q4) >= sum(spring) / len(spring)


def test_cohorts_pay_back_in_month_one_to_four_and_q4_ones_no_sooner(
    rows: Rows,
) -> None:
    assert_cohorts_pay_back_in_month_one_to_four_and_q4_ones_no_sooner(rows)


def test_the_dev_build_cohorts_pay_back_in_the_same_band(
    generate_rows: Callable[..., Rows],
) -> None:
    """The dev build, scale 0.1, is what the template's reports read."""
    assert_cohorts_pay_back_in_month_one_to_four_and_q4_ones_no_sooner(
        generate_rows(seed=42, scale=0.1)
    )
