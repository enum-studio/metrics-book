"""What the table split proof accepts, set against the pinned anfra on rows.

A table that regroups its rows, or compares two periods, shows each group the
metric's number for that group. The proof in `table_breakdowns` promises that
number is the metric narrowed to the group. Here anfra compiles both queries
for a case dimension, a value under a role join and a calendar balance, DuckDB
runs them on a small shop, and the two agree for every group and both periods.
The nearest shapes the proof refuses are run too, to show what would go wrong.
A balance on a fact's latest date and a daily total are run beside a plain
value of the same fact, grouped by that fact's own field.
"""

from pathlib import Path
from typing import Any

import duckdb
import httpx

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.table_breakdowns import TableBreakdowns

from .semantic_rules_support import (
    DATA_SOURCES,
    anfra_client,
    compiled_sql,
    write_files,
)


def model(name: str, columns: list[tuple[str, str]], extra: str = "") -> str:
    fields = "\n".join(
        f"  dimension {column} {{ label: '{column}' type: '{kind}'"
        + (" primary_key: true" if at == 0 else "")
        + f" definition: @sql {{{{ #SOURCE.{column} }}}};; }}"
        for at, (column, kind) in enumerate(columns)
    )
    return (
        f"Model {name} {{\n  type: 'table'\n  label: '{name}'\n"
        f"  data_source_name: 'serve'\n  table_name: '\"marts\".\"{name}\"'\n"
        f"{fields}\n{extra}\n}}\n"
    )


