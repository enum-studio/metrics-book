"""A handler ends a run to be run again later, only as its action's file allows it."""

import time
from pathlib import Path
from typing import Any

import pytest
from handler_steps_security_test import ACTION, found
from handler_support import NAME, handler_action, source, test_file

from metrics_book.handlers import child
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, validate
from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_tests import ActionTest, run_action_tests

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
        (WAITS, {"after": 4, "state": {"job": 1}}, "from 5 to 599"),
        (WAITS, {"after": 600, "state": {"job": 1}}, "from 5 to 599"),
        (WAITS, {"after": 601, "state": {"job": 1}}, "from 5 to 599"),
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
        {**WAITS, "pause_seconds": 3600},
        {**WAITS, "total_seconds": 5},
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
    assert sorted((each.line, each.value) for each in found(declared)) == [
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
    # As long as the whole time is never woken either.
    handler_action(
        declared, "return action.done()", waits={"pause_seconds": 600, "wakes": 1}
    )
    [problem] = found(declared)
    assert problem.suggestion == "total_seconds: 1200"


def test_a_change_of_the_waits_binds_a_queued_send_anew(declared: Path) -> None:
    handler_action(declared, "return action.done()")
    without = load_declared_action(declared, "create_task")
    handler_action(declared, "return action.done()", waits=WAITS)
    before = load_declared_action(declared, "create_task")
    handler_action(declared, "return action.done()", waits={**WAITS, "wakes": 4})
    after = load_declared_action(declared, "create_task")
    assert len({without.digest, before.digest, after.digest}) == 3


# Makes a task once, and looks until it is there.
LOOKS = """
if not action.state:
    action.step("Make the task")
    made = call("create_task", json={"for": action.chain_id})
    return action.again(after=10, state={"task": made.json["id"]})
action.step("Wait for the task")
found = call("find", query={"id": action.state["task"]})
if found.json["status"] == "running":
    return action.again(after=60, state=action.state)
return action.done()
"""
STEPS = ["Make the task", "Wait for the task"]
MADE = {"operation": "create_task", "status": 201, "json": {"id": "t1"}}
RUNNING = {"operation": "find", "json": {"status": "running"}}
READY = {"operation": "find", "json": {"status": "ready"}}
SENT = [{"operation": "create_task", "json": {"for": "test-1"}}]


def ran(
    root: Path, wakes: list[dict[str, Any]] | None, body: str = LOOKS, **case: Any
) -> ActionTest:
    handler_action(root, body, waits=WAITS, steps=STEPS)
    given: dict[str, Any] = {
        "responses": [MADE],
        "expect": {"result": {}, "requests": SENT},
        **case,
    }
    if wakes is not None:
        given["wakes"] = wakes
    test_file(root, **given)
    [test] = run_action_tests(root, NAME)
    return test


def test_a_test_says_what_comes_back_at_each_wake_and_nobody_sleeps(
    declared: Path,
) -> None:
    began = time.monotonic()
    test = ran(
        declared,
        [{"responses": [RUNNING]}, {"responses": [READY], "late_seconds": 300}],
        expect={
            "result": {},
            "requests": SENT,
            "waits": [10, 60],
            "steps": [STEPS[0], STEPS[1], STEPS[1]],
        },
    )
    assert (test.refusals, test.status, test.waits) == ((), "done", (10, 60))
    assert [each["operation"] for each in test.requests] == [
        "crm.create_task",
        "crm.find",
        "crm.find",
    ]
    assert test.requests[-1]["query"] == {"id": "t1"}
    # Two waits of 70 seconds in all, and one that came 300 seconds late.
    assert time.monotonic() - began < 60


@pytest.mark.parametrize("what", ["access_lost", "paused", "action_changed"])
def test_what_happens_while_it_waits_ends_it_as_the_api_does(
    what: str, declared: Path
) -> None:
    expect = {"outcome": "unknown", "requests": SENT}
    test = ran(declared, [{"meanwhile": what}], expect=expect)
    assert (test.refusals, test.status) == ((), "unknown")
    # Where nothing was written, the person may simply do it again.
    looks = """
    if not action.state:
        call("find")
        return action.again(after=10, state={"looked": True})
    return action.done()
    """
    test = ran(
        declared,
        [{"meanwhile": what}],
        looks,
        responses=[RUNNING],
        expect={"outcome": "failed"},
    )
    assert (test.refusals, test.status) == ((), "failed")


@pytest.mark.parametrize(
    ("wakes", "cause"),
    [
        # A stack that was down for longer than the action gives the whole of it.
        ([{"responses": [], "late_seconds": 600}], "wait_over"),
        # One more look than `wakes` allows.
        ([{"responses": [RUNNING]}] * 3, "wait_over"),
        ([{"responses": [{"operation": "find", "status": 500}]}], "handler_error"),
    ],
)
def test_it_ends_where_the_file_allows_no_more(
    wakes: list[dict[str, Any]], cause: str, declared: Path
) -> None:
    expect = {"outcome": "unknown", "requests": SENT}
    test = ran(declared, wakes, expect=expect)
    assert test.refusals == ()
    assert (test.status, test.ended["cause"]) == ("unknown", cause)


@pytest.mark.parametrize(
    ("wakes", "expect", "field"),
    [
        (None, {"result": {}}, ".wakes"),
        ([{"responses": [RUNNING]}], {"result": {}}, ".wakes"),
        ([{"responses": [READY]}, {"responses": []}], {"result": {}}, ".wakes"),
        ([{"responses": [READY, READY]}], {"result": {}}, ".responses"),
        ([{"responses": [READY]}], {"result": {}, "waits": [11]}, ".expect.waits"),
    ],
)
def test_a_test_that_leaves_a_wake_out_or_adds_one_fails(
    wakes: list[dict[str, Any]] | None,
    expect: dict[str, Any],
    field: str,
    declared: Path,
) -> None:
    test = ran(declared, wakes, expect={**expect, "requests": SENT})
    [refusal] = test.refusals
    assert refusal.code == "actions.test_failed"
    assert refusal.field.endswith(field)


def test_the_limits_count_over_every_run(declared: Path) -> None:
    handler_action(declared, LOOKS, waits=WAITS, steps=STEPS, limits={"calls": 2})
    test_file(
        declared,
        responses=[MADE],
        wakes=[{"responses": [RUNNING]}, {"responses": []}],
        expect={"outcome": "unknown", "requests": SENT},
    )
    [test] = run_action_tests(declared, NAME)
    assert test.refusals == ()
    assert (test.ended["cause"], len(test.requests)) == ("call_limit", 2)


def test_every_call_of_a_chain_is_tried_with_a_lost_and_a_wrong_answer(
    declared: Path,
) -> None:
    ran(declared, [{"responses": [RUNNING]}, {"responses": [READY]}])
    tests = run_action_tests(declared, NAME, unwritten=True)
    named = [test.name for test in tests[1:]]
    assert named == [
        "no answer to call 1, crm.create_task",
        "an error from call 1, crm.create_task",
        "nonsense from call 1, crm.create_task",
        "an error from call 2, crm.find",
        "nonsense from call 2, crm.find",
        "an error from call 3, crm.find",
        "nonsense from call 3, crm.find",
    ]
    assert tests[1].status == "unknown"


def test_in_a_long_wait_the_first_and_last_call_of_each_operation_are_tried(
    declared: Path,
) -> None:
    handler_action(declared, LOOKS, waits={**WAITS, "wakes": 6}, steps=STEPS)
    test_file(
        declared,
        responses=[MADE],
        wakes=[*[{"responses": [RUNNING]}] * 5, {"responses": [READY]}],
        expect={"result": {}, "requests": SENT},
    )
    tests = run_action_tests(declared, NAME, unwritten=True)
    assert [test.name for test in tests[1:]] == [
        "no answer to call 1, crm.create_task",
        "an error from call 1, crm.create_task",
        "nonsense from call 1, crm.create_task",
        "an error from call 2, crm.find",
        "nonsense from call 2, crm.find",
        "an error from call 7, crm.find",
        "nonsense from call 7, crm.find",
    ]


@pytest.mark.parametrize(
    "wakes",
    [
        [],
        [{}],
        [{"responses": [], "meanwhile": "paused"}],
        [{"meanwhile": "restarted"}],
        [{"responses": [], "late_seconds": 0}],
    ],
)
def test_a_wake_has_answers_or_what_ended_it(
    wakes: list[dict[str, Any]], declared: Path
) -> None:
    with pytest.raises(RefusalError, match="wakes"):
        ran(declared, wakes)
