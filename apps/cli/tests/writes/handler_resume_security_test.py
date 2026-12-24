"""A handler that stops where it can go on keeps what the next run needs, and only then.

What the person may do with it is the api's and the database's:
action-continue_security_test.ts, and handler_resume_security_test.py of the runner.
"""

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from handler_steps_security_test import found
from handler_support import NAME, handler_action, source, test_file
from writes_support import KEY, write

from metrics_book.handlers import child
from metrics_book.handlers.host import (
    MAX_RECORD_BYTES,
    CallRecord,
    HandlerEnding,
    continued,
    run_handler,
)
from metrics_book.handlers.protocol import Channel, holds_nul
from metrics_book.output.refusal import RefusalError
from metrics_book.project.action_kinds import DeclaredAction, load_declared_action
from metrics_book.project.action_tests import (
    MADE_UP_SECRET,
    ActionTest,
    run_action_tests,
)

STEPS = ["Make the task", "Add the note"]
# Makes a task once and adds a note, which the service may refuse.
BODY = """
task = action.state.get("task")
if task is None:
    action.step("Make the task")
    made = call("create_task", json={"for": action.chain_id})
    if not made.ok:
        return action.fail("The task was not made", resume=True, state={"tried": 1})
    task = made.json["id"]
action.step("Add the note")
noted = call("create_task", json={"task": task, "note": action.fields["note"]})
if not noted.ok:
    return action.fail("The note was refused", resume=True, state={"task": task})
return action.done()
"""
MADE = {"operation": "create_task", "status": 201, "json": {"id": "t1"}}
REFUSED = {"operation": "create_task", "status": 422, "json": {}}
NOTED = {"operation": "create_task", "status": 200, "json": {}}
MAKES = {"operation": "create_task", "json": {"for": "test-1"}}
NOTES = {"operation": "create_task", "json": {"task": "t1", "note": "Call back"}}


def asks(**changes: Any) -> child.Action:
    return child.Action("s2", None, {}, child.Person("ida", None, ()), **changes)


@pytest.mark.parametrize(
    ("given", "said"),
    [
        ({"resume": True}, "needs state"),
        ({"state": {"task": 1}}, "Add resume=True"),
        # The next run would take itself for the first and write once more.
        ({"resume": True, "state": {}}, "start over"),
        ({"resume": True, "state": ["t1"]}, "dict of JSON values"),
        ({"resume": True, "state": {"task": float("nan")}}, "dict of JSON values"),
        ({"resume": True, "state": {"task": "x" * 8192}}, "at most 8192"),
        ({"resume": True, "state": {"task": "t\0"}}, "character NUL"),
        ({"resume": True, "state": {"task": [{"\0": 1}]}}, "character NUL"),
    ],
)
def test_a_state_that_cannot_be_kept_is_refused_in_words(
    given: dict[str, Any], said: str
) -> None:
    with pytest.raises(child.HandlerError, match=said):
        asks().fail("Stopped", **given)


def test_a_state_may_hold_a_backslash_and_the_letters_of_a_nul() -> None:
    state = {"task": "\\u0000", "path": "a\\\\u0000"}
    assert asks().fail("Stopped", resume=True, state=state).message["state"] == state
    # A wait keeps its state in the same table.
    waits = {"pause_seconds": 5, "wakes": 3, "total_seconds": 60}
    with pytest.raises(child.HandlerError, match="character NUL"):
        asks(_waits=waits).again(after=5, state={"task": "\0"})
    assert holds_nul('{"a":"\\\\\\u0000"}')


class Pipe(Channel):
    """A handler's process that sends these messages, whatever child.py would refuse."""

    def __init__(self, *messages: dict[str, Any]) -> None:
        self.messages = list(messages)

    def send(self, message: Any, deadline: float) -> None:
        return

    def receive(self, deadline: float) -> dict[str, Any]:
        return self.messages.pop(0)