MODELS = {
    "dates": model(
        "dates", [("calendar_date", "date"), ("is_past", "truefalse"), ("week", "text")]
    ),
    "weeks": model("weeks", [("week", "text"), ("half", "text")]),
    "countries": model("countries", [("country", "text"), ("region", "text")]),
    "stock_days": model(
        "stock_days",
        [
            ("id", "number"),
            ("calendar_date", "date"),
            ("country", "text"),
            ("units", "number"),
        ],
        "  dimension size_band { label: 'Size band' type: 'text' definition: @sql "
        "case when {{ #SOURCE.units }} >= 10 then 'large' else 'small' end;; }\n"
        "  measure units_on_hand { label: 'Units' type: 'number' "
        "definition: @aql sum(stock_days.units) ;; }",
    ),
    "orders": model(
        "orders",
        [
            ("id", "number"),
            ("order_date", "date"),
            ("shipped_date", "date"),
            ("country", "text"),
        ],
        "  dimension progress { label: 'Progress' type: 'text' definition: @sql "
        "case when {{ #SOURCE.shipped_date }} is null then 'open' "
        "when {{ #SOURCE.country }} in ('DK', 'SE') then 'shipped nearby' "
        "else 'shipped' end;; }\n"
        "  measure n { label: 'Orders' type: 'number' "
        "definition: @aql count(orders.id) ;; }",
    ),
}
# Offers open from one day until another: an interval, not a row per day.
MODELS["listings"] = model(
    "listings",
    [
        ("id", "number"),
        ("listed_from", "date"),
        ("listed_until", "date"),
        ("country", "text"),
        ("units", "number"),
    ],
    "  dimension size_band { label: 'Size band' type: 'text' definition: @sql "
    "case when {{ #SOURCE.units }} >= 10 then 'large' else 'small' end;; }\n"
    "  measure listed_units { label: 'Units' type: 'number' "
    "definition: @aql sum(listings.units) ;; }",
)
LAST_PAST_DAY = (
    "(max(dates | filter(dates.is_past == true), dates.calendar_date) "
    "| keep_grains(dates))"
)
ORDERED_OFF = "relationship(orders.order_date > dates.calendar_date, false, 'one_way')"
SHIPPED = "orders.shipped_date > dates.calendar_date"
METRICS = {
    "number_of_orders": "coalesce(orders.n, 0)",
    "number_of_shipped_orders": "coalesce("
    f"orders.n | with_relationships({SHIPPED}), 0)",
    "closing_units": "stock_days.units_on_hand "
    f"| where(dates.calendar_date == {LAST_PAST_DAY}) "
    f"| with_relationships({ORDERED_OFF})",
    "opening_units": "stock_days.units_on_hand | where(dates.calendar_date == "
    + LAST_PAST_DAY.replace("max(", "min(")
    + ")",
    # Two pins in one metric: shipped orders by ship day over orders by order day.
    "shipped_share": "safe_divide(coalesce(orders.n | with_relationships("
    f"relationship({SHIPPED}, true), {ORDERED_OFF}), 0), coalesce(orders.n "
    "| with_relationships(relationship(orders.order_date > dates.calendar_date, "
    "true)), 0))",
    # A pinned value in brackets beside a plain one of another fact.
    "units_and_shipped": "stock_days.units_on_hand + coalesce("
    f"orders.n | with_relationships({SHIPPED}), 0)",
    "orders_and_shipped": f"orders.n + (orders.n | with_relationships({SHIPPED}))",
    # The nearest shapes that stay refused.
    # A pipe applies to the whole sum before it, so this pin cuts the stock
    # from its country although it is written after the orders.
    "units_and_orders": "stock_days.units_on_hand + orders.n | with_relationships("
    "relationship(stock_days.country > countries.country, false))",
    "orders_cut_from_countries": "coalesce(orders.n | with_relationships("
    "relationship(orders.country > countries.country, false)), 0)",
    "units_on_each_groups_last_day": "stock_days.units_on_hand | where("
    "dates.calendar_date == (max(dates | filter(dates.is_past == true), "
    "dates.calendar_date)))",
}
# A balance on the fact's latest date and a daily total over the days it was
# open, each beside a value read on the dataset's own joins.
LISTED = {
    "latest_listed": "listings.listed_units "
    "| where(listings.listed_from == max(listings.listed_from)) "
    f"| with_relationships({ORDERED_OFF}, relationship('open_listing', false), "
    "relationship(listings.listed_from > dates.calendar_date, true, 'one_way'))",
    "unit_days": "unique(dates.calendar_date) | where(dates.is_past) "
    "| select(piece: listings.listed_units | where("
    "coalesce(listings.listed_until, @2099-12-31) > dates.calendar_date)) "
    f"| sum(piece) | with_relationships({ORDERED_OFF})",
    "latest_share": "safe_divide(latest_listed, listings.listed_units)",
    "latest_and_all": "latest_listed + listings.listed_units",
    "days_per_unit": "safe_divide(unit_days, listings.listed_units)",
    "all_and_unit_days": "listings.listed_units + unit_days",
    "latest_and_unit_days": "latest_listed + unit_days",
}
# Not measured, so refused on the fact's own field: the balance beside a value
# under a pin of its own.
LATEST_AND_PINNED = (
    "latest_listed + (listings.listed_units | with_relationships("
    "relationship(orders.order_date > dates.calendar_date, false)))"
)
LISTED_FIELDS = {
    "listings.size_band": ["large", "small"],
    "listings.country": ["DK", "SE", "DE"],
    "countries.country": ["DK", "SE", "DE"],
}
# Accepted: the metric, the field a table groups by, and that field's values.
ACCEPTED = [
    ("number_of_orders", "orders.progress", ["open", "shipped nearby", "shipped"]),
    (
        "number_of_shipped_orders",
        "orders.progress",
        ["open", "shipped nearby", "shipped"],
    ),
    ("number_of_shipped_orders", "countries.country", ["DK", "SE", "DE"]),
    ("number_of_shipped_orders", "countries.region", ["north", "central"]),
    ("number_of_shipped_orders", "dates.week", ["w1", "w2"]),
    ("closing_units", "countries.country", ["DK", "SE", "DE"]),
    ("closing_units", "countries.region", ["north", "central"]),
    ("closing_units", "stock_days.size_band", ["large", "small"]),
    ("closing_units", "weeks.half", ["h1", "h2"]),
    ("opening_units", "countries.country", ["DK", "SE", "DE"]),
    ("opening_units", "stock_days.size_band", ["large", "small"]),
    ("shipped_share", "countries.country", ["DK", "SE", "DE"]),
    ("shipped_share", "dates.week", ["w1", "w2"]),
    ("units_and_shipped", "countries.country", ["DK", "SE", "DE"]),
    ("units_and_shipped", "dates.week", ["w1", "w2"]),
    ("orders_and_shipped", "countries.country", ["DK", "SE", "DE"]),
]
# The page's period and its comparison period, as filters on the calendar.
PERIODS = [("2026-01-01", "2026-01-10"), ("2026-01-01", "2026-01-05")]


