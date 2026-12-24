"""What the row of an action is called, read from what labels these rows already."""

from pathlib import Path
from typing import Any

import pytest
from writes_support import write

from metrics_book.project.entity_names import entity_name
from metrics_book.project.pages import load_pages
from metrics_book.project.writes import load_writes
from metrics_book.semantic_rules.row_names import row_name_warnings

ORDER = "orders.order_id"
SHIP = {
    "label": "Ship",
    "entity": ORDER,
    "fields": [],
    "target": {"connection": "shop", "operation": "send"},
    "roles": ["buyer"],
}


def page(root: Path, name: str, *blocks: dict[str, Any]) -> None:
    write(root, f"pages/{name}.yml", {"page": name, "sections": [{"blocks": blocks}]})


def table(label: str | None = None, rows: str = ORDER) -> dict[str, Any]:
    named = {} if label is None else {"label": label}
    return {"table": {"rows": rows, "columns": ["orders.country"], **named}}


def found(root: Path) -> tuple[str | None, tuple[tuple[str, str], ...]]:
    name = entity_name(ORDER, load_pages(root))
    return name.label, name.differ


def warned(root: Path) -> list[tuple[str, str, str]]:
    problems = row_name_warnings(root / "semantic", ())
    assert all(each.severity == "warning" for each in problems)
    return [(each.code, each.what, each.suggestion) for each in problems]


def test_the_entity_page_goes_before_a_table_elsewhere(tmp_path: Path) -> None:
    write(tmp_path, "actions/ship.yml", SHIP)
    # Not pages/orders.yml: the entity page would then be its sub page, which
    # `mb check` refuses.
    page(tmp_path, "open", table("orders.title"))
    assert found(tmp_path) == ("orders.title", ())
    page(tmp_path, "orders/[order_id]", {"statement": {"label": "orders.number"}})
    assert found(tmp_path) == ("orders.number", ())
    assert warned(tmp_path) == []


def test_tables_that_agree_name_the_rows(tmp_path: Path) -> None:
    write(tmp_path, "actions/ship.yml", SHIP)
    page(tmp_path, "one", table("orders.title"), table())
    page(
        tmp_path,
        "two",
        table("orders.title"),
        table("orders.country", "orders.country"),
    )
    assert found(tmp_path) == ("orders.title", ())
    assert warned(tmp_path) == []


def test_two_that_differ_name_nothing_and_are_both_named(tmp_path: Path) -> None:
    write(tmp_path, "actions/ship.yml", SHIP)
    page(tmp_path, "one", table("orders.title"))
    page(tmp_path, "two", table("orders.number"))
    assert found(tmp_path)[0] is None
    [(code, what, suggestion)] = warned(tmp_path)
    assert code == "actions.row_names_differ"
    for part in ("orders.title in pages/one.yml", "orders.number in pages/two.yml"):
        assert part in what
    assert "[order_id].yml" in suggestion


def test_nothing_that_names_them_is_said_once_for_all_actions(tmp_path: Path) -> None:
    write(tmp_path, "actions/ship.yml", SHIP)
    write(tmp_path, "actions/hold.yml", {**SHIP, "label": "Hold"})
    # A label that is the key itself names nothing.
    page(tmp_path, "one", table(ORDER))
    [(code, what, suggestion)] = warned(tmp_path)
    assert code == "actions.row_unnamed"
    assert "hold, ship" in what
    assert "label: orders." in suggestion


@pytest.mark.parametrize(
    ("action", "record"),
    [
        ({"does": "create", "unscoped": "Every buyer may add an order."}, None),
        (
            {"target": {"records": "note"}},
            {
                "attach": {"metrics": "any", "date": "point", "narrow_by": []},
                "fields": [{"name": "text", "type": "text", "max": 20}],
                "edit": "own",
            },
        ),
    ],
)
def test_an_action_without_a_row_is_not_asked_for_a_name(
    tmp_path: Path, action: dict[str, Any], record: dict[str, Any] | None
) -> None:
    write(tmp_path, "actions/act.yml", {**SHIP, **action})
    if record is not None:
        write(tmp_path, "records/note.yml", record)
    # Read whole: a file that is refused elsewhere gives no warning either.
    assert load_writes(tmp_path)
    assert warned(tmp_path) == []
