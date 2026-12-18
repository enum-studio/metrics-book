"""A row that folds out into a finer dimension, set against the pinned anfra.

Where the rows' model has several values of the finer dimension, the proof
(`TableBreakdowns.part_kind`) promises that each part is the metric narrowed to
the row and that value. anfra compiles both queries, DuckDB runs them on a few
venues, and the two agree for every shape the proof accepts. The nearest shapes
it refuses are run too, to show the wrong number a reader would have seen.
"""

from itertools import product
from pathlib import Path
from typing import Any

import duckdb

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
    "venues": model(
        "venues", [("venue_id", "number"), ("kind", "text"), ("sub_kind", "text")]
    ),
    "facilities": model(
        "facilities",
        [
            ("id", "number"),
            ("venue_id", "number"),
            ("facility", "text"),
            ("added", "date"),
        ],
    ),
    "tags": model(
        "tags", [("tag_id", "number"), ("tag", "text"), ("tag_group", "text")]
    ),
    "venue_tags": model(
        "venue_tags", [("id", "number"), ("venue_id", "number"), ("tag_id", "number")]
    ),
    "dates": model("dates", [("calendar_date", "date"), ("is_past", "truefalse")]),
    "visits": model(
        "visits",
        [
            ("id", "number"),
            ("venue_id", "number"),
            ("person_id", "number"),
            ("rating", "number"),
            ("visit_date", "date"),
            ("booked_date", "date"),
        ],
        "  measure n { label: 'n' type: 'number' "
        "definition: @aql count(visits.id) ;; }\n"
        "  measure people { label: 'p' type: 'number' "
        "definition: @aql count_distinct(visits.person_id) ;; }\n"
        "  measure average_rating { label: 'r' type: 'number' "
        "definition: @aql avg(visits.rating) ;; }",
    ),
}
BOOKED = "relationship(visits.booked_date > dates.calendar_date, true, 'one_way')"
ACCEPTED = {
    "n": "visits.n",
    "people": "visits.people",
    "rating": "visits.average_rating",
    "per_person": "safe_divide(visits.n, visits.people)",
    "past": "visits.n | where(dates.is_past == true)",
    "booked": f"coalesce(visits.n | with_relationships({BOOKED}), 0)",
    "per_day": "visits | group(visits.visit_date) | select(x: visits.n) | avg(x)",
    "per_listed_day": "unique(visits.visit_date) | select(x: visits.n) | avg(x)",
    "share": "safe_divide(visits.n, visits.n | of_all(dates.is_past))",
}
REFUSED = {
    "latest": "visits.n | where(visits.visit_date == max(visits.visit_date))",
    "balance": "visits.n | where(dates.calendar_date == (max(dates "
    "| filter(dates.is_past == true), dates.calendar_date) | keep_grains(dates)))",
    "cut_off": "coalesce(visits.n | with_relationships(relationship("
    "facilities.venue_id > venues.venue_id, false)), 0)",
    "whole": "coalesce(visits.n | of_all(facilities.facility), 0)",
}
VALUES = {
    "facilities.facility": ("Sauna", "Steam", "Pool"),
    "tags.tag": ("Sauna", "Steam", "Pool", "Cafe"),
    "tags.tag_group": ("Wet", "Dry"),
}
FINER = tuple(VALUES)


def dataset(name: str, bridge: str, tags: str, added: str = "") -> str:
    joins = [
        "relationship(visits.venue_id > venues.venue_id, true, 'one_way')",
        "relationship(visits.visit_date > dates.calendar_date, true, 'one_way')",
        "relationship(visits.booked_date > dates.calendar_date, false, 'one_way')",
        f"relationship(facilities.venue_id > venues.venue_id, true, '{bridge}')",
        f"relationship(venue_tags.venue_id > venues.venue_id, true, '{bridge}')",
        f"relationship(venue_tags.tag_id > tags.tag_id, true, '{tags}')",
    ]
    if added:
        joins.append(
            f"relationship(facilities.added > dates.calendar_date, true, '{added}')"
        )
    fields = "\n".join(
        f"  metric {metric} {{ label: '{metric}' type: 'number' "
        f"definition: @aql {definition} ;; }}"
        for metric, definition in (ACCEPTED | REFUSED).items()
    )
    return (
        f"Dataset {name} {{\n  label: '{name}'\n  data_source_name: 'serve'\n"
        "  models: [visits, venues, facilities, venue_tags, tags, dates]\n"
        "  relationships: [\n    " + ",\n    ".join(joins) + f"\n  ]\n{fields}\n}}\n"
    )


