import hashlib
import json
import re
from collections import Counter
from collections.abc import Callable
from datetime import date
from itertools import pairwise
from statistics import median
from typing import Any

import pytest

type Rows = dict[str, list[dict[str, Any]]]

SIZES_AT_SCALE_ONE = {
    "customers": 27_000,
    "products": 400,
    "variants": 2_400,
    "orders": 85_000,
    "order_lines": 210_000,
    "refunds": 10_700,
    "returns": 17_000,
    "fulfillments": 72_000,
    "ad_spend": 21_900,
    "web_sessions": 23_000,
    "inventory_snapshots": 358_000,
    "stock_receipts": 9_400,
    "complaints": 1_800,
    "store_visits": 3_285,
    "budget": 120,
    "rates": 3_935,
}
# Staging's mapping of an order's landing UTM medium to a session channel.
SESSION_CHANNEL = {
    "organic": "organic_search",
    "cpc": "paid_search",
    "paid_social": "paid_social",
    "email": "email",
    "affiliate": "affiliate",
    "referral": "referral",
    None: "direct",
}
PERSONAL = re.compile(r"(^|_)(name|email|phone|address)(_|$)")
NOT_A_PERSON = {"campaign_name"}


def digests(rows: Rows) -> dict[str, str]:
    result = {}
    for name, resource_rows in rows.items():
        digest = hashlib.sha256()
        for row in resource_rows:
            digest.update(json.dumps(row, default=str).encode())
            digest.update(b"\n")
        result[name] = digest.hexdigest()
    return result


def test_same_arguments_give_the_same_rows(generate_rows: Callable[..., Rows]) -> None:
    first = digests(generate_rows(seed=42, scale=0.05))
    second = digests(generate_rows(seed=42, scale=0.05))
    assert sorted(first) == sorted(SIZES_AT_SCALE_ONE)
    assert first == second


def test_a_different_seed_gives_different_rows(
    generate_rows: Callable[..., Rows],
) -> None:
    first = digests(generate_rows(seed=42, scale=0.05))
    other = digests(generate_rows(seed=7, scale=0.05))
    for name in ("customers", "orders", "order_lines", "returns", "ad_spend"):
        assert first[name] != other[name], name


def test_sizes_at_scale_one_are_within_ten_percent(rows: Rows) -> None:
    for name, expected in SIZES_AT_SCALE_ONE.items():
        assert 0.9 * expected <= len(rows[name]) <= 1.1 * expected, name


def test_a_scale_whose_busiest_day_overflows_the_order_number_is_refused(
    rows: Rows,
) -> None:
    from sample_ecommerce import source
    from sample_ecommerce.history import MAX_SCALE

    # An order number is the day and a four-digit ordinal; customer ids too.
    busiest = max(Counter(row["created_at"].date() for row in rows["orders"]).values())
    assert busiest * MAX_SCALE * 1.5 < 10_000, busiest
    for scale in (0, -1, MAX_SCALE + 0.1, 26):
        with pytest.raises(ValueError, match="scale must be above 0 and at most"):
            source(seed=42, scale=scale)


def test_scale_multiplies_orders_and_customers_only(
    rows: Rows, generate_rows: Callable[..., Rows]
) -> None:
    small = generate_rows(seed=42, scale=0.1)
    for name in ("orders", "customers", "order_lines"):
        assert 0.09 <= len(small[name]) / len(rows[name]) <= 0.11, name
    for name in (
        "products",
        "variants",
        "web_sessions",
        "store_visits",
        "budget",
        "rates",
    ):
        assert len(small[name]) == len(rows[name]), name

    def campaigns(r: Rows) -> set[str]:
        return {row["campaign_id"] for row in r["ad_spend"]}

    assert campaigns(small) == campaigns(rows)


