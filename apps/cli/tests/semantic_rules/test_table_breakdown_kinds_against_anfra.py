"""A row that folds out into a finer dimension, set against the pinned anfra.

The proof (`TableBreakdowns.part_kind`) promises that each part of a row is the
metric narrowed to the row and that value, and that no part with a number is
missing. anfra compiles both queries, DuckDB runs them on a few products, with
and without a period as a page sends one, and the two agree for every metric
and join below that the proof accepts. Each shape it refuses is run too, to
show the wrong number a reader would have seen.
"""

from itertools import product
from pathlib import Path
from typing import Any

import duckdb
import pytest

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.table_breakdowns import TableBreakdowns
from metrics_book.semantic_rules.table_intervals import Stop

from .semantic_rules_support import (
    DATA_SOURCES,
    anfra_client,
    compiled_sql,
    write_files,
)
from .test_table_split_shapes_against_anfra import model

MODELS = {
    "products": model(
        "products",
        [
            ("product_id", "number"),
            ("category", "text"),
            ("sub_category", "text"),
            ("launched", "date"),
        ],
        "  measure products_listed { label: 'p' type: 'number' "
        "definition: @aql count(products.product_id) ;; }",
    ),
    "collections": model(
        "collections",
        [
            ("id", "number"),
            ("product_id", "number"),
            ("collection", "text"),
            ("added", "date"),
        ],
    ),
    "tags": model(
        "tags", [("tag_id", "number"), ("tag", "text"), ("tag_group", "text")]
    ),
    "product_tags": model(
        "product_tags",
        [("id", "number"), ("product_id", "number"), ("tag_id", "number")],
    ),
    "mailings": model(
        "mailings",
        [("id", "number"), ("collection_id", "number"), ("sent", "date")],
    ),
    "stock": model(
        "stock", [("id", "number"), ("product_id", "number"), ("counted", "date")]
    ),
    "clicks": model(
        "clicks", [("id", "number"), ("sale_id", "number"), ("collection_id", "number")]
    ),
    "dates": model("dates", [("calendar_date", "date"), ("is_past", "truefalse")]),
    "sales": model(
        "sales",
        [
            ("id", "number"),
            ("product_id", "number"),
            ("customer_id", "number"),
            ("rating", "number"),
            ("sale_date", "date"),
            ("order_date", "date"),
        ],
        "  measure n { label: 'n' type: 'number' "
        "definition: @aql count(sales.id) ;; }\n"
        "  measure customers { label: 'c' type: 'number' "
        "definition: @aql count_distinct(sales.customer_id) ;; }\n"
        "  measure average_rating { label: 'r' type: 'number' "
        "definition: @aql avg(sales.rating) ;; }",
    ),
}
ORDERED = "relationship(sales.order_date > dates.calendar_date, true, 'one_way')"
ACCEPTED = {
    "n": "sales.n",
    # It counts the rows of the table's own model.
    "listed": "products.products_listed",
    "customers": "sales.customers",
    "rating": "sales.average_rating",
    "per_customer": "safe_divide(sales.n, sales.customers)",
    "per_product": "safe_divide(sales.n, products.products_listed)",
    "past": "sales.n | where(dates.is_past == true)",
    "ordered": f"coalesce(sales.n | with_relationships({ORDERED}), 0)",
    "ordered_past": f"coalesce(sales.n | with_relationships({ORDERED}) "
    "| where(dates.is_past == true), 0)",
    "per_day": "sales | group(sales.sale_date) | select(x: sales.n) | avg(x)",
    "per_listed_day": "unique(sales.sale_date) | select(x: sales.n) | avg(x)",
    "per_stocked": "stock | group(products.product_id) | select(x: sales.n) | sum(x)",
    "middle": "median(sales.rating)",
    "lowest": "min(sales.rating)",
    "highest": "max(sales.rating)",
    "rated": "round(abs(sum(sales.rating)), 0)",
    "many": "case(when: sales.n > 1, then: sales.n, else: sales.average_rating)",
    "share": "safe_divide(sales.n, sales.n | of_all(dates.calendar_date))",
}
# What a column of a page limits its metric by, with a `where` of its own.
LIMITS = {
    "boots": ("products.sub_category", "products.sub_category == 'Boots'"),
    "past": ("dates.is_past", "dates.is_past == true"),
    "regular": ("sales.customer_id", "sales.customer_id in [10, 11]"),
}
ONE_DAY = {
    "latest": "sales.n | where(sales.sale_date == max(sales.sale_date))",
    "balance": "sales.n | where(dates.calendar_date == (max(dates "
    "| filter(dates.is_past == true), dates.calendar_date) | keep_grains(dates)))",
}
REFUSED = ONE_DAY | {
    "cut_off": "coalesce(sales.n | with_relationships(relationship("
    "collections.product_id > products.product_id, false)), 0)",
    "whole": "coalesce(sales.n | of_all(collections.collection), 0)",
}
# A share of everything the query reads, so a part is no metric narrowed to it.
WHOLE = {
    "of_total": "percent_of_total(sales.n, 'grand_total')",
    "of_column": "percent_of_total(sales.n, 'column_total')",
    "of_row": "percent_of_total(sales.n, 'row_total')",
}
COLUMNS = {
    f"{metric}_of_{limit}": f"{metric} | where({condition})"
    for metric, (limit, (_, condition)) in product(
        ACCEPTED | ONE_DAY | WHOLE, LIMITS.items()
    )
}
VALUES: dict[str, tuple[Any, ...]] = {
    "collections.collection": ("Summer", "Basics", "Gifts"),
    "tags.tag": ("Leather", "Canvas", "Vegan", "Sale"),
    "tags.tag_group": ("Material", "Offer"),
}
ONE: dict[str, tuple[Any, ...]] = {
    "products.sub_category": ("Boots", "Sneakers", "Totes"),
    "sales.customer_id": (10, 11, 12, 13, 14),
}
CATEGORIES = ("Shoes", "Bags")
# The days a page's filter keeps: the first and the last sale are outside it.
PERIOD = "dates.calendar_date >= @2026-01-02, dates.calendar_date <= @2026-01-03"