def ends(
    declared: DeclaredAction, calls: tuple[CallRecord, ...], **stop: Any
) -> HandlerEnding:
    """How a run ends that asks for a Continue after these calls of its chain."""
    return run_handler(
        Pipe({"type": "fail", "message": "Stopped", "state": {"task": "t1"}, **stop}),
        declared,
        {"entity_key": None, "fields": {}},
        send=lambda *_: pytest.fail("It calls nothing"),
        finish=lambda values: values,
        deadline=0,
        earlier=continued(calls, True),
    )


MADE_ONE = CallRecord("crm.create_task", 201, 1, True)
REFUSED_ONE = CallRecord("crm.create_task", 422, 1, True)
FOUND_ONE = CallRecord("crm.find", 200, 1, False)


def test_the_trusted_side_refuses_such_a_state_too(declared: Path) -> None:
    handler_action(declared, "return action.done()")
    action = load_declared_action(declared, NAME)
    ending = ends(action, (MADE_ONE,), state={"task": "t1-kept\0"})
    assert (ending.cause, ending.kept) == ("handler_protocol", None)
    assert "character NUL" in str(ending.detail)
    assert "t1-kept" not in str(ending)


@pytest.mark.parametrize(
    ("calls", "why"),
    [
        ((MADE_ONE, REFUSED_ONE, FOUND_ONE), None),
        # A read whose answer holds a refusal has done nothing nobody knows of.
        ((MADE_ONE, replace(FOUND_ONE, refused=True)), None),
        # Nothing was done: starting again is the same.
        ((), "nothing was done yet"),
        ((REFUSED_ONE,), "nothing was done yet"),
        ((FOUND_ONE, REFUSED_ONE), "nothing was done yet"),
        ((MADE_ONE, replace(MADE_ONE, refused=True)), "nobody can tell"),
        ((MADE_ONE, replace(MADE_ONE, unclear=True)), "nobody can tell"),
        ((MADE_ONE, replace(MADE_ONE, status=302)), "nobody can tell"),
        ((MADE_ONE, replace(FOUND_ONE, status=500)), "nobody can tell"),
        ((MADE_ONE, replace(FOUND_ONE, status=None)), "nobody can tell"),
    ],
)
def test_only_calls_that_can_be_told_and_did_something_are_gone_on_from(
    calls: tuple[CallRecord, ...], why: str | None, declared: Path
) -> None:
    handler_action(declared, "return action.done()")
    ending = ends(load_declared_action(declared, NAME), calls)
    assert (ending.kept is None) == (why is not None)
    assert why is None or why in str(ending.detail)


@pytest.mark.parametrize(("letters", "runs"), [(1, 2), (30, 1), (63, 0)])
def test_a_chain_keeps_nothing_once_one_more_run_could_outgrow_its_record(
    letters: int, runs: int, declared: Path
) -> None:
    """The database takes no larger record, and a run that did everything would then
    read as one that nobody can tell of. `runs` of 1,000 calls each leave room."""
    handler_action(declared, "return action.done()", limits={"calls": 1000})
    connection, operation = "c" * letters, "o" * letters
    action = replace(
        load_declared_action(declared, NAME), uses=((connection, operation),)
    )
    call = CallRecord(f"{connection}.{operation}", 201, 3_600_000, True)
    kept = [ends(action, (call,) * 1000 * each).kept is not None for each in (1, 2, 3)]
    assert kept == [each <= runs for each in (1, 2, 3)]
    # What was kept has room for the next run and for the words beside its calls.
    longest = replace(call, status=None, write=False, expected=False)
    for each in range(1, runs + 1):
        record = [vars(call)] * 1000 * each + [vars(longest)] * 1000
        assert len(json.dumps(record)) + 6 * 500 + 1000 <= MAX_RECORD_BYTES


def test_a_continued_run_has_the_first_send_s_chain() -> None:
    assert asks().chain_id == "s2"
    assert asks(_first="s1").chain_id == "s1"