def test_every_foreign_id_has_its_parent(rows: Rows) -> None:
    ids = {
        name: {row[f"{name.removesuffix('s')}_id"] for row in rows[name]}
        for name in ("customers", "products", "variants", "orders")
    }
    lines = {row["order_line_id"]: row for row in rows["order_lines"]}
    product_of = {row["variant_id"]: row["product_id"] for row in rows["variants"]}
    assert set(product_of.values()) <= ids["products"]
    customer_ids = {row["customer_id"] for row in rows["orders"]} - {None}
    assert customer_ids <= ids["customers"]
    locations = {row["location_id"] for row in rows["store_visits"]}
    assert {row["location_id"] for row in rows["orders"]} - {None} == locations
    for line in lines.values():
        assert line["order_id"] in ids["orders"]
        assert product_of[line["variant_id"]] == line["product_id"]
    for name in ("refunds", "returns", "fulfillments", "complaints"):
        assert {row["order_id"] for row in rows[name]} <= ids["orders"], name
    for name in ("inventory_snapshots", "stock_receipts"):
        assert {row["variant_id"] for row in rows[name]} <= ids["variants"], name
    campaigns = {
        row["campaign_id"]: (row["utm_source"], row["utm_medium"])
        for row in rows["ad_spend"]
    }
    for order in rows["orders"]:
        if order["landing_utm_campaign"] is not None:
            utm = (order["landing_utm_source"], order["landing_utm_medium"])
            assert campaigns[order["landing_utm_campaign"]] == utm
    for ret in rows["returns"]:
        assert lines[ret["order_line_id"]]["order_id"] == ret["order_id"]
    for refund in rows["refunds"]:
        for refund_line in refund["refund_lines"]:
            assert lines[refund_line["order_line_id"]]["order_id"] == refund["order_id"]


def test_quantities_returned_or_refunded_never_exceed_quantities_sold(
    rows: Rows,
) -> None:
    sold = {row["order_line_id"]: row["quantity"] for row in rows["order_lines"]}
    returned: Counter[str] = Counter()
    refunded: Counter[str] = Counter()
    for ret in rows["returns"]:
        returned[ret["order_line_id"]] += ret["quantity"]
    for refund in rows["refunds"]:
        for line in refund["refund_lines"]:
            refunded[line["order_line_id"]] += line["quantity"]
    assert all(returned[line] <= sold[line] for line in returned)
    assert all(refunded[line] <= sold[line] for line in refunded)


def test_order_totals_add_up_from_their_lines(rows: Rows) -> None:
    lines_of: dict[str, list[dict[str, Any]]] = {}
    for line in rows["order_lines"]:
        lines_of.setdefault(line["order_id"], []).append(line)
    for order in rows["orders"]:
        lines = lines_of[order["order_id"]]
        gross = sum(li["unit_price"] * li["quantity"] for li in lines)
        discounts = sum(li["total_discount"] for li in lines)
        assert order["total_discounts"] == discounts
        assert order["subtotal_price"] == gross - discounts
        assert order["total_price"] == (
            order["subtotal_price"] + order["total_shipping_price"]
        )


def test_the_only_personal_column_is_the_invented_customer_email(rows: Rows) -> None:
    for name, table in rows.items():
        columns = set(table[0])
        for row in table[:2000]:
            for column, value in row.items():
                if isinstance(value, list) and value:
                    columns |= set(value[0])
                if (name, column) != ("customers", "email"):
                    assert not (isinstance(value, str) and "@" in value), (name, value)
        personal = {c for c in columns if PERSONAL.search(c)} - NOT_A_PERSON
        assert personal == ({"email"} if name == "customers" else set()), name


def test_a_customer_email_is_customer_number_at_example_com(rows: Rows) -> None:
    for customer in rows["customers"]:
        number = int(customer["customer_id"].removeprefix("cus_"))
        assert customer["email"] == f"customer_{number}@example.com"


def test_marketplace_orders_have_no_customer_and_most_store_orders_one(
    rows: Rows,
) -> None:
    anonymous: Counter[str] = Counter()
    placed: Counter[str] = Counter()
    for order in rows["orders"]:
        channel = order["sales_channel"]
        placed[channel] += 1
        anonymous[channel] += order["customer_id"] is None
        assert (order["location_id"] is not None) == (channel == "store")
    assert anonymous["marketplace"] == placed["marketplace"]
    assert 0.37 <= anonymous["store"] / placed["store"] <= 0.43
    assert anonymous["web"] == anonymous["app"] == 0
    stores = Counter(o["location_id"] for o in rows["orders"] if o["location_id"])
    assert set(stores) == {"loc_cph", "loc_aar", "loc_sto"}


