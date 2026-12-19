"""The way the pinned anfra takes from a row to a column of another model, where
an interval join (a many_to_many Relationship) leads there too.

It ranks a way through an interval join below every way without one, however
short and wherever it is written. The one exception is an interval join between
the two models of a plain join on the way: there the one written first is taken.
Needs docker and the pinned image; the test fails, never skips, without them.
"""

import re
from pathlib import Path

import httpx

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS

from .semantic_rules_support import (
    DATA_SOURCES,
    anfra_answer,
    anfra_client,
    compile_answer,
    compiled_sql,
    write_files,
)
from .unique_source_support import dataset, join, model

ORDERS = "fct_x__orders"
CUSTOMERS = "dim_x__customers"
REGIONS = "dim_x__regions"
DATES = "dim_x__dates"
MEMBERSHIPS = "fct_x__memberships"
COLUMNS = {
    ORDERS: (
        ("order_id", "text"),
        ("customer_id", "text"),
        ("order_date", "date"),
        ("amount", "number"),
    ),
    CUSTOMERS: (("customer_id", "text"), ("name", "text"), ("region_id", "text")),
    REGIONS: (("region_id", "text"), ("region", "text"), ("opened_on", "date")),
    DATES: (("day", "date"), ("month", "date")),
    MEMBERSHIPS: (
        ("membership_id", "text"),
        ("customer_id", "text"),
        ("in_force_from", "date"),
    ),
}


def interval(name: str, source: str, target: str, match: str) -> str:
    return (
        f"Relationship {name} {{\n  type: 'many_to_many'\n  from: r({source})\n"
        f"  to: r({target})\n  match: @aql {match} ;;\n}}\n"
    )


# Each compares with <=, which no other join here does.
INTERVALS = (
    interval(
        "membership_on",
        f"{MEMBERSHIPS}.membership_id",
        f"{DATES}.day",
        f"{MEMBERSHIPS}.in_force_from <= {DATES}.day",
    )
    + interval(
        "region_open",
        f"{ORDERS}.order_id",
        f"{REGIONS}.region_id",
        f"{REGIONS}.opened_on <= {ORDERS}.order_date",
    )
    + interval(
        "customer_in_order",
        f"{ORDERS}.order_id",
        f"{CUSTOMERS}.customer_id",
        f"{CUSTOMERS}.name <= {ORDERS}.customer_id",
    )
    + interval(
        "region_of_name",
        f"{CUSTOMERS}.customer_id",
        f"{REGIONS}.region_id",
        f"{REGIONS}.region <= {CUSTOMERS}.name",
    )
    + interval(
        "member_by_order",
        f"{ORDERS}.order_id",
        f"{MEMBERSHIPS}.membership_id",
        f"{MEMBERSHIPS}.in_force_from <= {ORDERS}.order_date",
    )
    + interval(
        "region_of_member",
        f"{MEMBERSHIPS}.membership_id",
        f"{REGIONS}.region_id",
        f"{REGIONS}.opened_on <= {MEMBERSHIPS}.in_force_from",
    )
)
ORDER_CUSTOMER = f"{ORDERS}.customer_id > {CUSTOMERS}.customer_id"
ORDER_DATE = f"{ORDERS}.order_date > {DATES}.day"
MEMBER = f"{MEMBERSHIPS}.customer_id > {CUSTOMERS}.customer_id"
CUSTOMER_REGION = f"{CUSTOMERS}.region_id > {REGIONS}.region_id"
METRICS = {
    "revenue": f"sum({ORDERS}.amount)",
    "orders": f"count({ORDERS}.order_id)",
    "buyers": f"count_distinct({ORDERS}.customer_id)",
}
# Each metric's list: the key of its rows first, as the api asks for it.
KEYS = {"revenue": "order_id", "orders": "order_id", "buyers": "customer_id"}
PERIOD = f"filters {{ {DATES}.day >= @2026-08-01 and {DATES}.day < @2026-09-01 }}"


