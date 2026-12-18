"""A table whose rows the reader switches, and a column's change."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

PARTNER = {
    "dimension": "partners.partner",
    "button": "Partner",
    "label": "partners.country",
    "link": "partners/[partner]",
}
COUNT = "number_of_partners"


@pytest.fixture
def dated_project(page_project: Path) -> Path:
    """Partners dated by a field, so their count compares two periods, and a
    second dataset whose metric has no date."""
    (page_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.joined_date\n"
    )
    partners = page_project / "semantic/models/partners.aml"
    partners.write_text(
        partners.read_text()
        .replace(
            "Model partners {",
            "Model partners { type: 'table' dimension joined_date { type: 'date' }",
        )
        .replace(
            "metric number_of_partners {",
            "metric number_of_partners { "
            "definition: @aql count(partners.partner_id) ;; ",
        )
    )
    (page_project / "semantic/models/costs.aml").write_text(
        "Dataset costs { models: [partners] metric total_cost { type: 'number' "
        "definition: @aql count(partners.partner_id) ;; } }"
    )
    return page_project


def write_table(root: Path, table: dict[str, Any]) -> None:
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["period"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def check(root: Path, table: dict[str, Any]) -> list[Problem]:
    write_table(root, table)
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def places(problems: list[Problem]) -> list[tuple[str, str]]:
    return [(p.code, p.field.split(".table.")[-1]) for p in problems]


def test_a_table_offers_several_dimensions_with_their_own_label_and_link(
    dated_project: Path,
) -> None:
    table = {
        "rows": [PARTNER, "partners.country"],
        "columns": [
            {"metric": COUNT, "change": "percent", "change_min": 10},
            "total_cost",
        ],
        "sort": f"{COUNT}.change",
        "totals": True,
    }
    assert check(dated_project, table) == []


@pytest.mark.parametrize(
    ("table", "expected"),
    [
        (
            {"rows": ["partners.country", "partners.country"]},
            ("pages.table_splits", "rows.1"),
        ),
        (
            {"rows": [PARTNER, {"dimension": "partners.country", "button": "Partner"}]},
            ("pages.table_splits", "rows.1.button"),
        ),
        ({"label": "partners.country"}, ("pages.table_splits", "label")),
        ({"link": "partners/[partner]"}, ("pages.table_splits", "link")),
        (
            {"segments": {"partners.country": ["DK"]}},
            ("pages.table_splits", "segments"),
        ),
        ({"actions": ["add_note"]}, ("pages.table_splits", "actions")),
        (
            {"columns": ["partners.country"], "period": False},
            ("pages.table_splits", "columns.0"),
        ),
        (
            {"columns": [{"record": "partner_note", "show": "count"}], "period": False},
            ("pages.table_splits", "columns.0"),
        ),
        (
            {"rows": [PARTNER, "partners.contry"]},
            ("pages.unknown_dimension", "rows.1"),
        ),
        (
            {
                "rows": [
                    "partners.partner",
                    {**PARTNER, "dimension": "partners.country"},
                ]
            },
            ("pages.link_parameter", "rows.1.dimension"),
        ),
        (
            {"rows": ["partners.country", {**PARTNER, "label": "partners.nme"}]},
            ("pages.unknown_dimension", "rows.1.label"),
        ),
        (
            {"rows": ["partners.country", {**PARTNER, "link": "partners/overviw"}]},
            ("pages.unknown_page", "rows.1.link"),
        ),
        ({"sort": f"{COUNT}.change"}, ("pages.table_sort", "sort")),
        (
            {"columns": [{"metric": COUNT, "change_min": 5}]},
            ("pages.table_change", "columns.0.change_min"),
        ),
        (
            {"columns": [COUNT, {"metric": "total_cost", "change": "number"}]},
            ("pages.table_change", "columns.1.change"),
        ),
    ],
)
def test_check_names_the_place_a_split_table_is_wrong(
    dated_project: Path, table: dict[str, Any], expected: tuple[str, str]
) -> None:
    base = {"rows": [PARTNER, "partners.country"], "columns": [COUNT]}
    assert places(check(dated_project, {**base, **table})) == [expected]


def test_unrelated_fact_in_the_same_dataset_cannot_supply_a_group(
    dated_project: Path,
) -> None:
    (dated_project / "semantic/models/unrelated.aml").write_text(
        "Model other { dimension id { type: 'text' primary_key: true } } "
        "Dataset combined { models: [other, partners] metric n_other { type: 'number' "
        "definition: @aql count(other.id) ;; } }"
    )
    problems = check(
        dated_project,
        {
            "rows": ["partners.country", "partners.partner"],
            "columns": ["n_other"],
            "period": False,
        },
    )
    assert len(problems) == 2
    assert all(
        p.code == "pages.table_dataset" and "must split by" in p.rule for p in problems
    )


def test_grouped_and_unique_projections_follow_their_sources(
    dated_project: Path,
) -> None:
    # Two facts reach both dimensions. One can provide a measure at the same
    # grain, but its rows cannot stand in for the other's unique listing.
    with (dated_project / "semantic/metric_values.yml").open("a") as values:
        values.write("  inventory:\n    date: days.day\n")
    models = dated_project / "semantic/models"
    group = (
        "events | where(events.valid == true) | group(units.id) "
        "| select(level: rating) "
        "| select(n: case(when: level >= 2, then: 1, else: 0)) | sum(n)"
    )
    unique = (
        "unique(events.unit_id) | select(value: events.volume) "
        "| select(n: case(when: value < 0, then: 1, else: 0)) | sum(n)"
    )
    metrics = {
        "rating": "case(when: coalesce(events.volume, 0) < 3, then: null, "
        "when: balance < 0 or events.volume > 10, then: 2, else: 1)",
        "balance": "amounts.balance | of_all(days.day)",
        # Deliberately shadowed by the projection, even though it cannot group.
        "level": "count(orphan.id)",
        "flagged": group,
        "on_watch": group.replace(">= 2", "== 1"),
        "negative": unique,
        "filtered_events": "events.volume",
        "filtered_ratio": "safe_divide(events.volume | where(units.id > 0), "
        "amounts.balance | where(amounts.id > 0))",
        "wrong_listing": unique.replace("events.unit_id", "units.id"),
        "wrong_amount": unique.replace("events.volume", "amounts.balance"),
        "orphan_filter": "events.volume | where(orphan.id > 0)",
        "metric_filter": "events.volume | where(balance > 0)",
        "computed_operand": "sum(events.group_score)",
        "computed_inner": group.replace("units.id", "events.group_score"),
        "computed_filter": "events.volume | where(events.group_score > 0)",
        "sibling_filter": "safe_divide(events.volume | where(amounts.id > 0), "
        "amounts.balance)",
        "ungrouped": group.replace("events |", "orphan |", 1),
        "wrong_operand": group.replace("level: rating", "level: level"),
        "missing_alias": group.replace("sum(n)", "sum(missing)"),
        "opaque_reducer": group.replace("sum(n)", "running_total(n)"),
        "clears_row": group.replace(
            "level: rating", "level: events.volume | of_all(partners.country)"
        ),
        "clears_inner_group": group.replace(
            "level: rating", "level: events.volume | of_all(units.id)"
        ),
        "override": group
        + " | with_relationships(relationship(events.unit_id > units.id, false))",
    }
    fixtures = [
        "Model units { type: 'table' dimension id { type: 'number' } }",
        "Model days { type: 'table' dimension day { type: 'date' } }",
        "Model orphan { type: 'table' dimension id { type: 'number' } }",
        "Model events { type: 'table' dimension unit_id { type: 'number' } "
        "dimension id { type: 'number' } "
        "dimension valid { type: 'truefalse' definition: @sql (coalesce("
        "{{ #SOURCE.amount }} > 0, false) and {{ #SOURCE.closed }} is null) ;; } "
        "dimension group_score { type: 'number' "
        "definition: @aql count(orphan.id) ;; } measure volume { type: 'number' "
        "definition: @aql count(events.id) | where(events.valid == true) ;; } }",
        "Model amounts { type: 'table' dimension id { type: 'number' } "
        "measure balance { type: 'number' "
        "definition: @aql sum(amounts.id) ;; } }",
        "Dataset inventory { models: [amounts, events, units, days, partners, orphan] "
        "relationships: [relationship(amounts.id > units.id, true), "
        "relationship(amounts.id > partners.partner_id, true), "
        "relationship(amounts.id > days.day, true), "
        "relationship(events.unit_id > units.id, true), "
        "relationship(events.id > partners.partner_id, true)] "
        + " ".join(
            f"metric {name} {{ type: 'number' definition: @aql {definition} ;; }}"
            for name, definition in metrics.items()
        )
        + " }",
    ]
    (models / "inventory.aml").write_text("\n".join(fixtures))
    rows = ["partners.country", "partners.partner"]
    assert (
        check(
            dated_project,
            {
                "rows": rows,
                "columns": ["flagged", "on_watch", "negative", "filtered_ratio"],
            },
        )
        == []
    )
    selected = check(
        dated_project,
        {
            "rows": ["events.group_score", "events.unit_id"],
            "columns": ["filtered_events"],
        },
    )
    assert [(p.rule, p.value) for p in selected] == [
        (
            "filtered_events must split by events.group_score in inventory: "
            "events.group_score is not worked out from its own row alone",
            "@aql",
        )
    ]
    refused = sorted(
        metrics.keys()
        - {
            "rating",
            "balance",
            "level",
            "flagged",
            "on_watch",
            "negative",
            "filtered_ratio",
            "filtered_events",
        }
    )
    problems = check(dated_project, {"rows": rows, "columns": refused})
    assert sorted((p.code, p.rule.split(":")[0]) for p in problems) == sorted(
        ("pages.table_dataset", f"{metric} must split by {row} in inventory")
        for metric in refused
        for row in rows
    )


def test_a_dataset_that_holds_one_split_only_is_named_with_the_field_it_lacks(
    dated_project: Path,
) -> None:
    with (dated_project / "semantic/metric_values.yml").open("a") as values:
        values.write("  staff:\n    date: partners.joined_date\n")
    (dated_project / "semantic/models/managers.aml").write_text(
        "Model managers { type: 'table' "
        "dimension manager_id { type: 'text' primary_key: true } "
        "dimension team { type: 'text' } }\n"
        "Dataset staff { models: [partners, managers] "
        "relationships: [relationship(partners.partner_id > "
        "managers.manager_id, true)] metric number_of_visits { type: 'number' "
        "definition: @aql count(partners.partner_id) ;; } }"
    )
    problems = check(
        dated_project,
        {
            "rows": ["partners.country", "managers.team"],
            "columns": ["number_of_visits", COUNT],
        },
    )
    assert places(problems) == [("pages.table_dataset", "columns.1")]
    assert "managers.team" in problems[0].rule


@pytest.mark.parametrize(
    "table",
    [
        {"rows": ["partners.country"]},
        {"rows": [f"partners.field_{n}" for n in range(7)]},
        {"rows": [{"button": "Country"}, "partners.partner"]},
        {
            "rows": [
                {"dimension": "partners.country", "button": " "},
                "partners.partner",
            ]
        },
        {"rows": "partners.country", "columns": [{"metric": COUNT, "change": "ratio"}]},
        {
            "rows": "partners.country",
            "columns": [{"metric": COUNT, "change": "percent", "change_min": 0}],
        },
    ],
)
def test_the_page_format_refuses_a_list_or_a_change_it_does_not_know(
    page_project: Path, table: dict[str, Any]
) -> None:
    write_table(page_project, table)
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_pages(page_project)


def test_the_catalog_opens_a_table_on_its_first_split_and_lists_them_all(
    dated_project: Path,
) -> None:
    write_table(
        dated_project,
        {
            "rows": [{"dimension": "partners.country", "button": "Country"}, PARTNER],
            "columns": [{"metric": COUNT, "change": "percent", "change_min": 10}],
        },
    )
    pages = {
        page["path"]: page
        for page in json.loads(page_catalog_json(dated_project))["pages"]
    }
    table = pages["partners/overview"]["sections"][0]["blocks"][0]["table"]
    country = {"rows": "partners.country", "button": "Country", "dataset": "sales"}
    partner = {
        "rows": "partners.partner",
        "button": "Partner",
        "label": "partners.country",
        "link": "partners/[partner]",
        "dataset": "sales",
    }
    assert table["splits"] == [country, partner]
    assert (table["rows"], table["dataset"]) == ("partners.country", "sales")
    assert "label" not in table
    assert "link" not in table
    assert table["columns"] == [
        {
            "dataset": "sales",
            "metric": COUNT,
            "change": "percent",
            "change_min": 10,
            "follows_period": True,
        }
    ]
    # The entity page a split opens takes its names from that split.
    assert pages["partners/[partner]"]["entity_label"]["dimension"] == (
        "partners.country"
    )


def test_each_split_marks_undated_rows_beside_a_dated_metric(
    dated_project: Path,
) -> None:
    costs = dated_project / "semantic/models/costs.aml"
    costs.write_text(
        costs.read_text().removesuffix(" }")
        + " metric joined_partners { type: 'number' "
        "definition: @aql count_distinct(partners.partner_id) ;; } }"
    )
    with (dated_project / "semantic/metric_values.yml").open("a") as values:
        values.write(
            "metrics:\n  costs.joined_partners:\n    date: partners.joined_date\n"
        )
    table = {
        "rows": [PARTNER, "partners.country"],
        "columns": ["total_cost", "joined_partners", COUNT],
    }
    # Both datasets hold partners. Costs supplies the rows as the first metric;
    # its later dated metric could date the rows if the first column were hidden.
    # With all columns present, only the sales dataset follows the period.
    warnings = check(dated_project, table)
    assert [(p.code, p.severity, p.field.split(".table.")[-1]) for p in warnings] == [
        ("pages.table_period", "warning", "rows.0.dimension"),
        ("pages.table_period", "warning", "rows.1"),
    ]
    pages = json.loads(page_catalog_json(dated_project))["pages"]
    page = next(p for p in pages if p["path"] == "partners/overview")
    assert page["filters"] == ["period"]
    catalog = page["sections"][0]["blocks"][0]["table"]
    assert catalog["dataset"] == "costs" and catalog["dates"] == "rows"
    assert catalog["columns"] == [
        {"dataset": "costs", "metric": "total_cost"},
        {"dataset": "costs", "metric": "joined_partners", "follows_period": True},
        {"dataset": "sales", "metric": COUNT, "follows_period": True},
    ]
    assert [(s["rows"], s["dates"]) for s in catalog["splits"]] == [
        ("partners.partner", "rows"),
        ("partners.country", "rows"),
    ]
    # Without sales the first metric leaves the whole table undated.
    # A later metric could lead after access is applied.
    write_table(dated_project, {**table, "columns": table["columns"][:2]})
    pages = json.loads(page_catalog_json(dated_project))["pages"]
    page = next(p for p in pages if p["path"] == "partners/overview")
    assert page["filters"] == ["period"]
    assert page["sections"][0]["blocks"][0]["table"]["dates"] == "all"


def test_calendar_snapshots_and_interval_totals(dated_project: Path) -> None:
    snapshot = (
        "windows.volume | where(days.day == (max(days.day) | where(days.elapsed)))"
    )
    dated = "relationship(events.day > days.day, false, 'one_way')"
    interval_off = "relationship('open_window', false)"
    balance_on = "relationship(windows.starts > days.day, true, 'one_way')"
    daily = (
        "unique(days.day) | where(days.elapsed) "
        "| select(piece: windows.volume | where("
        "coalesce(windows.ends, @2099-12-31) > days.day)) "
        f"| sum(piece) | with_relationships({dated})"
    )
    latest = (
        "windows.volume | where(windows.starts == max(windows.starts)) "
        f"| with_relationships({dated}, {interval_off}, {balance_on})"
    )
    metrics = {
        "snapshot": snapshot,
        "per_day": daily,
        "last_balance": latest,
        "own_latest": "windows.volume | where(windows.starts == max(windows.starts))",
    }
    refused = {
        "foreign_flag": snapshot.replace("days.elapsed", "events.valid"),
        "foreign_max": "windows.volume | where(windows.starts == max(events.day))",
        "foreign_date": "windows.volume | where(events.day == max(events.day))",
        "other_max": snapshot.replace("max(days.day)", "max(windows.starts)"),
        "missing_pin": daily.replace(f" | with_relationships({dated})", ""),
        "other_interval_fact": daily.replace("windows.volume", "events.volume"),
        "unrelated_projection": daily.replace("windows.ends, @", "events.day, @"),
        "other_join": daily.replace(
            "events.day > days.day", "events.id > partners.partner_id"
        ),
        "ambiguous_pin": daily.replace(dated, f"{dated}, {dated}"),
        "wrong_active_date": latest.replace("max(windows.starts)", "max(windows.ends)"),
        "computed_balance": latest.replace("windows.volume", "windows.computed"),
        "computed_daily": daily.replace("windows.volume", "windows.computed"),
        "foreign_balance": latest.replace("windows.volume", "events.volume"),
        "wrong_named_pin": latest.replace("'open_window'", "'missing_window'"),
    }
    definitions = " ".join(
        f"metric {name} {{ type: 'number' definition: @aql {calc} ;; }}"
        for name, calc in (metrics | refused).items()
    )
    with (dated_project / "semantic/metric_values.yml").open("a") as values:
        values.write("  inventory:\n    date: days.day\n")
    (dated_project / "semantic/models/calendar_inventory.aml").write_text(
        """
        Model days { type: 'table'
          dimension day { type: 'date' primary_key: true }
          dimension elapsed { type: 'truefalse' }
        }
        Model windows { type: 'table'
          dimension id { type: 'number' } dimension starts { type: 'date' }
          dimension ends { type: 'date' } dimension amount { type: 'number' }
          dimension score { type: 'number' definition: @aql count(events.id) ;; }
          measure computed { type: 'number' definition: @aql sum(windows.score) ;; }
          measure volume { type: 'number' definition: @aql sum(windows.amount) ;; }
        }
        Model events { type: 'table'
          dimension id { type: 'number' } dimension day { type: 'date' }
          dimension valid { type: 'truefalse' }
          measure volume { type: 'number' definition: @aql count(events.id) ;; }
        }
        Relationship open_window {
          type: 'many_to_many' from: r(windows.id) to: r(days.day)
          match: @aql windows.starts <= days.day
            and coalesce(windows.ends, @2099-12-31) > days.day ;;
        }
        Dataset inventory {
          models: [events, windows, days, partners]
          relationships: [relationship(open_window, true),
            relationship(events.day > days.day, true, 'one_way'),
            relationship(windows.starts > days.day, false, 'one_way'),
            relationship(windows.id > partners.partner_id, true, 'one_way'),
            relationship(events.id > partners.partner_id, true, 'one_way')]
        """
        + definitions
        + "}"
    )
    rows = ["partners.country", "partners.partner"]
    assert check(dated_project, {"rows": rows, "columns": list(metrics)}) == []
    problems = check(dated_project, {"rows": rows, "columns": list(refused)})
    assert sorted((p.code, p.rule.split(":")[0]) for p in problems) == sorted(
        ("pages.table_dataset", f"{metric} must split by {row} in inventory")
        for metric in refused
        for row in rows
    )


# A small shop in the shape of the example project: orders with two dates that
# both point at the calendar, stock counted per day, and a calendar that flags
# its past days. The pages below regroup its metrics or compare two periods.
SHIPPED = "orders.shipped_date > dates.calendar_date"
ORDERED_OFF = "relationship(orders.order_date > dates.calendar_date, false)"
LAST_PAST_DAY = (
    "dates.calendar_date == (max(dates | filter(dates.is_past == true), "
    "dates.calendar_date) | keep_grains(dates))"
)
CLOSING = f"stock_days.units_on_hand | where({LAST_PAST_DAY})"
SHOP_METRICS = {
    "number_of_orders": "orders.n",
    # One role join switched on inside a wrapper, and two such in one metric.
    "number_of_shipped_orders": "coalesce("
    f"orders.n | with_relationships({SHIPPED}), 0)",
    "shipped_share": "safe_divide("
    f"coalesce(orders.n | with_relationships(relationship({SHIPPED}, true), "
    f"{ORDERED_OFF}), 0), coalesce(orders.n | with_relationships("
    "relationship(orders.order_date > dates.calendar_date, true)), 0))",
    "shipped_large_orders": "coalesce((orders.n | where(orders.size_band == 'large')) "
    f"| with_relationships({SHIPPED}), 0)",
    "shipped_in_the_north": f"coalesce(orders.n | with_relationships({SHIPPED}), 0) "
    "| where(countries.region == 'north')",
    # In brackets a pin reaches the one value before it.
    "orders_and_shipped": f"orders.n + (orders.n | with_relationships({SHIPPED}))",
    # The balance on the calendar's last past day, other date joins switched off.
    "closing_units": f"{CLOSING} | with_relationships({ORDERED_OFF})",
    "opening_units": CLOSING.replace("max(", "min("),
}
SHOP_NEAR_MISSES = {
    # The pin switches off the join the split's field hangs on.
    "pin_cuts_the_group": "coalesce(orders.n | with_relationships("
    "relationship(orders.country > countries.country, false)), 0)",
    "pin_not_declared": "coalesce(orders.n | with_relationships("
    "orders.id > countries.country), 0)",
    "pin_interval_on": "coalesce(orders.n | with_relationships("
    "relationship('open_days', true)), 0)",
    "pin_named_twice": "coalesce(orders.n | with_relationships("
    f"relationship({SHIPPED}, true), relationship({SHIPPED}, false)), 0)",
    "pin_in_a_pin": f"coalesce((orders.n | with_relationships({SHIPPED})) "
    f"| with_relationships({ORDERED_OFF}), 0)",
    "pin_over_a_latest_day": "coalesce(orders.n "
    "| where(orders.order_date == max(orders.order_date)) "
    f"| with_relationships({SHIPPED}), 0)",
    "pin_with_an_option": "coalesce(orders.n | with_relationships("
    f"relationship({SHIPPED}, true, 'both_ways')), 0)",
    # Without keep_grains the day is worked out again for every group.
    "day_per_group": CLOSING.replace(" | keep_grains(dates)", ""),
    "day_of_another_calendar": CLOSING.replace(
        "keep_grains(dates)", "keep_grains(orders)"
    ),
    "day_flagged_by_a_fact": CLOSING.replace("dates.is_past == true", "orders.id > 0"),
    "day_of_another_date": CLOSING.replace(
        "true), dates.calendar_date", "true), dates.week_start"
    ),
    "day_from_a_count": CLOSING.replace(
        "dates.is_past == true", "count(dates.week) > 1"
    ),
    # Without brackets a pipe applies to the whole sum before it.
    "pin_after_a_sum": f"orders.n + orders.n | with_relationships({SHIPPED})",
    "pin_before_a_sum": f"orders.n | with_relationships({SHIPPED}) + orders.n",
}
# One fact read on two sets of joins: anfra works the values out apart only
# when the group is another model's.
ON_TWO_JOINS = ["shipped_share", "orders_and_shipped"]
SHOP = """
Model dates { type: 'table'
  dimension calendar_date { type: 'date' primary_key: true }
  dimension week_start { type: 'date' }
  dimension is_past { type: 'truefalse' }
  dimension week { type: 'text' }
}
Model countries { type: 'table'
  dimension country { type: 'text' primary_key: true }
  dimension region { type: 'text' }
}
Model orders { type: 'table'
  dimension id { type: 'number' primary_key: true }
  dimension order_date { type: 'date' } dimension shipped_date { type: 'date' }
  dimension country { type: 'text' } dimension amount { type: 'number' }
  dimension size_band { type: 'text' definition: @sql CASE
    WHEN {{ #SOURCE.amount }} >= 100 AND {{ #SOURCE.shipped_date }} IS NOT NULL
      THEN 'large'
    when coalesce({{ #SOURCE.amount }}, 0) between 1 and 99 then 'case when'
    when {{ #SOURCE.country }} in ('DK', 'it''s') then 'end' else 'small' end ;; }
CASES
  measure n { type: 'number' definition: @aql count(orders.id) ;; }
}
Model stock_days { type: 'table'
  dimension id { type: 'number' primary_key: true }
  dimension calendar_date { type: 'date' } dimension country { type: 'text' }
  dimension units { type: 'number' }
  measure units_on_hand { type: 'number'
    definition: @aql sum(stock_days.units) ;; }
}
Relationship open_days {
  type: 'many_to_many' from: r(orders.id) to: r(dates.calendar_date)
  match: @aql orders.order_date <= dates.calendar_date
    and orders.shipped_date > dates.calendar_date ;;
}
Dataset shop {
  models: [orders, stock_days, dates, countries]
  relationships: [relationship(open_days, false),
    relationship(orders.order_date > dates.calendar_date, true),
    relationship(orders.shipped_date > dates.calendar_date, false),
    relationship(orders.country > countries.country, true),
    relationship(stock_days.calendar_date > dates.calendar_date, true),
    relationship(stock_days.country > countries.country, true)]
METRICS
}
"""
# Each case reads something other than its own row, a literal or an accepted
# function, so it is no stored column of the row. The token that says so is named.
CASE_NEAR_MISSES = {
    "by_subquery": (
        "case when {{ #SOURCE.amount }} > (select avg(amount) from orders) "
        "then 'high' else 'low' end",
        "select",
    ),
    "by_window": (
        "case when row_number() over (order by {{ #SOURCE.amount }}) = 1 "
        "then 'first' else 'rest' end",
        "row_number(",
    ),
    "by_aggregate": (
        "case when {{ #SOURCE.amount }} >= max({{ #SOURCE.amount }}) "
        "then 'top' else 'rest' end",
        "max(",
    ),
    "by_another_model": (
        "case when {{ #SOURCE.country }} = countries.country then 'home' end",
        "countries",
    ),
    "by_chance": (
        "case when random() < 0.5 then {{ #SOURCE.country }} else 'other' end",
        "random(",
    ),
    "by_the_clock": (
        "case when {{ #SOURCE.order_date }} < current_date then 'past' end",
        "current_date",
    ),
    "by_another_function": (
        "case when lower({{ #SOURCE.country }}) = 'dk' then 'home' end",
        "lower(",
    ),
    "by_quoted_name": (
        "case when \"amount\" > {{ #SOURCE.amount }} then 'more' end",
        '"',
    ),
    "by_cast": ("case when {{ #SOURCE.amount }}::int > 1 then 'some' end", ":"),
    "by_escaped_text": (
        "case when {{ #SOURCE.country }} = 'a\\\\' then 'x' else 'y' end",
        "'",
    ),
    # A quote inside a comment must not read as the start of a literal that
    # hides the code after it.
    "by_block_comment": (
        "case when {{ #SOURCE.amount }} * /* ' */ random() /* ' */ > 1 then 'some' end",
        "/*",
    ),
    "by_line_comment": (
        "case when {{ #SOURCE.amount }} > 1 -- '\n"
        "  and random() < 0.5 -- '\n then 'some' end",
        "--",
    ),
    "by_comment_alone": ("{{ #SOURCE.amount }} * /* ' */ random() /* ' */", "/*"),
    # The word case inside a literal makes nothing a case.
    "by_text_that_says_case": (
        "concat({{ #SOURCE.country }}, ' case when 1 then 2 end')",
        "concat(",
    ),
}


@pytest.fixture
def shop_project(dated_project: Path) -> Path:
    cases = " ".join(
        f"dimension {name} {{ type: 'text' definition: @sql {sql} ;; }}"
        for name, (sql, _) in CASE_NEAR_MISSES.items()
    )
    metrics = " ".join(
        f"metric {name} {{ type: 'number' definition: @aql {calc} ;; }}"
        for name, calc in (SHOP_METRICS | SHOP_NEAR_MISSES).items()
    )
    (dated_project / "semantic/models/shop.aml").write_text(
        SHOP.replace("CASES", cases).replace("METRICS", metrics)
    )
    with (dated_project / "semantic/metric_values.yml").open("a") as values:
        values.write("  shop:\n    date: dates.calendar_date\n")
    return dated_project


def changes(metrics: list[str]) -> list[dict[str, str]]:
    return [{"metric": metric, "change": "percent"} for metric in metrics]


def test_a_table_regroups_and_compares_pinned_values_calendar_balances_and_cases(
    shop_project: Path,
) -> None:
    # Every fact reaches these fields through joins the metric leaves in force,
    # and the balances read one day whichever group is asked for.
    rows = ["countries.country", "countries.region", "dates.week"]
    orders = [m for m in SHOP_METRICS if "units" not in m]
    assert check(shop_project, {"rows": rows, "columns": orders}) == []
    own = [m for m in orders if m not in ON_TWO_JOINS]
    assert (
        check(shop_project, {"rows": ["orders.size_band", *rows], "columns": own}) == []
    )
    balances = ["closing_units", "opening_units"]
    assert (
        check(
            shop_project,
            {"rows": ["countries.country", "countries.region"], "columns": balances},
        )
        == []
    )
    # One split with a change asks the same proof of the comparison period.
    assert (
        check(shop_project, {"rows": "countries.country", "columns": changes(orders)})
        == []
    )
    assert (
        check(shop_project, {"rows": "orders.size_band", "columns": changes(own)}) == []
    )
    assert (
        check(shop_project, {"rows": "countries.region", "columns": changes(balances)})
        == []
    )


def test_a_near_miss_of_a_pinned_value_or_a_calendar_balance_stays_refused(
    shop_project: Path,
) -> None:
    rows = ["countries.country", "countries.region"]
    problems = check(shop_project, {"rows": rows, "columns": list(SHOP_NEAR_MISSES)})
    assert [(p.code, p.rule.split(":")[0]) for p in problems] == [
        ("pages.table_dataset", f"{metric} must split by {row} in shop")
        for row in rows
        for metric in SHOP_NEAR_MISSES
    ]
    stopped = dict(zip(SHOP_NEAR_MISSES, (p.value for p in problems), strict=False))
    assert stopped == {
        "pin_cuts_the_group": "orders to countries",
        "pin_not_declared": "with_relationships(orders.id > countries.country)",
        "pin_interval_on": "with_relationships(relationship('open_days', true))",
        "pin_named_twice": f"with_relationships(relationship({SHIPPED}, false))",
        "pin_in_a_pin": "with_relationships",
        "pin_over_a_latest_day": "max(",
        "pin_with_an_option": (
            f"with_relationships(relationship({SHIPPED}, true, 'both_ways'))"
        ),
        "day_per_group": "max(",
        "day_of_another_calendar": "max(",
        "day_flagged_by_a_fact": "max(",
        "day_of_another_date": "max(",
        "day_from_a_count": "max(",
        "pin_after_a_sum": f"+ orders.n | with_relationships({SHIPPED})",
        "pin_before_a_sum": f"orders.n | with_relationships({SHIPPED}) +",
    }
    # The refusal says what stopped the proof and names a form that passes.
    cut = problems[0]
    assert cut.rule == (
        "pin_cuts_the_group must split by countries.country in shop: orders has "
        "no many-to-one or one-to-one path in force to countries under its "
        "with_relationships"
    )
    assert "leave the join towards countries switched on" in cut.suggestion
    assert "keep_grains(<calendar>)" in problems[7].suggestion
    # The same faults refuse a change on a table of one split.
    compared = check(
        shop_project,
        {"rows": "countries.country", "columns": changes(list(SHOP_NEAR_MISSES))},
    )
    assert [p.value for p in compared] == list(stopped.values())


def test_one_fact_on_two_sets_of_joins_is_not_grouped_by_its_own_field(
    shop_project: Path,
) -> None:
    # anfra reads both values in one query when the group is a field of the
    # fact itself, on the joins of the first: the share would read 1.
    for table in (
        {"rows": ["orders.size_band", "countries.country"], "columns": ON_TWO_JOINS},
        {"rows": "orders.size_band", "columns": changes(ON_TWO_JOINS)},
    ):
        problems = check(shop_project, table)
        assert [(p.code, p.value) for p in problems] == [
            ("pages.table_dataset", "with_relationships")
        ] * len(ON_TWO_JOINS)
        assert problems[0].rule == (
            "shipped_share must split by orders.size_band in shop: shipped_share "
            "reads orders on more than one set of joins, and a table grouped by a "
            "field of orders itself reads every value on the first"
        )
        assert problems[0].suggestion.startswith("Split by a field of another model")


def test_a_balance_is_not_split_by_its_own_calendar_and_changes_by_its_date(
    shop_project: Path,
) -> None:
    # A field of the calendar keeps its grain on the day, so each group would
    # read another day.
    by_week = check(
        shop_project,
        {"rows": ["dates.week", "countries.country"], "columns": ["closing_units"]},
    )
    assert [(p.code, p.value) for p in by_week] == [
        ("pages.table_dataset", "keep_grains(dates)")
    ]
    assert by_week[0].suggestion == "Split by a field outside dates"
    # The comparison is the balance on the comparison period's last past day,
    # which only a period on the calendar selects.
    values = shop_project / "semantic/metric_values.yml"
    values.write_text(
        values.read_text().replace(
            "date: dates.calendar_date", "date: stock_days.calendar_date"
        )
    )
    table = {"rows": "countries.country", "columns": changes(["closing_units"])}
    moved = check(shop_project, table)
    assert [(p.code, p.value, p.field.split(".table.")[-1]) for p in moved] == [
        ("pages.table_change", "stock_days.calendar_date", "columns.0.change")
    ]
    assert "date of dates" in moved[0].suggestion


def test_a_case_that_reads_beyond_its_row_is_no_group(shop_project: Path) -> None:
    problems = [
        problem
        for name in CASE_NEAR_MISSES
        for problem in check(
            shop_project,
            {
                "rows": [f"orders.{name}", "orders.size_band"],
                "columns": ["number_of_orders"],
            },
        )
        if problem.code == "pages.table_dataset"
    ]
    assert [p.value for p in problems] == [
        token for _, token in CASE_NEAR_MISSES.values()
    ]
    assert problems[0].rule == (
        "number_of_orders must split by orders.by_subquery in shop: "
        "orders.by_subquery is not worked out from its own row alone"
    )
    assert "case when then else end" in problems[0].suggestion