def dataset(name: str, stock_direction: str) -> str:
    joins = [
        "relationship(stock_days.calendar_date > dates.calendar_date, true, "
        f"'{stock_direction}')",
        "relationship(stock_days.country > countries.country, true)",
        "relationship(orders.order_date > dates.calendar_date, true, 'one_way')",
        "relationship(orders.shipped_date > dates.calendar_date, false, 'one_way')",
        "relationship(orders.country > countries.country, true)",
        "relationship(dates.week > weeks.week, true)",
    ]
    fields = "\n".join(
        f"  metric {metric} {{ label: '{metric}' type: 'number' "
        f"definition: @aql {definition} ;; }}"
        for metric, definition in METRICS.items()
    )
    return (
        f"Dataset {name} {{\n  label: '{name}'\n  data_source_name: 'serve'\n"
        "  models: [stock_days, orders, dates, weeks, countries]\n"
        "  relationships: [\n    " + ",\n    ".join(joins) + f"\n  ]\n{fields}\n}}\n"
    )


def listed_shop() -> str:
    joins = [
        "relationship(open_listing, true)",
        "relationship(orders.order_date > dates.calendar_date, true, 'one_way')",
        "relationship(listings.listed_from > dates.calendar_date, false, 'one_way')",
        "relationship(listings.country > countries.country, true, 'one_way')",
        "relationship(orders.country > countries.country, true, 'one_way')",
    ]
    fields = "\n".join(
        f"  metric {metric} {{ label: '{metric}' type: 'number' "
        f"definition: @aql {definition} ;; }}"
        for metric, definition in (
            LISTED | {"latest_and_pinned": LATEST_AND_PINNED}
        ).items()
    )
    return (
        "Relationship open_listing { type: 'many_to_many' from: r(listings.id) "
        "to: r(dates.calendar_date)\n  match: @aql listings.listed_from <= "
        "dates.calendar_date and coalesce(listings.listed_until, @2099-12-31) > "
        "dates.calendar_date ;; }\n"
        "Dataset listed_shop {\n  label: 'listed_shop'\n"
        "  data_source_name: 'serve'\n"
        "  models: [listings, orders, dates, countries]\n"
        "  relationships: [\n    " + ",\n    ".join(joins) + f"\n  ]\n{fields}\n}}\n"
    )


def shop() -> duckdb.DuckDBPyConnection:
    """Ten days of which eight are past. SE stops counting stock on day 6."""
    con = duckdb.connect()
    con.execute("create schema marts")
    con.execute(
        "create table marts.dates as select d::date as calendar_date, "
        "d::date <= date '2026-01-08' as is_past, "
        "case when d::date <= date '2026-01-05' then 'w1' else 'w2' end as week "
        "from generate_series(date '2026-01-01', date '2026-01-10', "
        "interval 1 day) t(d)"
    )
    con.execute(
        "create table marts.weeks as select * from "
        "(values ('w1', 'h1'), ('w2', 'h2')) t(week, half)"
    )
    con.execute(
        "create table marts.countries as select * from (values ('DK', 'north'), "
        "('SE', 'north'), ('DE', 'central')) t(country, region)"
    )
    con.execute(
        "create table marts.stock_days as "
        "select row_number() over () as id, calendar_date, country, units from ("
        " select calendar_date, 'DK' as country, day(calendar_date) as units "
        " from marts.dates where is_past"
        " union all select calendar_date, 'SE', 10 + day(calendar_date) "
        " from marts.dates where calendar_date <= date '2026-01-06'"
        " union all select calendar_date, 'DE', 100 from marts.dates where is_past)"
    )
    con.execute(
        "create table marts.orders as select * from (values "
        "(1, date '2026-01-02', date '2026-01-03', 'DK'),"
        "(2, date '2026-01-02', date '2026-01-07', 'DK'),"
        "(3, date '2026-01-04', date '2026-01-07', 'SE'),"
        "(4, date '2026-01-06', null, 'SE'),"
        "(5, date '2026-01-07', date '2026-01-08', 'DE')) "
        "t(id, order_date, shipped_date, country)"
    )
    con.execute(
        "create table marts.listings as select * from (values "
        "(1, date '2026-01-01', date '2026-01-04', 'DK', 5),"
        "(2, date '2026-01-02', null, 'DK', 20),"
        "(3, date '2026-01-03', date '2026-01-09', 'SE', 7),"
        "(4, date '2026-01-06', null, 'SE', 30),"
        "(5, date '2026-01-06', date '2026-01-08', 'DE', 100),"
        "(6, date '2026-01-07', null, 'DE', 3)) "
        "t(id, listed_from, listed_until, country, units)"
    )
    return con


