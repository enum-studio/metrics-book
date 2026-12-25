"""A `row` field names the key of a model, and `options_from` a read that can fill
a choice: `mb check` holds both to what the api can do at a press."""

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from testkit.projects import project
from writes_support import KEY, declarations, write

from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.from_row import build_refusals
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

MODEL = KEY.split(".")[0]
# Personal: its source column carries the tag pii.
EMAIL = f"{MODEL}.customer_email"
ROW = {"name": "customer", "type": "row", "of": KEY, "required": True}
PICK_EMAIL = {**ROW, "of": EMAIL}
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


def picking(**changes: Any) -> dict[str, Any]:
    """An action that picks a row by its email. One for an app has no role or entity."""
    document = {
        **declarations()["actions/create_task.yml"],
        "fields": [PICK_EMAIL],
        **changes,
    }
    if "app" in document["target"]:
        del document["roles"], document["entity"]
    return document


def keyed_by_email(root: Path) -> list[AmlBlock]:
    return [
        replace(
            block,
            fields=tuple(
                replace(each, primary_key=each.name == "customer_email")
                for each in block.fields
            ),
        )
        if block.name == MODEL
        else block
        for block in read_repo(root / "semantic")
    ]


@pytest.mark.parametrize(
    ("changes", "refused", "says"),
    [
        ({}, ["actions.row_of_tagged"], "add unmask: [pii]:"),
        ({"unmask": ["pii"]}, [], ""),
        (
            {"unmask": ["no_such_tag"]},
            ["actions.row_of_tagged", "actions.unknown_policy_tag"],
            "add unmask: [pii]:",
        ),
        # The app's own file says what may leave for it.
        (
            {"target": {"app": "desk", "operation": "assign"}},
            ["actions.row_of_tagged"],
            "add unmask: [pii] to operations.assign in apps/desk.yml",
        ),
    ],
)
def test_a_key_with_a_policy_tag_leaves_only_where_a_file_says_so(
    declared: Path, changes: dict[str, Any], refused: list[str], says: str
) -> None:
    write(declared, "actions/create_task.yml", picking(**changes))
    blocks = keyed_by_email(declared)

    found = [
        each
        for each in check_writes(declared / "semantic", blocks)
        if each.code in ("actions.row_of_tagged", "actions.unknown_policy_tag")
    ]
    built = build_refusals(declared, blocks, "create_task", picking(**changes))

    assert sorted(each.code for each in found) == refused
    assert [each.code for each in built] == [
        code for code in refused if code == "actions.row_of_tagged"
    ]
    for each in built:
        assert each.field == "actions/create_task.yml:fields.customer.of"
        assert says in str(each.suggestion)


TAGGED = {
    "result": [
        {
            **TABLE,
            "columns": [
                {"name": "id", "type": "text", "policy_tags": ["pii"]},
                {"name": "title", "type": "text"},
            ],
        }
    ]
}


@pytest.mark.parametrize(
    ("options_from", "changes", "refused"),
    [
        ("list_lists", {}, "list_lists.id"),
        ({"action": "list_lists", "value": "id"}, {}, "list_lists.id"),
        ({"action": "list_lists", "value": "title"}, {}, None),
        ("list_lists", {"unmask": ["pii"]}, None),
        (
            "list_lists",
            {"target": {"app": "desk", "operation": "assign"}},
            "list_lists.id",
        ),
    ],
)
def test_a_choice_with_a_policy_tag_leaves_only_where_a_file_says_so(
    declared: Path, options_from: object, changes: dict[str, Any], refused: str | None
) -> None:
    write(declared, "actions/list_lists.yml", {**READ, **TAGGED})
    document = picking(fields=[choice(options_from)], **changes)
    write(declared, "actions/create_task.yml", document)
    blocks = read_repo(declared / "semantic")

    found = [
        each
        for each in check_writes(declared / "semantic", blocks)
        if each.path.name == "create_task.yml"
        and each.code in ("actions.options_from_tagged", "actions.invalid")
    ]
    built = build_refusals(declared, blocks, "create_task", document)

    expected = [] if refused is None else [refused]
    assert [each.value for each in found] == expected
    assert [each.value for each in built] == expected
    for each in built:
        assert each.code == "actions.options_from_tagged"
        assert each.field == "actions/create_task.yml:fields.list.options_from"
        assert "add unmask: [pii]" in str(each.suggestion)


def test_a_choice_of_a_read_on_a_record_is_refused_once(declared: Path) -> None:
    write(declared, "actions/list_lists.yml", {**READ, **TAGGED})
    document = picking(fields=[choice("list_lists")], target={"records": "note"})
    write(declared, "actions/create_task.yml", document)

    found = [
        each.code
        for each in check_writes(
            declared / "semantic", read_repo(declared / "semantic")
        )
        if each.path.name == "create_task.yml"
        and each.field == "fields.list.options_from"
    ]

    assert found == ["actions.options_from_invalid"]


def test_a_record_keeps_a_picked_key_here(declared: Path) -> None:
    document = picking(target={"records": "note"})

    assert build_refusals(declared, keyed_by_email(declared), "note", document) == []


def test_no_app_lists_an_action_that_unmasks_a_picked_key(declared: Path) -> None:
    write(declared, "apps/desk.yml", {"label": "Desk", "actions": ["create_task"]})
    write(declared, "actions/create_task.yml", picking(unmask=["pii"]))

    found = check_writes(declared / "semantic", keyed_by_email(declared))

    assert "actions.unmask_in_app" in [each.code for each in found]


@pytest.mark.parametrize(
    "changes",
    [
        {"fields": [{"name": "note", "type": "text", "max": 9}]},
        {"target": {"app": "desk", "operation": "assign"}},
    ],
)
def test_unmask_stands_beside_a_row_that_leaves_for_a_connection(
    declared: Path, changes: dict[str, Any]
) -> None:
    write(declared, "actions/create_task.yml", picking(unmask=["pii"], **changes))

    [problem] = [
        each
        for each in check_writes(declared / "semantic", keyed_by_email(declared))
        if each.path.name == "create_task.yml"
    ]

    assert problem.code == "actions.invalid"
    assert "unmask names the policy tags" in str(problem)
