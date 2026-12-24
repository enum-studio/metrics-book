"""`mb actions test` runs a handler against the answers in its test."""

import json
import re
import socket
from pathlib import Path
from typing import Any, NoReturn

import pytest
import yaml
from handler_support import NAME, handler_action, test_file
from typer.testing import CliRunner

from metrics_book import help_topics
from metrics_book.cli import app
from metrics_book.project.action_handlers import Handler, handler_problems

BODY = """
found = call("crm.find", query={"title": action.fields["note"]})
if found.json["tasks"]:
    return action.fail("There is one already.")
task = {"title": action.fields["note"], "by": action.person.id}
made = call("crm.create_task", json=task)
return action.done(task=made.json["id"], price=made.json["price"])
"""
RESULT = [
    {"name": "task", "type": "text", "max": 20},
    {"name": "price", "type": "number"},
]
CASE: dict[str, Any] = {
    "person": {"id": "ida"},
    "responses": [
        {"operation": "find", "json": {"tasks": []}},
        {
            "operation": "create_task",
            "status": 201,
            "json": {"id": "t1", "price": 1.10},
        },
    ],
    "expect": {
        "requests": [
            {"operation": "create_task", "json": {"title": "Call back", "by": "ida"}}
        ],
        "result": {"task": "t1", "price": "1.1"},
    },
}


@pytest.fixture(autouse=True)
def no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_: object, **__: object) -> NoReturn:
        raise AssertionError("a test opened a socket")

    monkeypatch.setattr(socket.socket, "connect", refuse)


def ran(root: Path, name: str = NAME) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(
        app, ["actions", "test", name, "--project", str(root), "--json"]
    )
    return result.exit_code, json.loads(result.stdout)


def refused(answer: dict[str, Any]) -> list[tuple[str, str]]:
    return [
        (each["code"], each["field"].rpartition(":")[2]) for each in answer["refusals"]
    ]


def changed(**expect: Any) -> dict[str, Any]:
    return {**CASE, "expect": {**CASE["expect"], **expect}}


def test_a_handler_passes_and_shows_every_call(declared: Path) -> None:
    handler_action(declared, BODY, result=RESULT)
    test_file(declared, **CASE)
    code, answer = ran(declared)
    assert (code, answer["refusals"]) == (0, [])
    text = json.dumps(answer)
    assert '"operation": "crm.find", "query": {"title": "Call back"}' in text
    assert '"result": {"task": "t1", "price": "1.1"}' in text