def shapes(*, plain: bool) -> dict[str, tuple[list[str], list[str], str]]:
    """Models, joins and the column wanted: with a way of > joins to it, or with
    the interval join alone."""
    found: dict[str, tuple[list[str], list[str], str]] = {}
    for way, one_way in (("", True), ("_two_way", False)):
        to_buyer = join(ORDER_CUSTOMER, one_way=one_way)
        region = join(CUSTOMER_REGION, one_way=one_way)
        buyer, regions = ([to_buyer], [region]) if plain else ([], [])
        day = join(ORDER_DATE, one_way=one_way)
        member = join(MEMBER, one_way=one_way)
        found |= {
            # Orders lead to the customers, and to the dates, where memberships
            # in force then lead to the customers too.
            f"through_memberships{way}": (
                [ORDERS, CUSTOMERS, DATES, MEMBERSHIPS],
                [*buyer, day, member, "relationship(membership_on, true)"],
                f"{CUSTOMERS}.name",
            ),
            f"memberships_first{way}": (
                [MEMBERSHIPS, DATES, CUSTOMERS, ORDERS],
                ["relationship(membership_on, true)", member, day, *buyer],
                f"{CUSTOMERS}.name",
            ),
            # The interval join takes one step where the others take two.
            f"interval_shorter{way}": (
                [REGIONS, ORDERS, CUSTOMERS, DATES],
                ["relationship(region_open, true)", *buyer, region, day],
                f"{REGIONS}.region",
            ),
            # Both join the same two models, the interval join written first.
            f"beside_first{way}": (
                [CUSTOMERS, ORDERS, DATES],
                ["relationship(customer_in_order, true)", *buyer, day],
                f"{CUSTOMERS}.name",
            ),
            f"beside_last{way}": (
                [CUSTOMERS, ORDERS, DATES],
                [*buyer, day, "relationship(customer_in_order, true)"],
                f"{CUSTOMERS}.name",
            ),
            # Switched off, it is taken nowhere.
            f"beside_inactive{way}": (
                [CUSTOMERS, ORDERS, DATES],
                ["relationship(customer_in_order, false)", *buyer, day],
                f"{CUSTOMERS}.name",
            ),
            # The same on the second step of the way.
            f"beside_next_first{way}": (
                [REGIONS, ORDERS, CUSTOMERS, DATES],
                ["relationship(region_of_name, true)", to_buyer, *regions, day],
                f"{REGIONS}.region",
            ),
            f"beside_next_last{way}": (
                [REGIONS, ORDERS, CUSTOMERS, DATES],
                [to_buyer, *regions, day, "relationship(region_of_name, true)"],
                f"{REGIONS}.region",
            ),
            # Two interval joins: one beside each step of the way.
            f"two_beside_first{way}": (
                [REGIONS, ORDERS, CUSTOMERS, DATES],
                [
                    "relationship(customer_in_order, true)",
                    "relationship(region_of_name, true)",
                    *buyer,
                    *regions,
                    day,
                ],
                f"{REGIONS}.region",
            ),
            # And a way of their own past another model, beside the plain one.
            f"two_around{way}": (
                [REGIONS, MEMBERSHIPS, ORDERS, CUSTOMERS, DATES],
                [
                    "relationship(member_by_order, true)",
                    "relationship(region_of_member, true)",
                    *buyer,
                    *regions,
                    day,
                ],
                f"{REGIONS}.region",
            ),
        }
    return found


def lists(column: str) -> dict[str, str]:
    """The queries of a list of rows: alone, in a period and with a date's month."""
    return {
        f"{metric}{at}": f"explore {{ dimensions {{ {ORDERS}.{key}, {column}{more} }} "
        f"measures {{ {metric} }} {where} }}"
        for metric, key in KEYS.items()
        for at, more, where in (
            ("", "", ""),
            ("_in_august", "", PERIOD),
            ("_with_month", f", {DATES}.month", PERIOD),
        )
    }


