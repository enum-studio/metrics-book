"""Datasets where unique() over dates, broken down by channel or fiscal period, can
list the rows of ad spend, orders, targets, order lines or a dimension: the cases of
docs/specs/2026-12-09-unique-over-shared-dimension.md, read by the check without
Docker and compiled by the pinned anfra."""

import re
from collections.abc import Iterable
from typing import NamedTuple

from metrics_book.semantic_rules.rules import Problem

DATES = "dim_ecommerce_high_level__dates"
MONTHS = "dim_ecommerce_high_level__months"
CHANNELS = "dim_ecommerce_high_level__channels"
SPEND = "fct_marketing_base__ad_spend"
ORDERS = "fct_orders_base__orders"
LINES = "fct_orders_base__order_lines"
TARGETS = "fct_planning_base__daily_targets"
FISCAL = "dim_ecommerce_high_level__fiscal_dates"
PERIODS = "dim_ecommerce_high_level__fiscal_periods"
MARKETS = "dim_ecommerce_high_level__markets"
# A dimension whose rows map many to one onto the dates: each promotion starts on
# one day for one channel.
PROMOTIONS = "dim_ecommerce_high_level__promotions"
# A diamond: orders reach the regions directly by where they are delivered, and
# through their customers, who live in a region and belong to a segment.
X_ORDERS = "fct_x__orders"
CUSTOMERS = "dim_x__customers"
REGIONS = "dim_x__regions"
SEGMENTS = "dim_x__segments"
# Campaign flights are in force from one day to another: they meet the dates
# through a many_to_many, like any period fact with an "in force on" join.
FLIGHTS = "fct_marketing_base__campaign_flights"
# Sponsorships are in force on the dates too, through a block of their own.
SPONSORSHIPS = "fct_marketing_base__sponsorships"
# Returns reach the dates directly and the channels only through their order.
RETURNS = "fct_orders_base__returns"
# One row per channel per day: a dimension a metric may mean to list from.
CHANNEL_DAYS = "dim_ecommerce_high_level__channel_days"

