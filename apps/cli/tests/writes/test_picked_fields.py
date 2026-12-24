"""A `row` field names the key of a model, and `options_from` a read that can fill
a choice: `mb check` holds both to what the api can do at a press."""

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from testkit.projects import project
from writes_support import KEY, declarations, write

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

MODEL = KEY.split(".")[0]
ROW = {"name": "customer", "type": "row", "of": KEY, "required": True}
TABLE = {
    "name": "lists",
    "type": "table",
    "columns": [{"name": "id", "type": "text"}, {"name": "title", "type": "text"}],
}
READ = {
    "label": "Lists",
    "does": "read",
    "uses": ["lists"],
    "fields": [],
    "target": {"connection": "crm", "handler": "list_lists"},
    "result": [TABLE],
    "roles": ["sales_viewer"],
}


@pytest.fixture
def declared(tmp_path: Path) -> Path:
    root = project(tmp_path / "project", template="ecommerce")
    for path, document in declarations().items():
        write(root, path, document)
    return root


def problems(
    root: Path, field: dict[str, Any], read: dict[str, Any] | None = None, **action: Any
) -> list[Problem]:
    write(root, "actions/list_lists.yml", {**READ, **(read or {})})
    document = {**declarations()["actions/create_task.yml"], "fields": [field]}
    write(root, "actions/create_task.yml", {**document, **action})
    found = check_writes(root / "semantic", read_repo(root / "semantic"))
    return [
        each
        for each in found
        if each.path.name == "create_task.yml"
        and each.code
        in ("actions.row_of_invalid", "actions.options_from_invalid", "actions.invalid")
    ]


def choice(options_from: object) -> dict[str, Any]:
    return {"name": "list", "type": "choice", "options_from": options_from}


def test_a_row_of_a_key_and_a_choice_from_a_read_pass(declared: Path) -> None:
    assert problems(declared, ROW) == []
    assert problems(declared, {**ROW, "label": f"{MODEL}.customer_country_code"}) == []
    assert problems(declared, choice("list_lists")) == []
    assert problems(declared, choice({"action": "list_lists", "value": "title"})) == []


@pytest.mark.parametrize(
    ("field", "at"),
    [
        ({**ROW, "of": f"{MODEL}.customer_country_code"}, "of"),
        ({**ROW, "of": f"{MODEL}.no_such"}, "of"),
        ({**ROW, "label": "fct_orders_base__orders.shipping_country_code"}, "label"),
    ],
)
def test_a_row_names_a_key_and_a_label_of_its_model(
    declared: Path, field: dict[str, Any], at: str
) -> None:
    [problem] = problems(declared, field)

    assert problem.code == "actions.row_of_invalid"
    assert problem.field == f"fields.customer.{at}"


@pytest.mark.parametrize(
    ("options_from", "read", "says"),
    [
        ("list_list", {}, "list_lists"),
        ("list_lists", {"does": "update"}, "does: read"),
        (
            "list_lists",
            {"fields": [{"name": "q", "type": "text", "max": 9, "required": True}]},
            "required",
        ),
        ("list_lists", {"result": [{"name": "n", "type": "number"}]}, "table"),
        ({"action": "list_lists", "value": "di"}, {}, "id"),
        ("list_lists", {"fields": [choice("list_lists")]}, "options_from"),
    ],
)
def test_options_from_names_a_read_that_can_fill_it(
    declared: Path, options_from: object, read: dict[str, Any], says: str
) -> None:
    [problem] = problems(declared, choice(options_from), read)

    assert problem.code == "actions.options_from_invalid"
    assert says in f"{problem.rule} {problem.suggestion}"


def test_options_from_stands_in_place_of_options(declared: Path) -> None:
    field = {**choice("list_lists"), "options": ["a"]}

    assert problems(declared, field) != []


@pytest.mark.parametrize("searched", [KEY, f"{MODEL}.customer_country_code"])
def test_a_row_is_searched_by_a_text(declared: Path, searched: str) -> None:
    write(declared, "actions/list_lists.yml", READ)
    label = {} if searched == KEY else {"label": searched}
    write(
        declared,
        "actions/create_task.yml",
        {**declarations()["actions/create_task.yml"], "fields": [{**ROW, **label}]},
    )
    name = searched.split(".")[1]
    blocks = [
        replace(
            block,
            fields=tuple(
                replace(each, type="number") if each.name == name else each
                for each in block.fields
            ),
        )
        if block.name == MODEL
        else block
        for block in read_repo(declared / "semantic")
    ]

    [problem] = [
        each
        for each in check_writes(declared / "semantic", blocks)
        if each.code == "actions.row_of_invalid"
    ]

    assert "only a text" in problem.rule
