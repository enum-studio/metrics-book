"""Datasets where unique() over dates, broken down by channel, can list the rows of
ad spend, orders, targets or order lines: the cases of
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
DATES_MONTH = f"{DATES}.month_start > {MONTHS}.month_start"
SPEND_MONTH = f"{SPEND}.ad_spend_date > {MONTHS}.month_start"
LINES_ORDER = f"{LINES}.order_id > {ORDERS}.order_id"

LISTED = (
    f"unique({DATES}.calendar_date) | select(x: coalesce(sum("
    f"{SPEND}.marketing_spend_excl_vat_eur), 0))"
)
AVERAGE = f"{LISTED} | avg(x)"
PIN = (
    f"with_relationships(relationship({ORDERS_CHANNEL}, false), "
    f"relationship({ORDERS_DATE}, false))"
)
PINNED = f"{AVERAGE} | {PIN}"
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


MODELS = {
    DATES: model(DATES, ("calendar_date", "date"), ("month_start", "date")),
    MONTHS: model(MONTHS, ("month_start", "date")),
    CHANNELS: model(CHANNELS, ("channel", "text")),
    SPEND: model(
        SPEND,
        ("ad_spend_sk", "text"),
        ("ad_spend_date", "date"),
        ("channel", "text"),
        ("marketing_spend_excl_vat_eur", "number"),
    ),
    ORDERS: model(
        ORDERS,
        ("order_id", "text"),
        ("order_created_date", "date"),
        ("channel", "text"),
    ),
    LINES: model(LINES, ("order_line_id", "text"), ("order_id", "text")),
    TARGETS: model(
        TARGETS,
        ("daily_target_sk", "text"),
        ("target_date", "date"),
        ("channel", "text"),
    ),
}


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
    source: str  # the fact anfra lists the days of, by channel
    metrics: dict[str, str]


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