SPEND_CHANNEL = f"{SPEND}.channel > {CHANNELS}.channel"
SPEND_DATE = f"{SPEND}.ad_spend_date > {DATES}.calendar_date"
ORDERS_CHANNEL = f"{ORDERS}.channel > {CHANNELS}.channel"
ORDERS_DATE = f"{ORDERS}.order_created_date > {DATES}.calendar_date"
TARGETS_CHANNEL = f"{TARGETS}.channel > {CHANNELS}.channel"
TARGETS_DATE = f"{TARGETS}.target_date > {DATES}.calendar_date"
TARGETS_DATE_GE = f"{TARGETS}.target_date >= {DATES}.calendar_date"
TARGETS_DATE_LE = f"{TARGETS}.target_date <= {DATES}.calendar_date"
TARGETS_DATE_NE = f"{TARGETS}.target_date != {DATES}.calendar_date"
TARGETS_DATE_LT = f"{TARGETS}.target_date < {DATES}.calendar_date"
TARGETS_DATE_ONE = f"{TARGETS}.target_date - {DATES}.calendar_date"
DATES_TARGETS_ONE = f"{DATES}.calendar_date - {TARGETS}.target_date"
FISCAL_DATES_ONE = f"{FISCAL}.calendar_date - {DATES}.calendar_date"
DATES_FISCAL_ONE = f"{DATES}.calendar_date - {FISCAL}.calendar_date"
FISCAL_PERIOD = f"{FISCAL}.period > {PERIODS}.period"
DATES_MONTH = f"{DATES}.month_start > {MONTHS}.month_start"
SPEND_MONTH = f"{SPEND}.ad_spend_date > {MONTHS}.month_start"
LINES_ORDER = f"{LINES}.order_id > {ORDERS}.order_id"
SPEND_MARKET = f"{SPEND}.market > {MARKETS}.market"
ORDERS_MARKET = f"{ORDERS}.market > {MARKETS}.market"
PROMOTIONS_CHANNEL = f"{PROMOTIONS}.channel > {CHANNELS}.channel"
PROMOTIONS_DATE = f"{PROMOTIONS}.start_date > {DATES}.calendar_date"
PROMOTIONS_DATE_GE = f"{PROMOTIONS}.start_date >= {DATES}.calendar_date"
CUSTOMERS_REGION = f"{CUSTOMERS}.region > {REGIONS}.region"
FLIGHTS_CHANNEL = f"{FLIGHTS}.channel > {CHANNELS}.channel"
FLIGHTS_ORDER = f"{FLIGHTS}.order_id > {ORDERS}.order_id"
FLIGHTS_MARKET = f"{FLIGHTS}.market > {MARKETS}.market"
SPONSORSHIPS_CHANNEL = f"{SPONSORSHIPS}.channel > {CHANNELS}.channel"
RETURNS_DATE = f"{RETURNS}.return_date > {DATES}.calendar_date"
RETURNS_ORDER = f"{RETURNS}.order_id > {ORDERS}.order_id"
CHANNEL_DAYS_CHANNEL = f"{CHANNEL_DAYS}.channel > {CHANNELS}.channel"
CHANNEL_DAYS_DATE = f"{CHANNEL_DAYS}.calendar_date > {DATES}.calendar_date"
# Relationship blocks a dataset lists by name.
IN_FORCE = "flight_in_force_on"
IN_FORCE_MONTH = "flight_in_force_in_month"
SPONSORSHIP_IN_FORCE = "sponsorship_in_force_on"
ORDERS_ON_DATE = "orders_on_date"
# Orders count on every day from the one they are created on.
ORDERS_IN_WINDOW = "orders_in_window"
RELATIONSHIPS = f"""\
Relationship {IN_FORCE} {{
  type: 'many_to_many'
  from: r({FLIGHTS}.campaign_flight_id)
  to: r({DATES}.calendar_date)
  match: @aql
    {FLIGHTS}.valid_from_date <= {DATES}.calendar_date
      and {FLIGHTS}.valid_to_date > {DATES}.calendar_date
  ;;
}}
Relationship {SPONSORSHIP_IN_FORCE} {{
  type: 'many_to_many'
  from: r({SPONSORSHIPS}.sponsorship_id)
  to: r({DATES}.calendar_date)
  match: @aql
    {SPONSORSHIPS}.valid_from_date <= {DATES}.calendar_date
      and {SPONSORSHIPS}.valid_to_date > {DATES}.calendar_date
  ;;
}}
Relationship {IN_FORCE_MONTH} {{
  type: 'many_to_many'
  from: r({FLIGHTS}.campaign_flight_id)
  to: r({MONTHS}.month_start)
  match: @aql
    {FLIGHTS}.valid_from_date <= {MONTHS}.month_start
      and {FLIGHTS}.valid_to_date > {MONTHS}.month_start
  ;;
}}
Relationship {ORDERS_ON_DATE} {{
  type: 'many_to_one'
  from: r({ORDERS}.order_created_date)
  to: r({DATES}.calendar_date)
}}
Relationship {ORDERS_IN_WINDOW} {{
  type: 'many_to_many'
  from: r({ORDERS}.order_id)
  to: r({DATES}.calendar_date)
  match: @aql
    {ORDERS}.order_created_date <= {DATES}.calendar_date
  ;;
}}
"""
DIAMOND = (
    f"{X_ORDERS}.customer_id > {CUSTOMERS}.customer_id",
    CUSTOMERS_REGION,
    f"{CUSTOMERS}.segment > {SEGMENTS}.segment",
    f"{X_ORDERS}.delivery_region > {REGIONS}.region",
)