def measures_of(columns: list[str]) -> str:
    return ", ".join(f"v_{name}: {COLUMNS.get(name, name)}" for name in columns)


def dataset(
    name: str,
    *,
    bridge: str = "two_way",
    tags: str = "two_way",
    facts: str = "one_way",
    sold: str = "true",
    added: str = "",
    mailed: str = "",
    clicked: bool = False,
    launched: bool = False,
) -> str:
    joins = [
        f"relationship(sales.product_id > products.product_id, true, '{facts}')",
        f"relationship(sales.sale_date > dates.calendar_date, {sold}, 'one_way')",
        "relationship(sales.order_date > dates.calendar_date, false, 'one_way')",
        f"relationship(collections.product_id > products.product_id, true, '{bridge}')",
        "relationship(product_tags.product_id > products.product_id, true, "
        f"'{bridge}')",
        f"relationship(product_tags.tag_id > tags.tag_id, true, '{tags}')",
        "relationship(stock.product_id > products.product_id, true, 'one_way')",
        "relationship(stock.counted > dates.calendar_date, true, 'one_way')",
    ]
    if launched:
        joins.append("relationship(products.launched > dates.calendar_date, true)")
    if clicked:
        joins += [
            "relationship(clicks.sale_id > sales.id, true, 'one_way')",
            "relationship(clicks.collection_id > collections.id, true, 'one_way')",
        ]
    if added:
        joins.append(
            f"relationship(collections.added > dates.calendar_date, true, '{added}')"
        )
    if mailed:
        joins += [
            "relationship(mailings.sent > dates.calendar_date, true, 'one_way')",
            f"relationship(mailings.collection_id > collections.id, true, '{mailed}')",
        ]
    fields = "\n".join(
        f"  metric {metric} {{ label: '{metric}' type: 'number' "
        f"definition: @aql {definition} ;; }}"
        for metric, definition in (ACCEPTED | REFUSED | WHOLE).items()
    )
    return (
        f"Dataset {name} {{\n  label: '{name}'\n  data_source_name: 'serve'\n"
        "  models: [sales, products, collections, product_tags, tags, mailings, "
        "stock, clicks, dates]\n  relationships: [\n    "
        + ",\n    ".join(joins)
        + f"\n  ]\n{fields}\n}}\n"
    )