def venues() -> duckdb.DuckDBPyConnection:
    """Venue 1 has two facilities, one of them written twice, and two tags of
    one group; venue 4 has none of either."""
    con = duckdb.connect()
    con.execute("create schema marts")
    for name, columns, rows in (
        (
            "venues",
            "venue_id, kind, sub_kind",
            "(1,'Gym','Boxing'),(2,'Gym','Yoga'),(3,'Spa','Day'),(4,'Spa','Day')",
        ),
        (
            "facilities",
            "id, venue_id, facility, added",
            "(1,1,'Sauna',date '2026-01-01'),(2,1,'Steam',date '2026-01-01'),"
            "(3,2,'Sauna',date '2026-01-02'),(4,3,'Sauna',date '2026-01-01'),"
            "(5,3,'Pool',date '2026-01-03'),(6,1,'Sauna',date '2026-01-02')",
        ),
        (
            "tags",
            "tag_id, tag, tag_group",
            "(1,'Sauna','Wet'),(2,'Steam','Wet'),(3,'Pool','Wet'),(4,'Cafe','Dry')",
        ),
        (
            "venue_tags",
            "id, venue_id, tag_id",
            "(1,1,1),(2,1,2),(3,2,1),(4,3,1),(5,3,3),(6,3,4)",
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
        "create table marts.visits as select *, visit_date - 1 as booked_date "
        "from (values (1,1,10,5,date '2026-01-01'),(2,1,10,5,date '2026-01-02'),"
        "(3,1,11,2,date '2026-01-03'),(4,2,10,4,date '2026-01-03'),"
        "(5,3,12,3,date '2026-01-02'),(6,3,13,1,date '2026-01-02'),"
        "(7,4,14,4,date '2026-01-03')) "
        "t(id, venue_id, person_id, rating, visit_date)"
    )
    return con


def test_each_part_of_a_row_is_the_metric_narrowed_to_it(
    docker_engine: None, tmp_path: Path
) -> None:
    shapes = {
        "both_ways": ("two_way", "two_way"),
        "tags_one_way": ("two_way", "one_way"),
        "bridge_one_way": ("one_way", "two_way"),
        "added_one_way": ("two_way", "two_way", "one_way"),
        "added_both_ways": ("two_way", "two_way", "two_way"),
    }
    repo = write_files(
        tmp_path / "repo",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            **{f"models/{name}.model.aml": text for name, text in MODELS.items()},
            **{
                f"datasets/{name}.dataset.aml": dataset(name, *ways)
                for name, ways in shapes.items()
            },
        },
    )
    proof = TableBreakdowns(read_repo(repo))
    rows = venues()
    with anfra_client(repo) as client:

        def parts(name: str, metric: str, field: str) -> dict[tuple[str, str], Any]:
            query = (
                f"explore {{ dimensions {{ k: venues.kind, p: {field} }} "
                f"measures {{ v: {metric} }} }}"
            )
            answer = rows.execute(compiled_sql(client, name, query)).fetchall()
            return {(kind, part): value for kind, part, value in answer}

        def alone(name: str, metric: str, field: str, kind: str, part: str) -> Any:
            query = (
                f"explore {{ measures {{ v: {metric} }} filters {{ "
                f"venues.kind == '{kind}', {field} == '{part}' }} }}"
            )
            return rows.execute(compiled_sql(client, name, query)).fetchall()[0][0]

        for name in ("both_ways", "tags_one_way"):
            for metric in ACCEPTED:
                for field in FINER:
                    kind = proof.part_kind(name, metric, "venues.kind", field)
                    assert kind == "several", (name, metric, field, kind)
                    shown = parts(name, metric, field)
                    # No part with a number is left out.
                    for row, part in product(("Gym", "Spa"), VALUES[field]):
                        if (row, part) not in shown:
                            value = alone(name, metric, field, row, part)
                            assert value in (None, 0), (name, metric, row, part)
                    for (row, part), value in shown.items():
                        # A venue without the finer dimension reads as no value.
                        if part is not None:
                            assert value == alone(name, metric, field, row, part), (
                                name,
                                metric,
                                field,
                                row,
                                part,
                            )
        assert proof.part_kind("both_ways", "n", "venues.kind", "venues.sub_kind") == (
            "one"
        )
        # The two gyms hold 4 visits. Sauna, written twice for venue 1, still
        # counts each once, and venue 1's two wet tags are one group.
        facilities = parts("both_ways", "n", "facilities.facility")
        assert facilities[("Gym", "Sauna")] == 4
        assert facilities[("Gym", "Steam")] == 3
        assert facilities[("Spa", None)] == 1  # type: ignore[index]
        assert parts("both_ways", "n", "tags.tag_group")[("Gym", "Wet")] == 4

        # Near misses, each refused, with the number a reader would have seen.
        def refused(name: str, metric: str) -> str:
            found = proof.part_kind(name, metric, "venues.kind", "facilities.facility")
            assert isinstance(found, Stop), (name, metric, found)
            return found.value

        assert refused("bridge_one_way", "n").startswith("relationship(facilities")
        steam = ("Gym", "Steam")
        assert parts("bridge_one_way", "n", "facilities.facility")[steam] == 4
        for metric, value, wrong, right in (
            ("latest", "max(", 3, 1),
            ("balance", "keep_grains", 3, 1),
        ):
            assert refused("both_ways", metric) == value
            assert parts("both_ways", metric, "facilities.facility")[steam] == wrong
            assert alone("both_ways", metric, "facilities.facility", *steam) == right
        assert refused("both_ways", "cut_off").startswith("with_relationships(")
        assert refused("both_ways", "whole") == "of_all"
        # A facility with a date of its own: a filter on the dates hides the
        # pool, added later, though its venue had visits on the days kept.
        pool = ("Spa", "Pool")
        assert parts("both_ways", "past", "facilities.facility")[pool] == 2
        for name in ("added_one_way", "added_both_ways"):
            assert refused(name, "past") == "dates"
            assert pool not in parts(name, "past", "facilities.facility")