LISTED = (
    f"unique({DATES}.calendar_date) | select(x: coalesce(sum("
    f"{SPEND}.marketing_spend_excl_vat_eur), 0))"
)
AVERAGE = f"{LISTED} | avg(x)"
# The check's suggested pins: each competing fact loses its join to the dates.
PINNED = f"{AVERAGE} | with_relationships(relationship({ORDERS_DATE}, false))"
PINNED_TWICE = (
    f"{AVERAGE} | with_relationships(relationship({ORDERS_DATE}, false), "
    f"relationship({TARGETS_DATE}, false))"
)
# unique() of the fact's own column: the fact reaches the breakdown itself.
OWN_DAYS = (
    f"unique({SPEND}.ad_spend_date) | select(x: sum("
    f"{SPEND}.marketing_spend_excl_vat_eur)) | avg(x)"
)
# unique() of a date and its month: the facts reach both through dates > months.
CHAIN = (
    f"unique({DATES}.calendar_date, {MONTHS}.month_start) | select(x: "
    f"coalesce(sum({SPEND}.marketing_spend_excl_vat_eur), 0)) | avg(x)"
)
# The flights' budget per day: the flights reach the dates only in force.
FLIGHT_AVERAGE = (
    f"unique({DATES}.calendar_date) | select(x: coalesce(sum("
    f"{FLIGHTS}.budget_eur), 0)) | avg(x)"
)
# The spend average listing every channel's days on purpose: it states the joins
# from one row per channel per day to the channels and the dates.
STATED = (
    f"{AVERAGE} | with_relationships(relationship({CHANNEL_DAYS_CHANNEL}, true), "
    f"relationship({CHANNEL_DAYS_DATE}, true))"
)
# The flights' own group form, which anfra refuses as a fan-out: the flights
# reach the dates only in force.
GROUPED_FLIGHTS = (
    f"{FLIGHTS} | group({DATES}.calendar_date) | select(x: coalesce(sum("
    f"{FLIGHTS}.budget_eur), 0)) | avg(x)"
)
# The same average over months, which a breakdown can list from the dates.
MONTHLY = AVERAGE.replace(f"{DATES}.calendar_date", f"{MONTHS}.month_start")
# A filter on the other fact's column: does it make anfra list that fact's rows?
FILTERED = (
    f"unique({DATES}.calendar_date) | where({ORDERS}.channel != 'direct') | "
    f"select(x: coalesce(sum({SPEND}.marketing_spend_excl_vat_eur), 0)) | avg(x)"
)
# The group form of a warning's suggestion: "Start it with <own> | group(<listed>)".
GROUP_FORM = re.compile(r"Start it with (?P<own>\S+) \| group\((?P<listed>[^)]*)\)")
# Where a listed dimension's stated form starts: ". If listing from <model> is
# intended, state it with | with_relationships(...)".
STATE_FORM = ". If listing from "
# Where no pin fixes it: the suggestion offers nothing to apply.
NO_PIN_FORM = "No single with_relationships pin fixes it: "
GROUPED = (
    f"{SPEND} | group({DATES}.calendar_date) | select(x: sum("
    f"{SPEND}.marketing_spend_excl_vat_eur)) | avg(x)"
)
# Each segment's order amount, averaged over the segments.
BY_SEGMENT = (
    f"unique({SEGMENTS}.segment) | select(x: coalesce(sum({X_ORDERS}.amount), 0)) "
    "| avg(x)"
)


def model(name: str, *columns: tuple[str, str]) -> str:
    """A model on marts.<name>, its first column the primary key."""
    fields = "\n".join(
        f"  dimension {column} {{\n    label: '{column}'\n    type: '{kind}'\n"
        + ("    primary_key: true\n" if index == 0 else "")
        + f"    definition: @sql {{{{ #SOURCE.{column} }}}};;\n  }}"
        for index, (column, kind) in enumerate(columns)
    )
    return (
        f"Model {name} {{\n  type: 'table'\n  label: '{name}'\n"
        f"  data_source_name: 'serve'\n  table_name: '\"marts\".\"{name}\"'\n"
        f"{fields}\n}}\n"
    )


# Each model's columns, its primary key first.
COLUMNS = {
    DATES: (("calendar_date", "date"), ("month_start", "date")),
    MONTHS: (("month_start", "date"),),
    CHANNELS: (("channel", "text"),),
    FISCAL: (("calendar_date", "date"), ("period", "text")),
    PERIODS: (("period", "text"),),
    MARKETS: (("market", "text"),),
    PROMOTIONS: (
        ("promotion_id", "text"),
        ("start_date", "date"),
        ("channel", "text"),
    ),
    SPEND: (
        ("ad_spend_sk", "text"),
        ("ad_spend_date", "date"),
        ("channel", "text"),
        ("marketing_spend_excl_vat_eur", "number"),
        ("market", "text"),
    ),
    ORDERS: (
        ("order_id", "text"),
        ("order_created_date", "date"),
        ("channel", "text"),
        ("market", "text"),
    ),
    LINES: (("order_line_id", "text"), ("order_id", "text")),
    TARGETS: (
        ("daily_target_sk", "text"),
        ("target_date", "date"),
        ("channel", "text"),
    ),
    X_ORDERS: (
        ("order_id", "text"),
        ("customer_id", "text"),
        ("delivery_region", "text"),
        ("amount", "number"),
    ),
    CUSTOMERS: (("customer_id", "text"), ("region", "text"), ("segment", "text")),
    FLIGHTS: (
        ("campaign_flight_id", "text"),
        ("valid_from_date", "date"),
        ("valid_to_date", "date"),
        ("channel", "text"),
        ("market", "text"),
        ("budget_eur", "number"),
        ("order_id", "text"),
    ),
    REGIONS: (("region", "text"),),
    SEGMENTS: (("segment", "text"),),
    SPONSORSHIPS: (
        ("sponsorship_id", "text"),
        ("valid_from_date", "date"),
        ("valid_to_date", "date"),
        ("channel", "text"),
        ("fee_eur", "number"),
    ),
    RETURNS: (("return_id", "text"), ("return_date", "date"), ("order_id", "text")),
    CHANNEL_DAYS: (
        ("channel_day_sk", "text"),
        ("calendar_date", "date"),
        ("channel", "text"),
    ),
}
MODELS = {name: model(name, *columns) for name, columns in COLUMNS.items()}