@pytest.mark.parametrize(
    ("line", "changes", "value", "fix"),
    [
        ('action.fail("No", resume=True)', {}, "missing", "state="),
        ('action.fail("No", resume=True, state={})', {}, "{}", "state="),
        ('action.fail("No", state={"task": 1})', {}, "state", "Add resume=True"),
        (
            'action.fail("No", resume=True, state={"task": 1})',
            {
                "does": "read",
                "uses": ["crm.find"],
                "result": [{"name": "found", "type": "text", "max": 100}],
            },
            "resume",
            "Leave out resume",
        ),
    ],
)
def test_the_check_refuses_a_resume_that_cannot_work(
    line: str, changes: dict[str, Any], value: str, fix: str, declared: Path
) -> None:
    body = f"if action.state:\n    return action.done()\nreturn {line}"
    handler_action(declared, body, **changes)
    [problem] = [each for each in found(declared) if "resume" in each.code]
    assert problem.code == "actions.handler_resume_invalid"
    assert (problem.line, str(problem.value)) == (4, value)
    assert fix in str(problem.suggestion)


def test_the_check_refuses_a_handler_that_never_reads_what_it_kept(
    declared: Path,
) -> None:
    line = 'return action.fail("No", resume=True, state={"task": 1})'
    handler_action(declared, line)
    [problem] = found(declared)
    assert problem.code == "actions.handler_resume_invalid"
    assert "action.state" in problem.rule
    # By whatever name its run has for the action.
    source(
        declared,
        "def run(asked, call):\n    if asked.state:\n        return asked.done()\n    "
        + line.replace("action.", "asked."),
    )
    assert found(declared) == []


def ran(root: Path, body: str = BODY, **case: Any) -> list[ActionTest]:
    handler_action(root, body, steps=STEPS)
    test_file(
        root,
        **{
            "responses": [MADE, REFUSED],
            "expect": {"fail": "The note was refused", "requests": [MAKES, NOTES]},
            **case,
        },
    )
    return list(run_action_tests(root, NAME))


def test_a_test_says_what_the_continued_run_gets_and_does(declared: Path) -> None:
    first, second = ran(
        declared,
        continues=[
            {
                "responses": [NOTED],
                "expect": {
                    "result": {},
                    "requests": [NOTES],
                    "steps": ["Add the note"],
                },
            }
        ],
    )
    assert (first.refusals, first.status) == ((), "unknown")
    assert first.ended == {"fail": "The note was refused", "can_continue": True}
    assert (second.refusals, second.status) == ((), "done")
    assert second.name == "a task, continued"


def test_a_chain_goes_on_more_than_once_under_the_first_send_s_id(
    declared: Path,
) -> None:
    fails = {"fail": "The note was refused"}
    tests = ran(
        declared,
        expect={**fails, "requests": [MAKES, NOTES]},
        continues=[
            {"responses": [REFUSED], "expect": {**fails, "requests": [NOTES]}},
            {"responses": [NOTED], "expect": {"result": {}, "requests": [NOTES]}},
        ],
    )
    assert [test.refusals for test in tests] == [(), (), ()]
    assert [test.status for test in tests] == ["unknown", "unknown", "done"]


def test_a_run_that_did_nothing_is_started_again_and_not_continued(
    declared: Path,
) -> None:
    first, second = ran(
        declared,
        responses=[REFUSED],
        expect={"fail": "The task was not made", "requests": [MAKES]},
        continues=[{"responses": [NOTED], "expect": {"result": {}}}],
    )
    assert (first.refusals, first.status) == ((), "failed")
    assert "can_continue" not in first.ended
    assert "nothing was done yet" in first.ended["not_continued"]
    assert [refusal.code for refusal in second.refusals] == ["actions.test_failed"]


