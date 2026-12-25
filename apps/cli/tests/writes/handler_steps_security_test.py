"""The steps a handler names are the file's own, and its test says which it named."""

import json
from pathlib import Path
from typing import Any

import pytest
from handler_support import MODULES, NAME, handler_action, source, test_file
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.handlers.host import MAX_STEPS_NAMED
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, validate
from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_tests import run_action_tests
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

STEPS = ["Create the task", "Add the notes"]
LOOP = """
action.step("Create the task")
for each in range(2):
    action.step("Add the notes")
return action.done()
"""


def found(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


def test_a_test_records_the_steps_and_can_assert_them(declared: Path) -> None:
    handler_action(declared, LOOP, steps=STEPS)
    named = [STEPS[0], STEPS[1], STEPS[1]]
    test_file(declared, expect={"result": {}, "steps": named})
    [test] = run_action_tests(declared, NAME)
    assert (list(test.steps), test.refusals) == (named, ())
    result = CliRunner().invoke(
        app, ["actions", "test", NAME, "--project", str(declared), "--json"]
    )
    assert json.loads(result.stdout)["tests"][0]["steps"] == named


@pytest.mark.parametrize("wanted", [[], STEPS, [STEPS[1], STEPS[0], STEPS[1]]])
def test_other_steps_than_the_test_expects_fail_it(
    wanted: list[str], declared: Path
) -> None:
    handler_action(declared, LOOP, steps=STEPS)
    test_file(declared, expect={"result": {}, "steps": wanted})
    [test] = run_action_tests(declared, NAME)
    [refusal] = test.refusals
    assert refusal.code == "actions.test_failed"
    assert refusal.field.endswith(".expect.steps")


@pytest.mark.parametrize("steps", [STEPS, None])
def test_a_step_the_file_lacks_ends_the_run(
    steps: list[str] | None, declared: Path
) -> None:
    body = """
    action.step("Paid " + action.fields["note"])
    call("create_task", json={})
    return action.done()
    """
    handler_action(declared, body, steps=steps)
    [test] = run_action_tests(declared, NAME)
    assert (test.steps, test.requests, test.status) == ((), (), "failed")
    assert test.ended["cause"] == "handler_error"
    assert test.ended["at"] == f"handlers/{NAME}.py:2 HandlerError"


@pytest.mark.parametrize(
    "said",
    [
        {"step": 0},
        {"step": 3},
        {"step": True},
        {"step": "Paid"},
        {"step": 1, "name": "Paid"},
    ],
)
def test_words_of_its_own_get_through_no_pipe(
    said: dict[str, Any], declared: Path
) -> None:
    write = f"""
raw = json.dumps({{"type": "step", **{said!r}}}).encode()
modules["os"].write(1, len(raw).to_bytes(4, "big") + raw)
return action.done()
"""
    handler_action(declared, MODULES + write, steps=STEPS)
    [test] = run_action_tests(declared, NAME)
    assert (test.steps, test.ended["cause"]) == ((), "handler_protocol")


def test_how_often_it_names_one_is_bounded(declared: Path) -> None:
    body = f"""
    for each in range({MAX_STEPS_NAMED} + action.fields["note"].count("!")):
        action.step("Add the notes")
    return action.done()
    """
    handler_action(declared, body, steps=STEPS)
    [test] = run_action_tests(declared, NAME)
    assert (len(test.steps), test.status) == (MAX_STEPS_NAMED, "done")
    test_file(declared, fields={"note": "!"})
    [test] = run_action_tests(declared, NAME)
    assert len(test.steps) == MAX_STEPS_NAMED
    assert (test.ended["cause"], test.status) == ("step_limit", "failed")


def test_a_step_the_file_lacks_is_named_at_its_line(declared: Path) -> None:
    handler_action(declared, LOOP, steps=STEPS)
    assert found(declared) == []
    source(
        declared,
        """
def note(action):
    action.step("Add the note")
def run(asked, call):
    asked.step("Create the task" if asked.fields["note"] else "Create a task")
    asked.step(name="Publish")
    asked.step("Add " + asked.fields["note"])
    note(asked)
    return asked.done()
""".strip(),
    )
    problems = found(declared)
    assert {problem.code for problem in problems} == {"actions.handler_step_undeclared"}
    assert sorted((problem.line, problem.value) for problem in problems) == [
        (2, "Add the note"),
        (4, "Create a task"),
        (5, "Publish"),
    ]


def test_a_change_of_the_words_binds_no_waiting_send_anew(declared: Path) -> None:
    """The sender compares the words themselves, and an ended send can still be read."""
    handler_action(declared, "return action.done()", steps=STEPS)
    before = load_declared_action(declared, NAME)
    handler_action(declared, "return action.done()", steps=STEPS[::-1])
    after = load_declared_action(declared, NAME)
    assert (before.steps, after.steps) == (tuple(STEPS), tuple(STEPS[::-1]))
    assert before.digest == after.digest


def test_the_catalog_carries_the_words(declared: Path) -> None:
    handler_action(declared, LOOP, steps=STEPS)
    actions = json.loads(page_catalog_json(declared))["actions"]
    [action] = [each for each in actions if each["name"] == NAME]
    assert action["steps"] == STEPS


ACTION = {
    "label": "Create task",
    "entity": "orders.order_id",
    "fields": [],
    "does": "update",
    "uses": ["create_task"],
    "target": {"connection": "crm", "handler": NAME},
    "roles": ["admin"],
}


@pytest.mark.parametrize(
    "steps",
    [
        [],
        ["Same", "Same"],
        ["x" * 61],
        [f"Step {number}" for number in range(21)],
        ["Two\nlines"],
        ["{name}"],
        [" Space"],
        [7],
    ],
)
def test_the_words_are_few_short_and_fixed(steps: list[Any]) -> None:
    validate("x.yml", {**ACTION, "steps": ["x" * 60]}, "action")
    with pytest.raises(ProjectError, match="steps"):
        validate("x.yml", {**ACTION, "steps": steps}, "action")


def test_an_action_of_one_call_has_no_steps() -> None:
    document = {
        key: value for key, value in ACTION.items() if key not in ("does", "uses")
    }
    document |= {
        "target": {"connection": "crm", "operation": "create_task"},
        "steps": ["Create"],
    }
    with pytest.raises(ProjectError, match=r"they need target\.handler"):
        validate("x.yml", document, "action")
