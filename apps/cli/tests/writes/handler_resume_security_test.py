"""A handler that stops where it can go on keeps what the next run needs, and only then.

What the person may do with it is the api's and the database's:
action-continue_security_test.ts, and handler_resume_security_test.py of the runner.
"""

from pathlib import Path
from typing import Any

import pytest
from handler_steps_security_test import found
from handler_support import NAME, handler_action, source, test_file
from writes_support import KEY, write

from metrics_book.handlers import child
from metrics_book.handlers.host import CallRecord, continued
from metrics_book.output.refusal import RefusalError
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
    ],
)
def test_a_state_that_cannot_be_kept_is_refused_in_words(
    given: dict[str, Any], said: str
) -> None:
    with pytest.raises(child.HandlerError, match=said):
        asks().fail("Stopped", **given)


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
                "result": [{"name": "found", "type": "text"}],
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
    fails = {"fail": "The task was not made", "requests": [MAKES]}
    tests = ran(
        declared,
        responses=[REFUSED],
        expect=fails,
        continues=[
            {"responses": [REFUSED], "expect": fails},
            {
                "responses": [MADE, NOTED],
                "expect": {"result": {}, "requests": [MAKES, NOTES]},
            },
        ],
    )
    assert [test.refusals for test in tests] == [(), (), ()]
    # Nothing was written before the last run, so the first two did nothing.
    assert [test.status for test in tests] == ["failed", "failed", "done"]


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
