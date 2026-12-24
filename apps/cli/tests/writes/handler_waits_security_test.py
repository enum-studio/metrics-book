"""A handler ends a run to be run again later, only as its action's file allows it."""

from pathlib import Path
from typing import Any

import pytest
from handler_steps_security_test import ACTION, found
from handler_support import handler_action, source

from metrics_book.handlers import child
from metrics_book.project import ProjectError, validate
from metrics_book.project.action_kinds import load_declared_action

WAITS = {"pause_seconds": 5, "wakes": 3, "total_seconds": 600}


def asks(waits: dict[str, int] | None = WAITS, **changes: Any) -> child.Action:
    person = child.Person("ida", None, ())
    return child.Action("s1", None, {}, person, _waits=waits, **changes)


def test_a_first_run_has_no_state_and_every_run_the_same_chain() -> None:
    assert (asks().state, asks().chain_id) == ({}, "s1")
    assert asks(state={"job": "j1"}).state == {"job": "j1"}


@pytest.mark.parametrize(
    ("waits", "given", "said"),
    [
        (None, {"after": 5, "state": {"job": 1}}, "allows no wait. Add waits"),
        (WAITS, {"after": 4, "state": {"job": 1}}, "from 5 to 600"),
        (WAITS, {"after": 601, "state": {"job": 1}}, "from 5 to 600"),
        (WAITS, {"after": 5.5, "state": {"job": 1}}, "whole number"),
        (WAITS, {"after": True, "state": {"job": 1}}, "whole number"),
        # The next run would take itself for the first and write once more.
        (WAITS, {"after": 5, "state": {}}, "start over"),
        (WAITS, {"after": 5, "state": ["j1"]}, "dict of JSON values"),
        (WAITS, {"after": 5, "state": {"job": {1}}}, "dict of JSON values"),
        (WAITS, {"after": 5, "state": {"job": float("nan")}}, "dict of JSON values"),
        (WAITS, {"after": 5, "state": {"job": "\ud800"}}, "dict of JSON values"),
        (WAITS, {"after": 5, "state": {"job": "x" * 8192}}, "at most 8192"),
    ],
)
def test_a_wait_the_file_does_not_allow_is_refused_in_words(
    waits: dict[str, int] | None, given: dict[str, Any], said: str
) -> None:
    with pytest.raises(child.HandlerError, match=said):
        asks(waits).again(**given)


@pytest.mark.parametrize(
    "waits",
    [
        {},
        {"pause_seconds": 5},
        {"wakes": 5},
        {**WAITS, "pause_seconds": 4},
        {**WAITS, "wakes": 61},
        {**WAITS, "wakes": 0},
        {**WAITS, "total_seconds": 3601},
        {**WAITS, "state": 1},
    ],
)
def test_the_file_sets_each_bound_within_the_core_s(waits: dict[str, int]) -> None:
    validate("x.yml", {**ACTION, "waits": WAITS}, "action")
    with pytest.raises(ProjectError, match="waits"):
        validate("x.yml", {**ACTION, "waits": waits}, "action")


def test_an_action_of_one_call_does_not_wait() -> None:
    document = {k: v for k, v in ACTION.items() if k not in ("does", "uses")}
    document |= {
        "target": {"connection": "crm", "operation": "create_task"},
        "waits": WAITS,
    }
    with pytest.raises(ProjectError, match=r"needs target\.handler"):
        validate("x.yml", document, "action")


def test_the_check_names_each_wait_the_file_does_not_allow(declared: Path) -> None:
    body = """
    if not action.state:
        return action.again(after=5, state={"job": 1})
    return action.again(after=3 if action.fields["note"] else 700, state={"job": 1})
    """
    handler_action(declared, body, waits=WAITS)
    problems = found(declared)
    assert {each.code for each in problems} == {"actions.handler_wait_undeclared"}
    assert sorted((each.line, each.value) for each in problems) == [
        (4, "3"),
        (4, "700"),
    ]
    handler_action(declared, body)
    assert [(each.line, each.value) for each in found(declared)] == [
        (3, "action.again"),
        (4, "action.again"),
    ]
    # What the handler works out is held when it runs.
    source(
        declared,
        "def run(asked, call):\n"
        "    return asked.again(after=len(asked.fields), state={'job': 1})",
    )
    handler = (declared / "handlers/create_task.py").read_text()
    handler_action(declared, "return action.done()", waits=WAITS)
    source(declared, handler)
    assert found(declared) == []


def test_the_shortest_wait_fits_in_the_whole_time(declared: Path) -> None:
    handler_action(
        declared, "return action.done()", waits={"pause_seconds": 700, "wakes": 1}
    )
    [problem] = found(declared)
    assert (problem.code, str(problem.value)) == ("actions.invalid", "700")
    assert problem.suggestion == "total_seconds: 1400"


def test_a_change_of_the_waits_binds_a_queued_send_anew(declared: Path) -> None:
    handler_action(declared, "return action.done()")
    without = load_declared_action(declared, "create_task")
    handler_action(declared, "return action.done()", waits=WAITS)
    before = load_declared_action(declared, "create_task")
    handler_action(declared, "return action.done()", waits={**WAITS, "wakes": 4})
    after = load_declared_action(declared, "create_task")
    assert len({without.digest, before.digest, after.digest}) == 3