def shop() -> duckdb.DuckDBPyConnection:
    """Product 1 is in two collections, one of them written twice, and has two
    tags of one group; product 4 is in none and has none."""
    con = duckdb.connect()
    con.execute("create schema marts")
    for name, columns, rows in (
        (
            "products",
            "product_id, category, sub_category, launched",
            "(1,'Shoes','Boots',date '2026-01-01'),"
            "(2,'Shoes','Sneakers',date '2026-01-02'),"
            "(3,'Bags','Totes',date '2026-01-03'),"
            "(4,'Bags','Totes',date '2026-01-02')",
        ),
        (
            "collections",
            "id, product_id, collection, added",
            "(1,1,'Summer',date '2026-01-01'),(2,1,'Basics',date '2026-01-01'),"
            "(3,2,'Summer',date '2026-01-02'),(4,3,'Summer',date '2026-01-01'),"
            "(5,3,'Gifts',date '2026-01-04'),(6,1,'Summer',date '2026-01-02')",
        ),
        (
            "tags",
            "tag_id, tag, tag_group",
            "(1,'Leather','Material'),(2,'Canvas','Material'),"
            "(3,'Vegan','Material'),(4,'Sale','Offer')",
        ),
        (
            "product_tags",
            "id, product_id, tag_id",
            "(1,1,1),(2,1,2),(3,2,1),(4,3,1),(5,3,3),(6,3,4)",
        ),
        # Product 3 is stocked on a day its Gifts collection was not there yet.
        (
            "stock",
            "id, product_id, counted",
            "(1,1,date '2026-01-02'),(2,2,date '2026-01-03'),(3,3,date '2026-01-02'),"
            "(4,4,date '2026-01-02')",
        ),
        # Only the first sale was clicked, from Summer.
        ("clicks", "id, sale_id, collection_id", "(1,1,1),(2,1,1)"),
        (
            "mailings",
            "id, collection_id, sent",
            "(1,1,date '2026-01-02'),(2,2,date '2025-12-31'),(3,4,date '2026-01-03')",
        ),
    ):
        con.execute(
            f"create table marts.{name} as select * from (values {rows}) t({columns})"
        )
    con.execute(
        "create table marts.dates as select d::date as calendar_date, "
        "d::date <= date '2026-01-02' as is_past from generate_series("
        "date '2025-12-31', date '2026-01-04', interval 1 day) t(d)"
    )
    con.execute(
        "create table marts.sales as select *, sale_date - 1 as order_date "
        "from (values (1,1,10,5,date '2026-01-01'),(2,1,10,5,date '2026-01-02'),"
        "(3,1,11,2,date '2026-01-03'),(4,2,10,4,date '2026-01-03'),"
        "(5,3,12,3,date '2026-01-02'),(6,3,13,1,date '2026-01-02'),"
        "(7,4,14,4,date '2026-01-03')) "
        "t(id, product_id, customer_id, rating, sale_date)"
    )
    return con


# An order reaches its country and its channel over another model each, and a line
# has both itself. By either alone anfra lists the days of orders, by both of lines.
LISTED = {
    "orders": model(
        "orders",
        [
            ("id", "number"),
            ("customer_id", "number"),
            ("campaign_id", "number"),
            ("order_date", "date"),
        ],
        "  measure placed { label: 'p' type: 'number' "
        "definition: @aql count(orders.id) ;; }",
    ),
    "order_lines": model(
        "order_lines",
        [
            ("id", "number"),
            ("order_id", "number"),
            ("country_id", "number"),
            ("channel_id", "number"),
        ],
    ),
    "customers": model("customers", [("id", "number"), ("country_id", "number")]),
    "countries": model("countries", [("id", "number"), ("country", "text")]),
    "campaigns": model("campaigns", [("id", "number"), ("channel_id", "number")]),
    "channels": model("channels", [("id", "number"), ("channel", "text")]),
}


def ordered(name: str, *, lines: bool) -> str:
    joins = [
        "orders.customer_id > customers.id",
        "customers.country_id > countries.id",
        "orders.campaign_id > campaigns.id",
        "campaigns.channel_id > channels.id",
    ]
    if lines:
        joins += [
            "order_lines.order_id > orders.id",
            "order_lines.country_id > countries.id",
            "order_lines.channel_id > channels.id",
        ]
    models = [model for model in LISTED if lines or model != "order_lines"]
    written = ", ".join(f"relationship({join}, true, 'one_way')" for join in joins)
    return (
        f"Dataset {name} {{\n  label: '{name}'\n  data_source_name: 'serve'\n"
        f"  models: [{', '.join(models)}]\n  relationships: [{written}]\n"
        "  metric placed_a_day { label: 'd' type: 'number' definition: @aql "
        "unique(orders.order_date) | select(x: orders.placed) | avg(x) ;; }\n}\n"
    )