def join(text: str, *, active: bool = True, one_way: bool = True) -> str:
    direction = ", 'one_way'" if one_way else ""
    return f"relationship({text}, {str(active).lower()}{direction})"


def dataset(
    name: str, models: list[str], joins: list[str], metrics: dict[str, str]
) -> str:
    fields = "".join(
        f"  metric {metric} {{\n    label: '{metric}'\n    type: 'number'\n"
        f"    definition: @aql {definition};;\n  }}\n"
        for metric, definition in metrics.items()
    )
    return (
        f"Dataset {name} {{\n  label: '{name}'\n  data_source_name: 'serve'\n"
        f"  models: [{', '.join(models)}]\n"
        f"  relationships: [\n    {(',' + chr(10) + '    ').join(joins)}\n  ]\n"
        f"{fields}}}\n"
    )


class Case(NamedTuple):
    models: list[str]
    joins: list[str]
    source: str  # the model anfra lists the days of, by the breakdown
    metrics: dict[str, str]
    breakdown: str = CHANNELS


SPEND_JOINS = [join(SPEND_CHANNEL), join(SPEND_DATE)]
ORDER_JOINS = [join(ORDERS_CHANNEL), join(ORDERS_DATE)]
# Every row of the spec's table, and the pin and group fixes on the shape that
# warns. Each dataset holds the metric average_daily_spend.
CASES = {
    "spend_only": Case(
        [CHANNELS, DATES, SPEND], SPEND_JOINS, SPEND, {"average_daily_spend": AVERAGE}
    ),
    "spend_listed_first": Case(
        [CHANNELS, DATES, SPEND, ORDERS],
        [*SPEND_JOINS, *ORDER_JOINS],
        SPEND,
        {"average_daily_spend": AVERAGE, "filtered_daily_spend": FILTERED},
    ),
    "orders_listed_first": Case(
        [CHANNELS, DATES, ORDERS, SPEND],
        [*ORDER_JOINS, *SPEND_JOINS],
        ORDERS,
        {
            "average_daily_spend": AVERAGE,
            "pinned_daily_spend": PINNED,
            "grouped_daily_spend": GROUPED,
            "own_days_spend": OWN_DAYS,
            "filtered_daily_spend": FILTERED,
        },
    ),
    "orders_listed_first_two_way": Case(
        [CHANNELS, DATES, ORDERS, SPEND],
        [
            join(text, one_way=False)
            for text in (ORDERS_CHANNEL, ORDERS_DATE, SPEND_CHANNEL, SPEND_DATE)
        ],
        ORDERS,
        {"average_daily_spend": AVERAGE},
    ),
    "orders_joins_listed_first": Case(
        [CHANNELS, DATES, SPEND, ORDERS],
        [*ORDER_JOINS, *SPEND_JOINS],
        SPEND,
        {"average_daily_spend": AVERAGE},
    ),
    "orders_first_inactive": Case(
        [CHANNELS, DATES, ORDERS, SPEND],
        [
            join(ORDERS_CHANNEL, active=False),
            join(ORDERS_DATE, active=False),
            *SPEND_JOINS,
        ],
        SPEND,
        {"average_daily_spend": AVERAGE},
    ),
    "lines_listed_first": Case(
        [CHANNELS, DATES, LINES, SPEND, ORDERS],
        [join(LINES_ORDER, one_way=False), *ORDER_JOINS, *SPEND_JOINS],
        SPEND,
        {"average_daily_spend": AVERAGE},
    ),
    "targets_without_dates": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS],
        SPEND,
        {"average_daily_spend": AVERAGE},
    ),
    "targets_with_dates": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(TARGETS_DATE)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    # anfra compiles >= as an = join, one_to_one, so targets reach the dates.
    "targets_with_dates_ge": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(TARGETS_DATE_GE)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    "targets_with_dates_le": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(TARGETS_DATE_LE)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    "targets_with_dates_ne": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(TARGETS_DATE_NE)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    # anfra shows < as one_to_one too, as written: not a > read backwards.
    "targets_with_dates_lt": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(TARGETS_DATE_LT)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    "targets_with_dates_one": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(TARGETS_DATE_ONE)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    # A one_to_one joins both ways whichever side is written first: the same
    # join written from the dates still lists the targets.
    "targets_with_dates_one_dates_first": Case(
        [CHANNELS, TARGETS, DATES, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(DATES_TARGETS_ONE)],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    # The dates compete too: listed before the facts, they reach the channels
    # through the targets in as few joins. anfra reads FROM the dates and joins
    # the targets on the way, so each channel's days are the targets' days.
    "dates_listed_before_targets_one": Case(
        [CHANNELS, DATES, TARGETS, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(DATES_TARGETS_ONE)],
        DATES,
        {"average_daily_spend": AVERAGE},
    ),
    # The orders shape with the dates one_to_one with the targets: the dates
    # come first in models: and reach the channels through the targets.
    "orders_listed_first_dates_targets_one": Case(
        [CHANNELS, DATES, ORDERS, TARGETS, SPEND],
        [
            *ORDER_JOINS,
            join(TARGETS_CHANNEL),
            join(DATES_TARGETS_ONE),
            *SPEND_JOINS,
        ],
        DATES,
        {"average_daily_spend": AVERAGE},
    ),
    # A dimension whose rows are not the dates' one to one: each channel's
    # promotion start days.
    "promotions_listed_first": Case(
        [CHANNELS, DATES, PROMOTIONS, SPEND],
        [join(PROMOTIONS_CHANNEL), join(PROMOTIONS_DATE), *SPEND_JOINS],
        PROMOTIONS,
        {"average_daily_spend": AVERAGE},
    ),
    # The dates reach the channels through the promotions by >=, which anfra
    # compiles as an = join, one_to_one: each channel's days are the days its
    # promotions start on, as with -, and the check is silent.
    "dates_through_promotions_ge": Case(
        [CHANNELS, DATES, PROMOTIONS, SPEND],
        [join(PROMOTIONS_CHANNEL), join(PROMOTIONS_DATE_GE), *SPEND_JOINS],
        DATES,
        {"average_daily_spend": AVERAGE},
    ),
    # unique() of months by fiscal period: the dates, many to one onto the
    # months, come first, and ad spend reaches the months only through them.
    "months_by_fiscal_period": Case(
        [DATES, MONTHS, FISCAL, PERIODS, SPEND],
        [
            join(DATES_MONTH),
            join(DATES_FISCAL_ONE),
            join(FISCAL_PERIOD),
            join(SPEND_DATE),
        ],
        DATES,
        {"average_daily_spend": MONTHLY},
        PERIODS,
    ),
    # Two breakdowns the orders list first: one finding names both.
    "by_channel_and_market": Case(
        [CHANNELS, MARKETS, DATES, ORDERS, SPEND],
        [*ORDER_JOINS, join(ORDERS_MARKET), *SPEND_JOINS, join(SPEND_MARKET)],
        ORDERS,
        {"average_daily_spend": AVERAGE},
    ),
    # Fiscal dates join the dates one_to_one and roll up to fiscal periods. By
    # period the dates list their own rows, whichever side the join is written
    # from. Listed first, the fiscal dates do: one to one with the dates, they
    # are the same days.
    "fiscal_dates_one_fiscal_written_first": Case(
        [DATES, FISCAL, PERIODS, SPEND],
        [join(FISCAL_DATES_ONE), join(FISCAL_PERIOD), join(SPEND_DATE)],
        DATES,
        {"average_daily_spend": AVERAGE},
        PERIODS,
    ),
    "fiscal_dates_one_dates_written_first": Case(
        [DATES, FISCAL, PERIODS, SPEND],
        [join(DATES_FISCAL_ONE), join(FISCAL_PERIOD), join(SPEND_DATE)],
        DATES,
        {"average_daily_spend": AVERAGE},
        PERIODS,
    ),
    "fiscal_dates_listed_first": Case(
        [FISCAL, DATES, PERIODS, SPEND],
        [join(DATES_FISCAL_ONE), join(FISCAL_PERIOD), join(SPEND_DATE)],
        FISCAL,
        {"average_daily_spend": AVERAGE},
        PERIODS,
    ),
    # Two facts ranked before ad spend: the pin switches off each one's dates.
    "two_facts_listed_first": Case(
        [CHANNELS, DATES, ORDERS, TARGETS, SPEND],
        [*ORDER_JOINS, join(TARGETS_CHANNEL), join(TARGETS_DATE), *SPEND_JOINS],
        ORDERS,
        {"average_daily_spend": AVERAGE, "pinned_daily_spend": PINNED_TWICE},
    ),
    # Orders reach the dates and the months through the dates: three joins, four
    # counted per path. Ad spend joins both directly: three joins, three per path.
    # Shared joins count once when orders are listed first.
    "chain_union": Case(
        [CHANNELS, DATES, MONTHS, ORDERS, SPEND],
        [
            join(DATES_MONTH),
            *ORDER_JOINS,
            join(SPEND_CHANNEL),
            join(SPEND_DATE),
            join(SPEND_MONTH),
        ],
        ORDERS,
        {"average_daily_spend": CHAIN},
    ),
    # The customers reach the segments and the regions in two joins, so anfra
    # lists their (region, segment) pairs. The orders reach the segments through
    # them but the regions directly, by where they were delivered: the pairs
    # they meet are not the customers'.
    # Flights listed first reach the dates through a many_to_many in as few
    # joins as ad spend's many_to_one. anfra ranks a path through a many_to_many
    # below every other, whatever the models: order, and reads ad spend: silent.
    # The metric switches the orders' dates off, as a project pins its own fact.
    "flights_in_force_listed_first": Case(
        [CHANNELS, MARKETS, DATES, FLIGHTS, ORDERS, SPEND],
        [
            join(IN_FORCE, one_way=False),
            join(FLIGHTS_CHANNEL),
            join(FLIGHTS_MARKET),
            *ORDER_JOINS,
            join(ORDERS_MARKET),
            *SPEND_JOINS,
            join(SPEND_MARKET),
        ],
        SPEND,
        {"average_daily_spend": PINNED},
    ),
    # By month the flights need two joins and ad spend three, through the
    # dates: the many_to_many still ranks below, whatever its length.
    "flights_in_force_by_month": Case(
        [CHANNELS, MONTHS, FLIGHTS, DATES, SPEND],
        [
            join(IN_FORCE_MONTH, one_way=False),
            join(FLIGHTS_CHANNEL),
            join(DATES_MONTH),
            *SPEND_JOINS,
        ],
        SPEND,
        {"average_daily_spend": MONTHLY},
    ),
    # The flights' own budget reaches the dates only in force, so the orders,
    # whose joins are all many_to_one, list the days: it warns. anfra refuses
    # the flights' group form as a fan-out, so it suggests the pin alone, which
    # switches the orders' dates off.
    "flights_own_orders_listed_first": Case(
        [CHANNELS, DATES, ORDERS, FLIGHTS],
        [join(IN_FORCE, one_way=False), join(FLIGHTS_CHANNEL), *ORDER_JOINS],
        ORDERS,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The orders lie on the flights' only way to the channels, so anfra reads
    # FROM the dates through the flights: the metric's own rows. Silent, and
    # there is no join to pin.
    "flights_own_orders_on_the_way": Case(
        [CHANNELS, DATES, ORDERS, FLIGHTS],
        [
            join(IN_FORCE, one_way=False),
            join(FLIGHTS_ORDER),
            join(ORDERS_CHANNEL),
        ],
        DATES,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The orders meet the dates in a window of their own too. anfra walks the
    # fewest joins from the dates, through the orders to the channels and not
    # through the flights, so it lists the orders' days: it warns, though the
    # orders lie on the flights' own walk. The pin switches the orders' window
    # off, and anfra then walks the flights.
    "flights_own_orders_in_window": Case(
        [CHANNELS, DATES, ORDERS, FLIGHTS],
        [
            join(IN_FORCE, one_way=False),
            join(ORDERS_IN_WINDOW, one_way=False),
            join(FLIGHTS_ORDER),
            join(ORDERS_CHANNEL),
        ],
        DATES,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The flights reach the dates only through their orders' window, so anfra
    # lists the orders' days, and no pin leaves the flights a way of their own:
    # it warns and says so.
    "flights_only_through_orders_window": Case(
        [CHANNELS, DATES, ORDERS, FLIGHTS],
        [
            join(ORDERS_IN_WINDOW, one_way=False),
            join(FLIGHTS_ORDER),
            join(ORDERS_CHANNEL),
        ],
        DATES,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The flights are in force on the dates already and meet the channels
    # nowhere: only the orders do, in a window of their own. No pin fixes it,
    # and the way to give the flights rows is a join to the channels.
    "flights_on_the_dates_orders_to_channels": Case(
        [CHANNELS, DATES, ORDERS, FLIGHTS],
        [
            join(IN_FORCE, one_way=False),
            join(ORDERS_IN_WINDOW, one_way=False),
            join(ORDERS_CHANNEL),
        ],
        DATES,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The flights are in force on the dates. The promotions reach the dates and
    # the channels in two joins, so anfra lists their days. With the promotions
    # switched off it lists the orders' days in window, and the orders are the
    # flights' only way to the channels: no pin fixes it, and the missing join
    # is the flights' to the channels, not to the dates.
    "flights_on_the_dates_promotions_and_orders_to_channels": Case(
        [ORDERS, FLIGHTS, CHANNELS, TARGETS, PROMOTIONS, DATES],
        [
            join(TARGETS_DATE_NE),
            join(PROMOTIONS_DATE),
            join(IN_FORCE, one_way=False),
            join(PROMOTIONS_CHANNEL),
            join(ORDERS_CHANNEL, one_way=False),
            join(ORDERS_IN_WINDOW, one_way=False),
        ],
        PROMOTIONS,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The same with ad spend listed first and the daily targets, one to one with
    # the dates, as the flights' only way to the channels.
    "flights_on_the_dates_spend_and_targets_to_channels": Case(
        [SPEND, CHANNELS, FLIGHTS, MONTHS, TARGETS, DATES],
        [
            join(SPEND_CHANNEL),
            join(IN_FORCE_MONTH, one_way=False),
            join(SPEND_DATE, one_way=False),
            join(IN_FORCE, one_way=False),
            join(TARGETS_DATE_GE),
            join(TARGETS_DATE),
            join(TARGETS_CHANNEL),
        ],
        SPEND,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The flights reach the markets and, through their orders, the channels and
    # the dates. anfra lists the orders' days by both breakdowns. Switching the
    # orders' join to the markets off frees the flights by market only: by
    # channel the orders stay their only way, so that pin is offered by market
    # alone.
    "flights_through_orders_by_market_and_channel": Case(
        [MARKETS, PROMOTIONS, ORDERS, CHANNELS, DATES, FLIGHTS],
        [
            join(FLIGHTS_ORDER),
            join(PROMOTIONS_CHANNEL),
            join(ORDERS_MARKET),
            join(FLIGHTS_MARKET),
            join(ORDERS_ON_DATE),
            join(ORDERS_CHANNEL, one_way=False),
            join(IN_FORCE, one_way=False),
        ],
        ORDERS,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The returns reach the dates and, through their orders, the channels. The
    # orders on the way decide the rows but reach no date, so the pin switches
    # off the returns' own joins, and anfra then reads FROM the dates through
    # the flights.
    "flights_own_returns_listed_first": Case(
        [CHANNELS, DATES, RETURNS, ORDERS, FLIGHTS],
        [
            join(IN_FORCE, one_way=False),
            join(FLIGHTS_CHANNEL),
            join(RETURNS_DATE),
            join(RETURNS_ORDER),
            join(ORDERS_CHANNEL),
        ],
        RETURNS,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # Sponsorships and flights both meet the dates only in force. anfra reads
    # FROM the dates and walks the many_to_many listed first in relationships:,
    # here the sponsorships', though the flights come first in models:. So the
    # flights' average lists the sponsorships' days: it warns, and the pin
    # switches the sponsorships' block off.
    "two_in_force_sponsorships_joined_first": Case(
        [CHANNELS, DATES, FLIGHTS, SPONSORSHIPS],
        [
            join(SPONSORSHIP_IN_FORCE, one_way=False),
            join(SPONSORSHIPS_CHANNEL),
            join(IN_FORCE, one_way=False),
            join(FLIGHTS_CHANNEL),
        ],
        DATES,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # The same with the flights' block first, the sponsorships first in models:
    # anfra walks the flights: silent.
    "two_in_force_flights_joined_first": Case(
        [CHANNELS, DATES, SPONSORSHIPS, FLIGHTS],
        [
            join(IN_FORCE, one_way=False),
            join(FLIGHTS_CHANNEL),
            join(SPONSORSHIP_IN_FORCE, one_way=False),
            join(SPONSORSHIPS_CHANNEL),
        ],
        DATES,
        {"average_daily_spend": FLIGHT_AVERAGE},
    ),
    # A many_to_many ranks below a one_to_one too: the flights come first in
    # models: and reach the channels in two joins, as the targets do through
    # their one_to_one to the dates, yet anfra reads the targets.
    "flights_in_force_before_targets_one": Case(
        [CHANNELS, FLIGHTS, TARGETS, DATES, SPEND],
        [
            join(IN_FORCE, one_way=False),
            join(FLIGHTS_CHANNEL),
            join(TARGETS_CHANNEL),
            join(TARGETS_DATE_ONE),
            *SPEND_JOINS,
        ],
        TARGETS,
        {"average_daily_spend": AVERAGE},
    ),
    # One row per channel per day, listed first: anfra lists its rows. The check
    # warns unless the metric states the dimension's joins, as stated_ does.
    "channel_days_listed_first": Case(
        [CHANNELS, DATES, CHANNEL_DAYS, SPEND],
        [join(CHANNEL_DAYS_CHANNEL), join(CHANNEL_DAYS_DATE), *SPEND_JOINS],
        CHANNEL_DAYS,
        {"average_daily_spend": AVERAGE, "stated_daily_spend": STATED},
    ),
    # The orders meet the dates through a Relationship block: the pin names it
    # as a text literal, the only form anfra takes for a name.
    "named_orders_listed_first": Case(
        [CHANNELS, DATES, ORDERS, SPEND],
        [join(ORDERS_ON_DATE), join(ORDERS_CHANNEL), *SPEND_JOINS],
        ORDERS,
        {"average_daily_spend": AVERAGE},
    ),
    "diamond": Case(
        [X_ORDERS, CUSTOMERS, REGIONS, SEGMENTS],
        [join(text) for text in DIAMOND],
        CUSTOMERS,
        {"average_daily_spend": BY_SEGMENT},
        REGIONS,
    ),
}


def applied(cases: dict[str, Case], warnings: Iterable[Problem]) -> dict[str, Case]:
    """Each warned metric with its warning's suggestion applied, every way it
    offers: `pinned_<metric>` adds its with_relationships, `grouped_<metric>`
    starts from the fact it names. A fact reached only through a many_to_many
    gets the pin alone: "Add | with_relationships(...) to list ...". A listed
    dimension adds `stated_<metric>`, which states its joins as intended. A
    warning that says no pin fixes it offers no pin, only a stated form. One case per
    warned dataset with something to apply, holding only these metrics."""
    found: dict[str, dict[str, str]] = {}
    for problem in warnings:
        assert isinstance(problem.value, dict), problem
        suggestion, _, stated = problem.suggestion.partition(STATE_FORM)
        unpinned = suggestion.startswith(NO_PIN_FORM)
        assert not unpinned or "with_relationships(" not in suggestion, problem
        if unpinned and not stated:
            continue
        name = str(problem.value["dataset"])
        metric = str(problem.name).split(".")[-1]
        definition = cases[name].metrics[metric]
        metrics = found.setdefault(name, {})
        if stated:
            state = stated.partition(" is intended, state it with | ")[2]
            assert state.startswith("with_relationships("), problem.suggestion
            metrics[f"stated_{metric}"] = f"{definition} | {state}"
        if unpinned:
            continue
        if suggestion.startswith("Add | "):
            pin = suggestion.removeprefix("Add | ").split(" to list ")[0]
            assert pin.startswith("with_relationships("), problem.suggestion
            metrics[f"pinned_{metric}"] = f"{definition} | {pin}"
            continue
        start, _, pin = suggestion.partition(" or add | ")
        group = GROUP_FORM.search(start)
        assert group is not None, problem.suggestion
        metrics[f"grouped_{metric}"] = definition.replace(
            f"unique({group['listed']})", f"{group['own']} | group({group['listed']})"
        )
        if pin:
            metrics[f"pinned_{metric}"] = f"{definition} | {pin}"
    return {name: cases[name]._replace(metrics=m) for name, m in found.items()}


def offered(warnings: Iterable[Problem]) -> dict[tuple[str, str], set[str]]:
    """The breakdowns under which each (dataset, metric `applied` writes) was
    offered: a warning offers its forms only under the breakdowns it names."""
    found: dict[tuple[str, str], set[str]] = {}
    for problem in warnings:
        assert isinstance(problem.value, dict), problem
        suggestion, _, stated = problem.suggestion.partition(STATE_FORM)
        forms = ["stated"] if stated else []
        if not suggestion.startswith(NO_PIN_FORM):
            if suggestion.startswith("Add | ") or " or add | " in suggestion:
                forms.append("pinned")
            if GROUP_FORM.search(suggestion):
                forms.append("grouped")
        metric = str(problem.name).split(".")[-1]
        for form in forms:
            key = (str(problem.value["dataset"]), f"{form}_{metric}")
            found.setdefault(key, set()).update(problem.value["breakdowns"])
    return found


def still_warned(
    warnings: Iterable[Problem], after: Iterable[Problem]
) -> list[tuple[str, str, str]]:
    """Each (dataset, applied metric, breakdown) still warned after `applied`
    under a breakdown whose warning offered that form. A breakdown whose own
    warning offers no pin may still warn on a metric pinned for another."""
    forms = offered(warnings)
    left = []
    for problem in after:
        assert isinstance(problem.value, dict), problem
        key = (str(problem.value["dataset"]), str(problem.name).split(".")[-1])
        left += [
            (*key, breakdown)
            for breakdown in problem.value["breakdowns"]
            if breakdown in forms.get(key, set())
        ]
    return left


def files(cases: dict[str, Case] = CASES) -> dict[str, str]:
    """The AML of every case, under the paths a semantic folder holds them."""
    return {
        **{f"models/{name}.model.aml": text for name, text in MODELS.items()},
        "datasets/relationships.aml": RELATIONSHIPS,
        **{
            f"datasets/{name}.dataset.aml": dataset(
                name, case.models, case.joins, case.metrics
            )
            for name, case in cases.items()
        },
    }
