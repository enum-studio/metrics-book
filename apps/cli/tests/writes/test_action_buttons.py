"""`mb check` warns of an action that no screen has a button for."""

from pathlib import Path
from typing import Any

import pytest
from writes_support import write

from metrics_book.semantic_rules.buttons import button_warnings

SEND = {"connection": "shop", "operation": "send"}
ON_A_ROW = {"label": "Ship", "entity": "orders.order_id", "target": SEND}
FROM_NOTHING = {"label": "Add", "does": "create", "target": SEND}
LOOK_UP = {"label": "Look up", "does": "read", "target": SEND}
NOTE = {"label": "Note", "entity": "orders.order_id", "target": {"records": "note"}}
ON_APP = {"label": "Receive", "target": {"app": "desk", "operation": "receive"}}


def warned(root: Path, action: dict[str, Any]) -> list[tuple[str, str]]:
    write(root, "actions/act.yml", action)
    found = button_warnings(root / "semantic", ())
    assert all(each.severity == "warning" for each in found)
    assert all(each.code == "actions.no_button" for each in found)
    return [(str(each.value), str(each.suggestion)) for each in found]


def block(kind: str, **inputs: Any) -> dict[str, Any]:
    return {"title": "Orders", "sections": [{"blocks": [{kind: inputs}]}]}


@pytest.mark.parametrize(
    ("action", "line"),
    [
        (ON_A_ROW, "actions: [act] under a table block"),
        (FROM_NOTHING, "actions: [act] at the top of a file in pages/"),
        (LOOK_UP, "actions: [act] at the top of a file in pages/"),
        (NOTE, "- records: {type: note}"),
        (ON_APP, "actions: [act] to apps/desk.yml"),
    ],
)
def test_an_action_nowhere_is_named_with_the_line_to_add(
    tmp_path: Path, action: dict[str, Any], line: str
) -> None:
    [(name, suggestion)] = warned(tmp_path, action)
    assert name == "act"
    assert line in suggestion


def test_the_warning_says_no_key_turns_it_off(tmp_path: Path) -> None:
    write(tmp_path, "actions/act.yml", ON_A_ROW)
    [problem] = button_warnings(tmp_path / "semantic", ())
    assert "no key turns this warning off" in problem.rule


@pytest.mark.parametrize(
    ("action", "path", "document"),
    [
        (ON_A_ROW, "pages/orders.yml", block("table", actions=["act"])),
        (ON_A_ROW, "pages/orders.yml", block("custom", actions=["act"])),
        (FROM_NOTHING, "pages/orders.yml", {"title": "Orders", "actions": ["act"]}),
        (LOOK_UP, "pages/orders.yml", block("records", actions=["act"])),
        (FROM_NOTHING, "pages/orders.yml", block("table", actions=["act"])),
        (NOTE, "pages/orders/[order].yml", block("records", type="note")),
        (
            FROM_NOTHING,
            "semantic/apps/_meta.yaml",
            {"apps": {"desk.html": {"actions": ["act"]}}},
        ),
        (ON_A_ROW, "apps/desk.yml", {"actions": ["act"]}),
        (FROM_NOTHING, "apps/desk.yml", {"actions": ["act"]}),
        (LOOK_UP, "apps/desk.yml", {"actions": ["act"]}),
        (ON_APP, "apps/desk.yml", {"actions": ["act"]}),
    ],
)
def test_each_place_that_offers_it_counts(
    tmp_path: Path, action: dict[str, Any], path: str, document: dict[str, Any]
) -> None:
    write(tmp_path, path, document)
    assert warned(tmp_path, action) == []


def test_a_page_gives_no_button_to_an_action_of_an_app(tmp_path: Path) -> None:
    write(tmp_path, "pages/orders.yml", block("table", actions=["act"]))
    [(_, suggestion)] = warned(tmp_path, ON_APP)
    assert "apps/desk.yml" in suggestion


@pytest.mark.parametrize(("length", "said"), [(28, []), (29, ["actions.label_long"])])
def test_a_label_its_button_cuts_is_warned_of(
    tmp_path: Path, length: int, said: list[str]
) -> None:
    write(tmp_path, "pages/orders.yml", {"title": "Orders", "actions": ["act"]})
    write(tmp_path, "actions/act.yml", {**FROM_NOTHING, "label": "a" * length})
    found = button_warnings(tmp_path / "semantic", ())
    assert [each.code for each in found] == said
    for each in found:
        assert (each.severity, each.field) == ("warning", "label")
        assert "summary:" in str(each.suggestion)


def test_a_page_that_names_another_action_does_not_count(tmp_path: Path) -> None:
    write(tmp_path, "pages/orders.yml", block("table", actions=["other"]))
    assert warned(tmp_path, ON_A_ROW)


def test_a_note_on_a_chart_needs_a_trend(tmp_path: Path) -> None:
    attach = {"metrics": "any", "date": "range", "narrow_by": []}
    write(tmp_path, "records/annotation.yml", {"attach": attach})
    action = {**NOTE, "target": {"records": "annotation"}}
    assert warned(tmp_path, action)
    write(tmp_path, "pages/sales.yml", block("trend", metrics=["sales"]))
    assert warned(tmp_path, action) == []


def test_the_budget_tab_calls_set_budget(tmp_path: Path) -> None:
    write(tmp_path, "records/budget.yml", {"attach": {"metrics": "any"}})
    budget = {**NOTE, "target": {"records": "budget"}}
    write(tmp_path, "actions/set_budget.yml", budget)
    assert button_warnings(tmp_path / "semantic", ()) == []


def test_an_alert_gives_a_follow_up_its_explanation(tmp_path: Path) -> None:
    target = {"records": "follow_up", "explanation": "annotation"}
    action = {**NOTE, "target": target}
    [(_, suggestion)] = warned(tmp_path, action)
    assert "follow_up: {records: follow_up, assign: owner}" in suggestion
    follow_up = {"records": "follow_up", "assign": "owner"}
    write(tmp_path, "alerts/sales_down.yml", {"follow_up": follow_up})
    assert warned(tmp_path, action) == []


@pytest.mark.parametrize("project", ["ecommerce", "app-starter/project"])
def test_the_example_projects_give_every_action_a_button(
    repo_root: Path, project: str
) -> None:
    assert button_warnings(repo_root / "examples" / project / "semantic", ()) == []