def repository(root: Path, *, plain: bool) -> Path:
    return write_files(
        root,
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "relationships.aml": INTERVALS,
            **{f"{n}.model.aml": model(n, *c) for n, c in COLUMNS.items()},
            **{
                f"{name}.dataset.aml": dataset(name, models, joins, METRICS)
                for name, (models, joins, _) in shapes(plain=plain).items()
            },
        },
    )


def test_anfra_takes_an_interval_join_only_where_no_other_way_leads(
    tmp_path: Path, anfra_tool: str
) -> None:
    repo = repository(tmp_path / "plain", plain=True)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    with anfra_client(repo) as client:
        compiled = {
            (name, asked): compiled_sql(client, name, query)
            for name, (_, _, column) in shapes(plain=True).items()
            for asked, query in lists(column).items()
        }
    taken: dict[str, set[str]] = {}
    for (name, _), sql in compiled.items():
        interval_join = "<=" in sql or MEMBERSHIPS in sql
        taken.setdefault(name, set()).add("interval" if interval_join else "plain")
    # Beside a plain join of the same two models, the one written first is taken.
    # Any other way through an interval join ranks below every way without one.
    assert {name for name, ways in taken.items() if ways != {"plain"}} == {
        f"{name}{way}"
        for name in ("beside_first", "beside_next_first", "two_beside_first")
        for way in ("", "_two_way")
    }, "; ".join(f"{name} {sorted(ways)}" for name, ways in taken.items())

    # Without the plain join it stands beside, or goes round, each is taken.
    repo = repository(tmp_path / "interval", plain=False)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    with anfra_client(repo) as client:
        alone = {
            name: compile_answer(client, name, lists(column)["revenue"]).text
            for name, (_, _, column) in shapes(plain=False).items()
            if "inactive" not in name
        }
    assert {name for name, text in alone.items() if "<=" not in text} == set(), alone


def test_a_period_reached_over_an_interval_join_moves_no_other_column(
    tmp_path: Path, anfra_tool: str
) -> None:
    """Memberships reach the dates over the interval join alone. Their customer is
    still their own, and not the buyer of an order on one of those days."""
    datasets: dict[str, list[str]] = {}
    for way, one_way in (("", True), ("_two_way", False)):
        plain = [
            join(each, one_way=one_way) for each in (MEMBER, ORDER_CUSTOMER, ORDER_DATE)
        ]
        on_day = "relationship(membership_on, true)"
        datasets |= {
            f"interval_first{way}": [on_day, *reversed(plain)],
            f"interval_last{way}": [*plain, on_day],
        }
    repo = write_files(
        tmp_path / "members",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "relationships.aml": INTERVALS,
            **{f"{n}.model.aml": model(n, *c) for n, c in COLUMNS.items()},
            **{
                f"{name}.dataset.aml": dataset(
                    name,
                    list(COLUMNS),
                    joins,
                    {"members": f"count({MEMBERSHIPS}.membership_id)"},
                )
                for name, joins in datasets.items()
            },
        },
    )
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    query = (
        f"explore {{ dimensions {{ {MEMBERSHIPS}.membership_id, {CUSTOMERS}.name }} "
        f"measures {{ members }} {PERIOD} }}"
    )
    with anfra_client(repo) as client:
        compiled = {name: compiled_sql(client, name, query) for name in datasets}
    for name, sql in compiled.items():
        assert "<=" in sql, f"{name} reaches the dates another way: {sql}"
        assert ORDERS not in sql, f"{name} goes past the orders: {sql}"