@pytest.mark.parametrize("value", ["crm=https://crm.staging.example.com", "nonsense"])
def test_a_set_connection_origins_is_not_read(
    declared: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    handler_action(declared, BODY, result=RESULT)
    test_file(declared, **CASE)
    monkeypatch.delenv("CONNECTION_ORIGINS", raising=False)
    unset = ran(declared)
    monkeypatch.setenv("CONNECTION_ORIGINS", value)
    assert ran(declared) == unset
    assert unset[0] == 0


@pytest.mark.parametrize(
    "case,field",
    [
        # A write the test does not name, a wrong body, a wrong value, a wrong end.
        (changed(requests=[]), "a task.expect.requests"),
        (
            changed(requests=[{"operation": "create_task", "json": {}}]),
            "a task.expect.requests[0].json",
        ),
        (changed(result={"task": "t1"}), "a task.expect.result"),
        ({**CASE, "expect": {"fail": "No"}}, "a task.expect.requests"),
        ({**CASE, "responses": CASE["responses"][:1]}, "a task.responses"),
        ({**CASE, "responses": CASE["responses"][::-1]}, "a task.responses"),
        (
            {**CASE, "responses": [*CASE["responses"], CASE["responses"][0]]},
            "a task.responses",
        ),
    ],
)
def test_a_difference_fails_the_test(
    declared: Path, case: dict[str, Any], field: str
) -> None:
    handler_action(declared, BODY, result=RESULT)
    test_file(declared, **case)
    code, answer = ran(declared)
    assert code == 1
    assert ("actions.test_failed", field) in refused(answer)


@pytest.mark.parametrize(
    ("changes", "person", "roles"),
    [
        ({"roles": "everyone", "policy": "task"}, {}, []),
        (
            {"roles": "everyone", "policy": "task"},
            {"person": {"roles": ["viewer"]}},
            ["viewer"],
        ),
        ({}, {}, ["sales_viewer"]),
    ],
)
def test_a_person_of_a_test_holds_roles_and_never_the_word_everyone(
    declared: Path, changes: dict[str, Any], person: dict[str, Any], roles: list[str]
) -> None:
    body = """
        held = action.person.roles
        return action.fail(f"They hold {len(held)}: {held}")
    """
    handler_action(declared, body, **changes)
    test_file(
        declared, **person, expect={"fail": f"They hold {len(roles)}: {tuple(roles)}"}
    )
    code, answer = ran(declared)
    assert (code, answer["refusals"]) == (0, [])


def test_the_handler_may_end_with_its_own_sentence(declared: Path) -> None:
    handler_action(declared, BODY, result=RESULT)
    test_file(
        declared,
        responses=[{"operation": "find", "json": {"tasks": [1]}}],
        expect={"fail": "There is one already."},
    )
    assert ran(declared)[0] == 0


def test_a_mistake_names_its_line(declared: Path) -> None:
    handler_action(declared, "return action.done(task=action.fields['nope'])")
    code, answer = ran(declared)
    assert code == 1
    assert f"handlers/{NAME}.py:2 KeyError" in json.dumps(answer)


@pytest.mark.parametrize(
    "case",
    [
        {"entity_key": None},
        {"fields": {"nope": "x"}},
        {"expect": {}},
        {"expect": {"result": {}, "fail": "x"}},
        {"responses": [{"operation": "find", "json": 1, "text": "x"}]},
    ],
)
def test_a_wrong_test_is_said_to_be_wrong(declared: Path, case: dict[str, Any]) -> None:
    handler_action(declared, "return action.done()")
    test_file(declared, **case)
    path = declared / f"tests/actions/{NAME}.yml"
    [document] = yaml.safe_load(path.read_text())
    kept = {key: value for key, value in document.items() if value is not None}
    path.write_text(yaml.safe_dump([kept]))
    code, answer = ran(declared)
    assert code == 1
    assert {each["code"] for each in answer["refusals"]} == {"actions.test_invalid"}


def test_what_is_missing_is_named(declared: Path) -> None:
    handler_action(declared, "return action.done()")
    (declared / f"tests/actions/{NAME}.yml").unlink()
    assert refused(ran(declared)[1])[0][0] == "actions.test_missing"
    assert refused(ran(declared, "create_tas")[1])[0][0] == "actions.unknown"
    # An action over a record has no handler to run.
    assert refused(ran(declared, "log_follow_up")[1])[0][0] == "actions.test_invalid"


# What the action's file beside each handler in the help says: its connection and
# operations, its steps, and the waits it allows.
IN_THE_HELP: dict[
    str, tuple[str, tuple[str, ...], tuple[str, ...], tuple[int, int] | None]
] = {
    "add_product": ("shop", ("find_product", "create_product"), (), None),
    "shipping_label": (
        "carrier",
        ("create_label", "job"),
        ("Ask for the label", "Wait for the label"),
        (10, 899),
    ),
    "launch_product": (
        "shop",
        ("create_product", "add_pictures", "publish"),
        ("Create the product", "Add the pictures", "Publish"),
        None,
    ),
    "list_product": ("shop", ("update_product",), (), None),
}


def test_every_handler_in_the_help_is_one() -> None:
    text = (Path(help_topics.__file__).parent / "actions.md").read_text()
    shown = re.findall(r"```python\n# handlers/(\w+)\.py\n(.*?)```", text, re.DOTALL)
    assert text.count("```python\n") == len(shown)
    assert {name for name, _ in shown} == set(IN_THE_HELP)
    for name, source in shown:
        connection, operations, steps, pauses = IN_THE_HELP[name]
        uses = tuple((connection, operation) for operation in operations)
        found = handler_problems(
            Handler(name, source), (connection,), uses, steps, pauses
        )
        assert found == [], name