ORDERS = {
    "with_lines": ordered("with_lines", lines=True),
    "without_lines": ordered("without_lines", lines=False),
}
SHAPES = {
    "plain": dataset("plain"),
    "tags_one_way": dataset("tags_one_way", tags="one_way"),
    "facts_two_way": dataset("facts_two_way", facts="two_way"),
    # A mailing has a date and a collection; neither filters through it.
    "mailed": dataset("mailed", mailed="one_way"),
    "bridge_one_way": dataset("bridge_one_way", bridge="one_way"),
    "added_one_way": dataset("added_one_way", added="one_way"),
    "added_two_way": dataset("added_two_way", added="two_way"),
    # No date filters the sales until a metric switches its own join on.
    "added_undated": dataset("added_undated", sold="false", added="one_way"),
    "clicked": dataset("clicked", clicked=True),
    # The products have the date, and the sales reach it through them.
    "launched": dataset("launched", sold="false", launched=True),
    "mailed_two_way": dataset("mailed_two_way", mailed="two_way"),
}
RIGHT = ("plain", "tags_one_way", "mailed", "clicked", "launched")


def repository(root: Path, models: dict[str, str], datasets: dict[str, str]) -> Path:
    return write_files(
        root,
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            **{f"models/{name}.model.aml": text for name, text in models.items()},
            **{f"datasets/{name}.dataset.aml": text for name, text in datasets.items()},
        },
    )