def test_a_worked_out_dimension_takes_its_own_models_way(
    tmp_path: Path, anfra_tool: str
) -> None:
    """A customer's home, worked out from the regions, and an order's, worked out
    from that. What a list may show of either rests on these answers
    (metric-rows-layout.ts and row_columns.py)."""
    shipped = join(f"{ORDERS}.order_id > {REGIONS}.region_id")
    buyer, lives = join(ORDER_CUSTOMER), join(CUSTOMER_REGION)
    own = (f"{CUSTOMERS}.region_id = region_id",)
    by_name = (f"{CUSTOMERS}.name = region",)
    between = (f"{CUSTOMERS}.name >= region",)
    refused = ("Fan-out error",)
    beside = {
        "equal": ("relationship(region_named, true)", by_name),
        "interval": ("relationship(region_of_name, true)", between),
        # anfra compiles >= as an = join.
        "operator": (join(f"{CUSTOMERS}.name >= {REGIONS}.region"), by_name),
    }
    # The joins between the customers, the orders and the regions as they are
    # written, and what anfra joins the regions over.
    ways = {
        # The orders lead there too. Their region is never the customer's, and
        # where the customers lead to none, anfra refuses the column.
        "order_first": ([shipped, lives, buyer], own),
        "order_last": ([buyer, lives, shipped], own),
        "inactive": (
            [buyer, shipped, f"relationship({CUSTOMER_REGION}, false)"],
            refused,
        ),
        "absent": ([buyer, shipped], refused),
        "order_by_interval": (
            ["relationship(region_open, true)", buyer, lives],
            own,
        ),
        "order_by_operator": (
            [join(f"{ORDERS}.order_id >= {REGIONS}.region_id"), buyer, lives],
            own,
        ),
        # Two joins of the customers and the regions: the order they are written
        # in decides, which no list knows.
        **{
            f"{name}_first": ([by, lives, buyer], over)
            for name, (by, over) in beside.items()
        },
        **{
            f"{name}_last": ([buyer, lives, by], own)
            for name, (by, _) in beside.items()
        },
    }
    homes = "".join(
        f"  dimension {name} {{\n    model: {owner}\n    label: 'Home'\n"
        f"    type: 'text'\n    definition: @aql {read} ;;\n  }}\n"
        for name, owner, read in (
            ("home", CUSTOMERS, f"{REGIONS}.region"),
            ("buyer_home", ORDERS, f"{CUSTOMERS}.home"),
        )
    )
    repo = write_files(
        tmp_path / "homes",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            "relationships.aml": INTERVALS
            + interval(
                "region_named",
                f"{CUSTOMERS}.customer_id",
                f"{REGIONS}.region_id",
                f"{CUSTOMERS}.name == {REGIONS}.region",
            ),
            **{f"{n}.model.aml": model(n, *c) for n, c in COLUMNS.items()},
            **{
                f"{name}.dataset.aml": dataset(
                    name, [ORDERS, CUSTOMERS, REGIONS], joins, METRICS
                ).rstrip()[:-1]
                + f"{homes}}}\n"
                for name, (joins, _) in ways.items()
            },
        },
    )

    def joined(answer: httpx.Response) -> tuple[str, ...]:
        """Each join to the regions, from the side of the other model."""
        text = answer.text if answer.status_code != 200 else answer.json()["sql"]
        if answer.status_code == 422 and refused[0] in text:
            return refused
        turned = {"<=": ">=", ">=": "<=", "=": "="}
        side = r'"(\w+)"\."(\w+)"'
        found = {
            f"{one}.{field} {sign} {key}"
            for one, field, sign, two, key in re.findall(
                f"{side} (=|<=|>=) {side}", text
            )
            if two == REGIONS
        } | {
            f"{two}.{field} {turned[sign]} {key}"
            for one, key, sign, two, field in re.findall(
                f"{side} (=|<=|>=) {side}", text
            )
            if one == REGIONS
        }
        return tuple(sorted(found)) or (text,)

    with anfra_client(repo) as client:
        answered = {
            (name, metric, column): joined(
                compile_answer(
                    client,
                    name,
                    f"explore {{ dimensions {{ {ORDERS}.{KEYS[metric]}, {column} }} "
                    f"measures {{ {metric} }} }}",
                )
            )
            for name in ways
            for metric in ("orders", "buyers")
            for column in (f"{CUSTOMERS}.home", f"{ORDERS}.buyer_home")
        }
    unlike = {at: over for at, over in answered.items() if over != ways[at[0]][1]}
    assert unlike == {}