def test_a_store_order_carries_the_country_of_its_store(rows: Rows) -> None:
    countries = {
        (o["location_id"], o["shipping_country_code"])
        for o in rows["orders"]
        if o["location_id"]
    }
    assert countries == {("loc_cph", "DK"), ("loc_aar", "DK"), ("loc_sto", "SE")}


def test_every_order_has_a_city_of_its_country_and_a_store_order_its_stores(
    rows: Rows,
) -> None:
    from sample_ecommerce.cities import CITIES, STORE_CITIES

    for order in rows["orders"]:
        latitude, longitude, _ = CITIES[order["shipping_country_code"]][
            order["shipping_city"]
        ]
        assert order["shipping_latitude"] == latitude
        assert order["shipping_longitude"] == longitude
        if order["location_id"]:
            assert order["shipping_city"] == STORE_CITIES[order["location_id"]]


def test_sessions_with_purchase_are_the_web_and_app_orders_of_the_channel(
    rows: Rows,
) -> None:
    placed: Counter[tuple[Any, str]] = Counter()
    for order in rows["orders"]:
        if order["sales_channel"] in ("web", "app"):
            channel = SESSION_CHANNEL[order["landing_utm_medium"]]
            placed[order["created_at"].date(), channel] += 1
    devices: dict[tuple[Any, str], list[dict[str, Any]]] = {}
    for row in rows["web_sessions"]:
        devices.setdefault((row["date"], row["channel"]), []).append(row)
        assert row["sessions_with_purchase"] <= row["sessions_with_checkout_started"]
        assert row["sessions_with_add_to_cart"] <= row["engaged_sessions"]
        assert row["engaged_sessions"] <= row["sessions"]
    for key, day_rows in devices.items():
        purchases = sum(row["sessions_with_purchase"] for row in day_rows)
        assert purchases == placed[key], key
        sessions = sum(row["sessions"] for row in day_rows)
        if any(
            row["sessions_with_purchase"] == row["sessions_with_checkout_started"]
            for row in day_rows
        ):
            continue
        for row in day_rows:
            share = purchases * row["sessions"] / sessions
            assert abs(row["sessions_with_purchase"] - share) < 1, key
    engaged = sum(row["engaged_sessions"] for row in rows["web_sessions"])
    assert 0.5 <= engaged / sum(row["sessions"] for row in rows["web_sessions"]) <= 0.7


def test_devices_keep_their_share_of_sessions_and_checkouts_at_small_scale(
    generate_rows: Callable[..., Rows],
) -> None:
    # A day and channel at scale 0.1 holds a few checkouts, so a split that rounds
    # down and hands the rest to mobile leaves tablet with none and desktop with a
    # third of its share.
    sessions = generate_rows(seed=42, scale=0.1)["web_sessions"]
    for column, expected in (
        ("sessions", {"desktop": 0.30, "mobile": 0.62, "tablet": 0.08}),
        (
            "sessions_with_checkout_started",
            {"desktop": 0.42, "mobile": 0.50, "tablet": 0.08},
        ),
    ):
        total = sum(row[column] for row in sessions)
        for device, share in expected.items():
            device_total = sum(
                row[column] for row in sessions if row["device"] == device
            )
            assert abs(device_total / total - share) < 0.03, (column, device)


def test_only_a_received_return_resolved_as_refund_is_refunded(rows: Rows) -> None:
    resolutions = Counter(ret["resolution"] for ret in rows["returns"])
    total = sum(resolutions.values())
    assert 0.77 <= resolutions["refund"] / total <= 0.83
    assert 0.10 <= resolutions["exchange"] / total <= 0.14
    assert 0.06 <= resolutions["store_credit"] / total <= 0.10
    refunded = {
        line["order_line_id"]
        for refund in rows["refunds"]
        if refund["reason"] == "return"
        for line in refund["refund_lines"]
    }
    paid: Counter[bool] = Counter()
    for ret in rows["returns"]:
        if ret["resolution"] == "refund" and ret["status"] == "received":
            paid[ret["order_line_id"] in refunded] += 1
        else:
            assert ret["order_line_id"] not in refunded, ret["return_id"]
    assert paid[True] / paid.total() >= 0.99