class Shop:
    def __init__(self, client: httpx.Client) -> None:
        self.client = client
        self.rows = shop()

    def grouped(
        self, name: str, metric: str, field: str, period: tuple[str, str]
    ) -> dict[Any, Any]:
        """The table's query: the metric for every value of the field."""
        return dict(
            self.rows.execute(
                compiled_sql(
                    self.client,
                    name,
                    f"explore {{ dimensions {{ d: {field} }} "
                    f"measures {{ v: {metric} }} filters {{ {days(period)} }} }}",
                )
            ).fetchall()
        )

    def narrowed(
        self, name: str, metric: str, field: str, value: str, period: tuple[str, str]
    ) -> Any:
        """The metric with the answer narrowed to one value of the field."""
        rows = self.rows.execute(
            compiled_sql(
                self.client,
                name,
                f"explore {{ measures {{ v: {metric} }} "
                f"filters {{ {days(period)}, {field} == '{value}' }} }}",
            )
        ).fetchall()
        return rows[0][0] if rows else None


def days(period: tuple[str, str]) -> str:
    return f"dates.calendar_date >= @{period[0]}, dates.calendar_date <= @{period[1]}"


def test_each_accepted_shape_gives_every_group_the_metric_narrowed_to_it(
    docker_engine: None, tmp_path: Path
) -> None:
    repo = write_files(
        tmp_path / "repo",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            **{f"models/{name}.model.aml": text for name, text in MODELS.items()},
            "datasets/shop.dataset.aml": dataset("shop", "one_way"),
            "datasets/loose_shop.dataset.aml": dataset("loose_shop", "two_way"),
            "datasets/listed_shop.dataset.aml": listed_shop(),
        },
    )
    proof = TableBreakdowns(read_repo(repo))
    with anfra_client(repo) as client:
        answers = Shop(client)
        for name in ("shop", "loose_shop"):
            for metric, field, values in ACCEPTED:
                assert proof.refusal(name, metric, field) is None, (metric, field)
                for period in PERIODS:
                    grouped = answers.grouped(name, metric, field, period)
                    assert set(grouped) <= set(values), (metric, field, grouped)
                    for value in values:
                        alone = answers.narrowed(name, metric, field, value, period)
                        # A group without rows is missing from the table and
                        # empty or zero when asked for alone.
                        assert (grouped.get(value) or 0) == (alone or 0), (
                            name,
                            metric,
                            field,
                            value,
                            period,
                        )
        # A balance on the latest date and a daily total are each worked out in
        # a query of their own, so beside a value read on the dataset's joins
        # every group still gets its own number, also grouped by the fact's
        # own field.
        for metric in LISTED:
            for field, values in LISTED_FIELDS.items():
                assert proof.refusal("listed_shop", metric, field) is None, (
                    metric,
                    field,
                )
                for period in PERIODS:
                    grouped = answers.grouped("listed_shop", metric, field, period)
                    assert set(grouped) <= set(values), (metric, field, grouped)
                    for value in values:
                        alone = answers.narrowed(
                            "listed_shop", metric, field, value, period
                        )
                        assert (grouped.get(value) or 0) == (alone or 0), (
                            metric,
                            field,
                            value,
                            period,
                        )
        # A role join counts orders on the day they shipped, not were placed.
        this, before = PERIODS
        band = "listings.size_band"
        unmeasured = proof.refusal("listed_shop", "latest_and_pinned", band)
        assert unmeasured is not None and unmeasured.value == "with_relationships"
        assert (
            proof.refusal("listed_shop", "latest_and_pinned", "countries.country")
            is None
        )
        assert answers.grouped("listed_shop", "latest_listed", band, this) == {
            "large": 130,
            "small": 3,
        }
        assert answers.grouped("listed_shop", "latest_and_all", band, this) == {
            "large": 280,
            "small": 18,
        }
        assert answers.grouped("listed_shop", "all_and_unit_days", band, this) == {
            "large": 580,
            "small": 78,
        }
        by_week = answers.grouped(
            "shop", "number_of_shipped_orders", "dates.week", this
        )
        assert by_week == {"w1": 1, "w2": 3}
        assert answers.grouped("shop", "number_of_orders", "dates.week", this) == {
            "w1": 3,
            "w2": 2,
        }
        # The balance is read on the last past day of the period for every
        # group: day 8, when SE holds no count, and day 5 in the comparison
        # period. A change compares those two days.
        closing = ("shop", "closing_units", "countries.country")
        assert answers.grouped(*closing, this) == {"DK": 8, "DE": 100}
        assert answers.grouped(*closing, before) == {"DK": 5, "SE": 15, "DE": 100}

        # The first past day, for every group and in both periods.
        opening = ("shop", "opening_units", "countries.country")
        assert answers.grouped(*opening, this) == {"DK": 1, "SE": 11, "DE": 100}
        assert answers.grouped(*opening, before) == {"DK": 1, "SE": 11, "DE": 100}

        # Near miss: a pin written after a sum. anfra applies it to the whole
        # sum, so the stock loses its way to the country and every row repeats
        # all 917 units beside its own orders.
        summed = proof.refusal("shop", "units_and_orders", "countries.country")
        assert summed is not None and "with_relationships" in summed.value
        assert summed.suggestion.startswith("Put the value and its pipe in brackets")
        assert answers.grouped(
            "shop", "units_and_orders", "countries.country", this
        ) == {"DK": 919, "SE": 919, "DE": 918}
        # Near miss: one fact read on two sets of joins, grouped by its own
        # field. anfra then reads both values in one query on the first pin, so
        # the share of orders shipped reads 1 where a third were shipped.
        own = ("shop", "shipped_share", "orders.progress")
        mixed = proof.refusal(*own)
        assert mixed is not None and mixed.value == "with_relationships"
        assert answers.grouped(*own, before) == {"shipped nearby": 1.0}
        third = answers.narrowed(*own, "shipped nearby", before)
        assert abs(third - 1 / 3) < 1e-9

        # Near miss: a pin that switches off the join to the group. Every row
        # repeats the total, so the table would show 5 orders for each country.
        cut = proof.refusal("shop", "orders_cut_from_countries", "countries.country")
        assert cut is not None and cut.value == "orders to countries"
        assert answers.grouped(
            "shop", "orders_cut_from_countries", "countries.country", this
        ) == {"DK": 5, "SE": 5, "DE": 5}
        # Near miss: a last day without keep_grains. Where a filter on the fact
        # reaches the calendar, each group reads its own last day: SE shows day
        # 6 beside the others' day 8.
        loose = ("loose_shop", "units_on_each_groups_last_day", "countries.country")
        refused = proof.refusal(*loose)
        assert refused is not None and refused.value == "max("
        assert answers.grouped(*loose, this) == {"DK": 8, "SE": 16, "DE": 100}
        # Splitting the balance by the calendar's own field keeps that grain on
        # the day: each week reads its own last day. The proof refuses it.
        by_calendar = proof.refusal("shop", "closing_units", "dates.week")
        assert by_calendar is not None and by_calendar.value == "keep_grains(dates)"
        assert answers.grouped("shop", "closing_units", "dates.week", this) == {
            "w1": 120,
            "w2": 108,
        }
