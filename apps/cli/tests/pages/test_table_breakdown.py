"""A table whose rows fold out into a finer dimension: the key, how the finer
dimension relates to the rows, and what `mb check` refuses."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

FIELD = "dimension {0} {{ type: '{1}' definition: @sql {{{{ #SOURCE.{0} }}}};; }}"


def model(name: str, fields: dict[str, str], measures: str = "") -> str:
    key, *_ = fields
    written = " ".join(
        FIELD.format(field, kind).replace(
            "{ type", "{ primary_key: true type" if field == key else "{ type", 1
        )
        for field, kind in fields.items()
    )
    return (
        f"Model {name} {{ type: 'table' table_name: 'marts.{name}' "
        f"data_source_name: 'serve' {written} {measures} }}\n"
    )


def semantic(direction: str = "", extra: str = "") -> str:
    """Visits of venues; a venue has one sub type and can have many facilities."""
    return (
        model("venues", {"venue_id": "number", "kind": "text", "sub_kind": "text"})
        + model(
            "facilities",
            {
                "id": "number",
                "venue_id": "number",
                "old_venue_id": "number",
                "type_id": "number",
                "facility": "text",
                "added": "date",
            },
        )
        + model("types", {"type_id": "number", "type": "text"})
        + model("dates", {"day": "date"})
        + model("rooms", {"room_id": "number", "room": "text"})
        + model(
            "visits",
            {
                "visit_id": "number",
                "venue_id": "number",
                "visit_date": "date",
                "booked_date": "date",
                "channel": "text",
            },
            "measure n { type: 'number' definition: @aql count(visits.visit_id) ;; }",
        )
        + "Dataset venue_visits { data_source_name: 'serve' "
        "models: [visits, venues, facilities, types, dates, rooms] relationships: [ "
        "relationship(visits.venue_id > venues.venue_id, true), "
        f"relationship(facilities.venue_id > venues.venue_id, true{direction}), "
        "relationship(facilities.old_venue_id > venues.venue_id, false), "
        "relationship(facilities.type_id > types.type_id, true), "
        "relationship(visits.visit_date > dates.day, true), "
        "relationship(visits.booked_date > dates.day, false)"
        f"{extra} ] "
        "metric number_of_visits { type: 'number' definition: @aql visits.n ;; } "
        "metric visits_per_venue { type: 'number' definition: @aql "
        "safe_divide(visits.n, count_distinct(visits.venue_id)) ;; } "
        "metric latest_number_of_visits { type: 'number' definition: @aql "
        "visits.n | where(visits.visit_date == max(visits.visit_date)) ;; } "
        "metric booked_share { type: 'number' definition: @aql safe_divide("
        "visits.n, visits.n | with_relationships("
        "relationship(visits.visit_date > dates.day, false), "
        "relationship(visits.booked_date > dates.day, true))) ;; } "
        "metric visits_of_no_type { type: 'number' definition: @aql coalesce("
        "visits.n | with_relationships("
        "relationship(facilities.type_id > types.type_id, false)), 0) ;; } "
        "metric visits_of_old_venues { type: 'number' definition: @aql coalesce("
        "visits.n | with_relationships("
        "relationship(facilities.old_venue_id > venues.venue_id, true)), 0) ;; } }"
    )


TABLE = {
    "rows": "venues.kind",
    "breakdown": "venues.sub_kind",
    "columns": ["number_of_visits"],
}


def write(root: Path, table: dict[str, Any], text: str | None = None) -> None:
    (root / "semantic/models/venues.aml").write_text(text or semantic())
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Venues",
                "filters": ["period"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def check(root: Path, table: dict[str, Any], text: str | None = None) -> list[Problem]:
    write(root, table, text)
    return [
        problem
        for problem in check_pages(root / "semantic", read_repo(root / "semantic"))
        if ".table" in problem.field
    ]


def built(root: Path) -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    table: dict[str, Any] = page["sections"][0]["blocks"][0]["table"]
    return table


@pytest.mark.parametrize(
    ("part", "kind"),
    [
        ("venues.sub_kind", "one"),
        ("facilities.facility", "several"),
        ("types.type", "several"),
    ],
)
def test_the_build_says_whether_a_row_has_one_value_or_several(
    page_project: Path, part: str, kind: str
) -> None:
    table = TABLE | {
        "breakdown": part,
        "columns": ["number_of_visits", "visits_per_venue"],
    }
    assert check(page_project, table) == []
    assert built(page_project)["breakdown"] == {"by": part, "kind": kind}


def test_each_split_folds_out_into_its_own_dimension(page_project: Path) -> None:
    table = {
        "rows": [
            {"dimension": "venues.kind", "breakdown": "venues.sub_kind"},
            "venues.sub_kind",
        ],
        "columns": ["number_of_visits"],
    }
    assert check(page_project, table) == []
    found = built(page_project)
    assert found["breakdown"] == {"by": "venues.sub_kind", "kind": "one"}
    assert ["breakdown" in split for split in found["splits"]] == [True, False]


def test_a_table_without_the_key_is_built_as_before(page_project: Path) -> None:
    table = {k: v for k, v in TABLE.items() if k != "breakdown"}
    assert check(page_project, table) == []
    assert "breakdown" not in built(page_project)


SEVERAL = {"breakdown": "facilities.facility"}


@pytest.mark.parametrize(
    ("change", "text", "code", "field"),
    [
        (
            {"breakdown": "venues.kind"},
            None,
            "pages.table_breakdown_same",
            "breakdown",
        ),
        (
            {"breakdown": "venues.sub_knd"},
            None,
            "pages.unknown_dimension",
            "breakdown",
        ),
        (
            {"breakdown": "rooms.room"},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        (
            {"rows": ["venues.kind", "venues.sub_kind"]},
            None,
            "pages.table_splits",
            "breakdown",
        ),
        (
            {"columns": ["number_of_visits", "venue_id"]},
            None,
            "pages.table_breakdown_unsupported",
            "columns.1",
        ),
        (
            {"columns": ["number_of_visits", "number_of_partners"]},
            None,
            "pages.table_breakdown_unsupported",
            "columns.1",
        ),
        (
            {"segments": {"venues.sub_kind": ["Yoga"]}},
            None,
            "pages.table_breakdown_unsupported",
            "segments",
        ),
        # A one-way join repeats the row's own number in every part.
        (
            SEVERAL,
            semantic(", 'one_way'"),
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        (
            SEVERAL,
            semantic(
                extra=", relationship(facilities.id > venues.venue_id, true)",
            ),
            "pages.table_breakdown_fan_out",
            "columns.0",
        ),
        # A filter on a facility would reach a visit through its date too.
        (
            SEVERAL,
            semantic(extra=", relationship(facilities.added > dates.day, true)"),
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        # The visit's own channel is refused for the two joins the metric reads
        # visits on, never taken for a venue with several channels.
        (
            {"breakdown": "visits.channel", "columns": ["booked_share"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        # The metric cuts, or adds to, the joins its parts are read through.
        (
            {"breakdown": "types.type", "columns": ["visits_of_no_type"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        (
            SEVERAL | {"columns": ["visits_of_old_venues"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
        ({"columns": []}, None, "pages.table_breakdown_unsupported", "breakdown"),
        (
            {"dataset": "partner_visits"},
            None,
            "pages.table_breakdown_unsupported",
            "columns.0",
        ),
        # Measured wrong: each part reads every date, not the latest.
        (
            SEVERAL | {"columns": ["latest_number_of_visits"]},
            None,
            "pages.table_breakdown_dataset",
            "columns.0",
        ),
    ],
)
def test_a_table_that_cannot_fold_out_is_refused_where_it_is_written(
    page_project: Path,
    change: dict[str, Any],
    text: str | None,
    code: str,
    field: str,
) -> None:
    found = check(page_project, TABLE | change, text)
    assert (code, field) in [(p.code, p.field.split(".table.")[-1]) for p in found]
    assert all(p.suggestion and p.rule for p in found)