def test_return_costs_follow_the_parcel(rows: Rows) -> None:
    channel = {o["order_id"]: o["sales_channel"] for o in rows["orders"]}
    for ret in rows["returns"]:
        label, handling = ret["return_shipping_cost"], ret["handling_cost"]
        if ret["status"] == "rejected":
            assert label == handling == 0
            continue
        assert (label == 0) == (channel[ret["order_id"]] == "store")
        assert (handling > 0) == (ret["status"] == "received")


def test_the_first_response_comes_between_the_complaint_and_its_resolution(
    rows: Rows,
) -> None:
    hours: dict[str, list[float]] = {}
    for complaint in rows["complaints"]:
        first = complaint["first_response_at"]
        if complaint["resolved_at"] is not None:
            assert first is not None
            assert complaint["created_at"] <= first <= complaint["resolved_at"]
        if first is not None:
            waited = (first - complaint["created_at"]).total_seconds() / 3600
            hours.setdefault(complaint["contact_channel"], []).append(waited)
    assert median(hours["phone"]) < median(hours["chat"]) < median(hours["email"])
    assert 1 <= median(hours["email"]) <= 12


def test_the_budget_plans_last_years_month_plus_twelve_percent(rows: Rows) -> None:
    plan = {(b["month_start_date"], b["metric"]): b["value"] for b in rows["budget"]}
    months = sorted({month for month, _ in plan})
    assert (months[0], months[-1], len(months)) == (
        date(2025, 1, 1),
        date(2026, 12, 1),
        24,
    )
    orders = Counter(
        o["created_at"].date().replace(day=1)
        for o in rows["orders"]
        if not o["is_test"] and o["cancelled_at"] is None
    )
    for month in months:
        planned = float(plan[month, "number_of_orders"])
        assert 1.08 <= planned / orders[month.replace(year=month.year - 1)] <= 1.16
        if month < date(2026, 10, 1):
            assert 0.8 <= orders[month] / planned <= 1.1


def test_the_budget_plans_last_years_new_customers_plus_twelve_percent(
    rows: Rows,
) -> None:
    plan = {(b["month_start_date"], b["metric"]): b["value"] for b in rows["budget"]}
    first: Counter[date] = Counter()
    seen = set()
    for order in sorted(rows["orders"], key=lambda o: o["created_at"]):
        customer = order["customer_id"]
        if order["is_test"] or order["cancelled_at"] or customer in seen:
            continue
        if customer is not None:
            seen.add(customer)
            first[order["created_at"].date().replace(day=1)] += 1
    for month in sorted({month for month, _ in plan}):
        planned = float(plan[month, "number_of_new_customers"])
        last_year = first[month.replace(year=month.year - 1)]
        assert 1.08 <= planned / last_year <= 1.16, month
        # The plan of 2025 stands on the launch year, when every customer was new.
        if date(2025, 11, 1) <= month < date(2026, 10, 1):
            assert 0.65 <= first[month] / planned <= 1.15, month


def test_exchange_rates_cover_every_weekday_against_the_euro(rows: Rows) -> None:
    rates = rows["rates"]
    first_day = min(o["created_at"].date() for o in rows["orders"])
    currencies = {rate["currency"] for rate in rates}
    assert currencies == {"DKK", "SEK", "NOK", "GBP", "USD"}
    assert {rate["base_currency"] for rate in rates} == {"EUR"}
    assert all(rate["date"].weekday() < 5 for rate in rates)
    assert all(rate["rate"] > 0 for rate in rates)
    for currency in currencies:
        days = sorted(r["date"] for r in rates if r["currency"] == currency)
        assert days[0] <= first_day, currency
        assert all((later - earlier).days <= 3 for earlier, later in pairwise(days))
    krone = [r["rate"] for r in rates if r["currency"] == "DKK"]
    assert min(krone) >= 7.3 and max(krone) <= 7.6