def test_each_part_of_a_row_is_the_metric_narrowed_to_it(
    docker_engine: None, tmp_path: Path
) -> None:
    repo = repository(tmp_path / "repo", MODELS, SHAPES)
    proof = TableBreakdowns(read_repo(repo))
    rows = shop()
    with anfra_client(repo) as client:

        def asked(name: str, query: str) -> list[tuple[Any, ...]]:
            return rows.execute(compiled_sql(client, name, query)).fetchall()

        def parts(
            name: str, metrics: list[str], field: str, period: str = ""
        ) -> dict[tuple[str, Any], dict[str, Any]]:
            """Every metric by row and part in one query, as a table reads them."""
            answer = asked(
                name,
                f"explore {{ dimensions {{ k: products.category, p: {field} }} "
                f"measures {{ {measures_of(metrics)} }} filters {{ {period} }} }}",
            )
            return {
                (row, part): dict(zip(metrics, values, strict=True))
                for row, part, *values in answer
            }

        def alone(
            name: str, metrics: list[str], field: str, at: tuple[str, Any], period: str
        ) -> dict[str, Any]:
            row, part = at
            value = f"'{part}'" if isinstance(part, str) else part
            kept = f"products.category == '{row}', {field} == {value}"
            [values] = asked(
                name,
                f"explore {{ measures {{ {measures_of(metrics)} }} filters {{ {kept}"
                f"{', ' + period if period else ''} }} }}",
            )
            return dict(zip(metrics, values, strict=True))

        def counted(values: dict[str, Any]) -> dict[str, Any]:
            # A count of nothing is empty in a group and 0 on its own.
            return {metric: value or None for metric, value in values.items()}

        def holds(
            name: str, metrics: list[str], field: str, values: tuple[Any, ...]
        ) -> None:
            for period in ("", PERIOD):
                shown = parts(name, metrics, field, period)
                # Nor does the order of a table's columns change a number.
                turned = parts(name, metrics[::-1], field, period)
                assert turned == shown, (name, field, period)
                for at in product(CATEGORIES, values):
                    narrowed = alone(name, metrics, field, at, period)
                    if at in shown:
                        case = (name, field, at, period)
                        assert counted(shown[at]) == counted(narrowed), case
                    else:  # No part with a number is left out.
                        assert not any(narrowed.values()), (name, field, at, period)

        def columns_on(name: str, metrics: list[str], field: str) -> list[str]:
            """The metrics, and each limited column of one that is proved too."""
            return metrics + [
                f"{metric}_of_{limit}"
                for metric, (limit, (by, _)) in product(metrics, LIMITS.items())
                if f"{metric}_of_{limit}" in COLUMNS
                and isinstance(
                    proof.part_kind(name, metric, "products.category", field, [by]), str
                )
            ]

        def kinds(name: str, metrics: list[str], field: str) -> set[object]:
            return {
                proof.part_kind(name, metric, "products.category", field)
                for metric in metrics
            }

        for name, (field, values) in product(RIGHT, VALUES.items()):
            left_out: tuple[str, ...] = ()
            if name == "clicked" and field == "collections.collection":
                left_out = ("per_listed_day",)
            elif name == "launched":  # The order date reaches both sides.
                left_out = ("ordered", "ordered_past")
            metrics = [metric for metric in ACCEPTED if metric not in left_out]
            assert kinds(name, metrics, field) == {"several"}, (name, field)
            columns = columns_on(name, metrics, field)
            assert len(columns) > 2 * len(metrics), (name, field)
            holds(name, columns, field, values)
        for name, (field, values) in product(("plain", "facts_two_way"), ONE.items()):
            proved = [
                metric
                for metric in ACCEPTED | ONE_DAY
                if kinds(name, [metric], field) == {"one"}
            ]
            assert {"n", "customers", "past", "latest"} <= set(proved), field
            holds(name, columns_on(name, proved, field), field, values)

        # The two shoes have 4 sales. Summer, written twice for product 1, still
        # counts each once, and product 1's two materials are one group. A bag
        # in no collection is a part of its own.
        collections = parts("plain", ["n"], "collections.collection")
        assert collections[("Shoes", "Summer")] == {"n": 4}
        assert collections[("Shoes", "Basics")] == {"n": 3}
        assert collections[("Bags", None)] == {"n": 1}
        assert parts("plain", ["n"], "tags.tag_group")[("Shoes", "Material")] == {
            "n": 4
        }
        # Of the two leather shoes one was launched in the period.
        in_period = parts("launched", ["listed"], "tags.tag", PERIOD)
        assert in_period[("Shoes", "Leather")] == {"listed": 1}

        # A part's share is of everything the query reads, as its row's is.
        shared = [("products.sub_category", ONE["products.sub_category"])]
        for name, (field, listed), period in product(
            RIGHT, [*shared, *VALUES.items()], ("", PERIOD)
        ):
            assert isinstance(
                proof.part_kind(name, "of_total", "products.category", field), str
            )
            for limit in ("", "_of_boots", "_of_past", "_of_regular"):
                shares = [f"of_total{limit}", f"of_column{limit}"]
                [[whole]] = asked(
                    name,
                    f"explore {{ measures {{ {measures_of([f'n{limit}'])} }} "
                    f"filters {{ {period} }} }}",
                )
                shown = parts(name, [f"n{limit}", *shares], field, period)
                # None for boots by launch date: theirs is outside the period.
                some = any(part in listed for _, part in shown)
                assert some == bool(whole), (name, field, limit, period)
                for (pair, part), share in product(shown.items(), shares):
                    expected = (part[f"n{limit}"] or 0) / whole
                    case = (name, field, pair, period, share)
                    assert (part[share] or 0) == pytest.approx(expected), case
        # Any other total is the part itself: 100% in each.
        found = proof.part_kind("plain", "of_row", "products.category", "tags.tag")
        assert isinstance(found, Stop) and "row_total" in found.value, found
        own = parts("plain", ["of_row"], "tags.tag")
        assert {part["of_row"] for part in own.values()} == {1}

        # What the proof refuses, with the number a reader would have seen.
        def refused(
            name: str,
            metric: str,
            stopped_by: str,
            at: tuple[str, str],
            wrong: float | None,
            right: float,
            period: str = "",
            field: str = "collections.collection",
            beside: tuple[str, ...] = (),
        ) -> None:
            found = proof.part_kind(name, metric, "products.category", field)
            assert isinstance(found, Stop), (name, metric, found)
            assert found.value.startswith(stopped_by), (name, metric, found)
            seen = parts(name, [*beside, metric], field, period).get(at, {})
            # What the part is worth where nothing but the bridge joins it.
            worth = alone("plain", [metric], field, at, period)[metric]
            assert (seen.get(metric), worth) == (wrong, right), (name, metric)

        basics, gifts = ("Shoes", "Basics"), ("Bags", "Gifts")
        refused("bridge_one_way", "n", "relationship(collections", basics, 4, 3)
        refused("plain", "latest", "max(", basics, 3, 1)
        refused("plain", "balance", "keep_grains", basics, 3, 1)
        for name in ("added_one_way", "added_two_way"):
            for metric in ("n", "past"):
                refused(name, metric, "dates", gifts, None, 2, PERIOD)
        # The collections take the period to the products, and those to the tags.
        leather = ("Bags", "Leather")
        for metric in ("n", "per_product"):
            refused(
                "added_one_way", metric, "dates", leather, None, 2, PERIOD, "tags.tag"
            )
        # The metric's own date join counts too: one sale was ordered in time.
        refused("added_undated", "ordered", "dates", basics, None, 1, PERIOD)
        # It lists the stock, which the period reaches on its own.
        refused("added_undated", "per_stocked", "dates", gifts, None, 2, PERIOD)
        # A click has a sale and a collection, so anfra lists the days of clicks.
        refused("clicked", "per_listed_day", "unique()", ("Shoes", "Summer"), 1, 4 / 3)
        # Nor may a column be limited by what the sales do not reach.
        for name, field in product(RIGHT, VALUES):
            found = proof.part_kind(name, "n", "products.category", field, ["tags.tag"])
            assert isinstance(found, Stop) and found.value == "sales to tags", found
        # A two-way join of the sales: the page's filter on a tag drops its period.
        back = "relationship(sales.product_id > products.product_id, true)"
        shoes = ("Shoes", "Leather")
        tagged = f"tags.tag == 'Leather', {PERIOD}"
        refused("facts_two_way", "n", back, shoes, 4, 3, tagged, "tags.tag")
        # The join the refusal asks for gives the right part.
        assert parts("plain", ["n"], "tags.tag", tagged)[shoes] == {"n": 3}
        # Product 2 was ordered in time and sold after it. Alone the metric is right.
        # After a column with the same filter on the date of sale, anfra takes that
        # column's filtered products for both.
        refused(
            "facts_two_way",
            "ordered_past",
            back,
            ("Shoes", "Summer"),
            3,
            4,
            beside=("past",),
        )
        # A mailing that filters its collection hides those mailed outside it.
        refused("mailed_two_way", "n", "dates", basics, None, 2, PERIOD)
        # A metric that cuts the bridge, or counts past the part, has no part of
        # its own: Basics is worth 3 sales, and neither shows 3.
        for metric, stopped_by in (
            ("cut_off", "with_relationships(collections.product_id"),
            ("whole", "of_all"),
        ):
            found = proof.part_kind(
                "plain", metric, "products.category", "collections.collection"
            )
            assert isinstance(found, Stop), metric
            assert found.value.startswith(stopped_by), (metric, found)
            shown = parts("plain", [metric], "collections.collection")
            assert shown.get(basics) != {metric: 3}, (metric, shown)


