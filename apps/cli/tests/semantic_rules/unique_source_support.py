"""Datasets where unique() over dates, broken down by channel or fiscal period, can
list the rows of ad spend, orders, targets, order lines or a dimension: the cases of
docs/specs/2026-12-09-unique-over-shared-dimension.md, read by the check without
Docker and compiled by the pinned anfra."""

from typing import NamedTuple

DATES = "dim_ecommerce_high_level__dates"
MONTHS = "dim_ecommerce_high_level__months"
CHANNELS = "dim_ecommerce_high_level__channels"
SPEND = "fct_marketing_base__ad_spend"
ORDERS = "fct_orders_base__orders"
LINES = "fct_orders_base__order_lines"
TARGETS = "fct_planning_base__daily_targets"
FISCAL = "dim_ecommerce_high_level__fiscal_dates"
PERIODS = "dim_ecommerce_high_level__fiscal_periods"

SPEND_CHANNEL = f"{SPEND}.channel > {CHANNELS}.channel"
SPEND_DATE = f"{SPEND}.ad_spend_date > {DATES}.calendar_date"
ORDERS_CHANNEL = f"{ORDERS}.channel > {CHANNELS}.channel"
ORDERS_DATE = f"{ORDERS}.order_created_date > {DATES}.calendar_date"
TARGETS_CHANNEL = f"{TARGETS}.channel > {CHANNELS}.channel"
TARGETS_DATE = f"{TARGETS}.target_date > {DATES}.calendar_date"
TARGETS_DATE_GE = f"{TARGETS}.target_date >= {DATES}.calendar_date"
TARGETS_DATE_LE = f"{TARGETS}.target_date <= {DATES}.calendar_date"
TARGETS_DATE_NE = f"{TARGETS}.target_date != {DATES}.calendar_date"
TARGETS_DATE_ONE = f"{TARGETS}.target_date - {DATES}.calendar_date"
DATES_TARGETS_ONE = f"{DATES}.calendar_date - {TARGETS}.target_date"
FISCAL_DATES_ONE = f"{FISCAL}.calendar_date - {DATES}.calendar_date"
DATES_FISCAL_ONE = f"{DATES}.calendar_date - {FISCAL}.calendar_date"
FISCAL_PERIOD = f"{FISCAL}.period > {PERIODS}.period"
DATES_MONTH = f"{DATES}.month_start > {MONTHS}.month_start"
SPEND_MONTH = f"{SPEND}.ad_spend_date > {MONTHS}.month_start"
LINES_ORDER = f"{LINES}.order_id > {ORDERS}.order_id"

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
# A filter on the other fact's column: does it make anfra list that fact's rows?
FILTERED = (
    f"unique({DATES}.calendar_date) | where({ORDERS}.channel != 'direct') | "
    f"select(x: coalesce(sum({SPEND}.marketing_spend_excl_vat_eur), 0)) | avg(x)"
)
GROUPED = (
    f"{SPEND} | group({DATES}.calendar_date) | select(x: sum("
    f"{SPEND}.marketing_spend_excl_vat_eur)) | avg(x)"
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
    SPEND: (
        ("ad_spend_sk", "text"),
        ("ad_spend_date", "date"),
        ("channel", "text"),
        ("marketing_spend_excl_vat_eur", "number"),
    ),
    ORDERS: (
        ("order_id", "text"),
        ("order_created_date", "date"),
        ("channel", "text"),
    ),
    LINES: (("order_line_id", "text"), ("order_id", "text")),
    TARGETS: (
        ("daily_target_sk", "text"),
        ("target_date", "date"),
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
    # A comparison join: anfra shows >= as one_to_one, so targets reach the dates.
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
    # through the targets in as few joins and list every calendar day.
    "dates_listed_before_targets_one": Case(
        [CHANNELS, DATES, TARGETS, SPEND],
        [join(TARGETS_CHANNEL), *SPEND_JOINS, join(DATES_TARGETS_ONE)],
        DATES,
        {"average_daily_spend": AVERAGE},
    ),
    # Fiscal dates join the dates one_to_one and roll up to fiscal periods. By
    # period the dates list their own rows, whichever side the join is written
    # from, and the fiscal dates do when listed first.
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
}


def files(cases: dict[str, Case] = CASES) -> dict[str, str]:
    """The AML of every case, under the paths a semantic folder holds them."""
    return {
        **{f"models/{name}.model.aml": text for name, text in MODELS.items()},
        **{
            f"datasets/{name}.dataset.aml": dataset(
                name, case.models, case.joins, case.metrics
            )
            for name, case in cases.items()
        },
    }