@pytest.mark.parametrize(
    "answer",
    [
        {"operation": "create_task", "status": 500, "json": {}},
        {"operation": "create_task", "status": 408, "json": {}},
    ],
)
def test_after_a_call_nobody_can_tell_of_there_is_no_continue(
    answer: dict[str, Any], declared: Path
) -> None:
    first, second = ran(
        declared,
        responses=[MADE, answer],
        continues=[{"responses": [NOTED], "expect": {"result": {}}}],
    )
    assert (first.refusals, first.status) == ((), "unknown")
    assert "can_continue" not in first.ended
    assert str(answer["status"]) in first.ended["not_continued"]
    [refusal] = second.refusals
    assert refusal.code == "actions.test_failed"
    assert refusal.field.endswith(".continues.0")
    # Nor after a lost one, whatever the handler does with it.
    [lost] = ran(
        declared,
        responses=[MADE, {"operation": "create_task", "no_answer": True}],
        expect={"outcome": "unknown", "requests": [MAKES, NOTES]},
    )
    assert (lost.refusals, lost.ended["cause"]) == ((), "call_unanswered")


def test_a_refusal_the_handler_went_on_from_does_not_spoil_the_end() -> None:
    calls = (
        CallRecord("crm.create_task", 201, 1, True),
        CallRecord("crm.create_task", 422, 1, True),
    )
    earlier = continued(calls, True)
    assert [each.expected for each in earlier.calls] == [False, True]
    # The run was allowed anew, so it counts from zero.
    assert (earlier.spent, earlier.steps, earlier.wrote) == (0, 0, True)


def test_the_calls_of_a_continued_run_count_from_zero(declared: Path) -> None:
    handler_action(declared, BODY, steps=STEPS, limits={"calls": 2})
    test_file(
        declared,
        responses=[MADE, REFUSED],
        expect={"fail": "The note was refused", "requests": [MAKES, NOTES]},
        continues=[
            {"responses": [NOTED], "expect": {"result": {}, "requests": [NOTES]}}
        ],
    )
    assert [test.refusals for test in run_action_tests(declared, NAME)] == [(), ()]


def test_no_secret_of_an_answer_is_kept_for_the_next_run(declared: Path) -> None:
    ran(
        declared,
        """
        if action.state:
            return action.done()
        made = call("create_task", json={})
        if made.status == 422:
            return action.fail("No", resume=True, state={"said": made.text})
        return action.done()
        """,
        responses=[MADE],
        expect={"result": {}, "requests": [{"operation": "create_task", "json": {}}]},
    )
    tests = run_action_tests(declared, NAME, unwritten=True)
    assert len(tests) > 1
    assert not any(
        "secret" in str(refusal) for test in tests for refusal in test.refusals
    )
    assert MADE_UP_SECRET not in str(tests)


@pytest.mark.parametrize(
    "entry",
    [
        {"responses": []},
        {"expect": {"result": {}}},
        {"responses": [], "expect": {"result": {}}, "fields": {"note": "Other"}},
        {"responses": [], "expect": {"result": {}}, "row": {"key": "1002"}},
    ],
)
def test_a_continue_has_no_values_and_no_row_of_its_own(
    entry: dict[str, Any], declared: Path
) -> None:
    with pytest.raises(RefusalError, match="continues"):
        ran(declared, continues=[entry])


def test_a_continued_run_gets_what_the_row_holds_by_then(declared: Path) -> None:
    created = "dim_customers_base__customers.customer_created_date"
    body = f"""
    since = action.row["{created}"]
    call("create_task", json={{"since": since}})
    if not action.state:
        return action.fail("Stopped", resume=True, state={{"made": True}})
    return action.done()
    """
    handler_action(declared, body, entity=KEY, from_row=[created])

    def ends(since: str, how: dict[str, Any]) -> dict[str, Any]:
        sent = {"operation": "create_task", "json": {"since": since}}
        return {"responses": [NOTED], "expect": {**how, "requests": [sent]}}

    case = {
        "name": "a task",
        "row": {"key": "1001", "customer_created_date": "2026-01-01"},
        "fields": {"note": "Call back"},
        **ends("2026-01-01", {"fail": "Stopped"}),
        "continues": [
            {
                "row": {"customer_created_date": "2026-02-02"},
                **ends("2026-02-02", {"result": {}}),
            }
        ],
    }
    write(declared, f"tests/actions/{NAME}.yml", [case])
    assert [test.refusals for test in run_action_tests(declared, NAME)] == [(), ()]