def test_a_row_and_its_part_are_proved_as_one_grouping(
    docker_engine: None, tmp_path: Path
) -> None:
    """Which model unique() lists depends on both fields, so each can pass alone
    where the two together read the days of another model."""
    repo = repository(tmp_path / "repo", LISTED, ORDERS)
    proof = TableBreakdowns(read_repo(repo))
    con = duckdb.connect()
    con.execute("create schema marts")
    for name, columns, rows in (
        # One of the three orders has a line.
        (
            "orders",
            "id, customer_id, campaign_id, order_date",
            "(1,1,1,date '2026-01-01'),(2,1,1,date '2026-01-02'),"
            "(3,1,1,date '2026-01-02')",
        ),
        ("order_lines", "id, order_id, country_id, channel_id", "(1,1,1,1)"),
        ("customers", "id, country_id", "(1,1)"),
        ("countries", "id, country", "(1,'Denmark')"),
        ("campaigns", "id, channel_id", "(1,1)"),
        ("channels", "id, channel", "(1,'Email')"),
    ):
        con.execute(
            f"create table marts.{name} as select * from (values {rows}) t({columns})"
        )
    country, channel = "countries.country", "channels.channel"
    with anfra_client(repo) as client:

        def a_day(name: str, *fields: str) -> list[Any]:
            by = ", ".join(f"d{at}: {field}" for at, field in enumerate(fields))
            query = (
                f"explore {{ dimensions {{ {by} }} measures {{ v: placed_a_day }} }}"
            )
            return [
                row[-1]
                for row in con.execute(compiled_sql(client, name, query)).fetchall()
            ]

        for name in ORDERS:
            for field in (country, channel):
                assert proof.refusal(name, "placed_a_day", field) is None
                assert a_day(name, field) == [1.5], (name, field)
        assert (
            proof.part_kind("without_lines", "placed_a_day", country, channel) == "one"
        )
        assert a_day("without_lines", country, channel) == [1.5]
        found = proof.part_kind("with_lines", "placed_a_day", country, channel)
        assert isinstance(found, Stop) and found.value.startswith("unique("), found
        assert a_day("with_lines", country, channel) == [1]
