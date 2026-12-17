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
    assert [p.rule for p in selected] == [
        "filtered_events must split by events.group_score in inventory"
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
    assert sorted((p.code, p.rule) for p in problems) == sorted(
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
    assert sorted((p.code, p.rule) for p in problems) == sorted(
        ("pages.table_dataset", f"{metric} must split by {row} in inventory")
        for metric in refused
        for row in rows
    )
