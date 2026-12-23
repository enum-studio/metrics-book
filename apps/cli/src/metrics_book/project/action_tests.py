"""Run an action's tests: its handler, against the answers its author wrote down.

Nothing is sent and no secret is read. The handler runs in the process the sender
starts (`metrics_book.handlers.child`), and each call passes the check the sender makes,
so a test proves the code that runs. Only the answers are made up.
"""

import json
import os
import signal
import subprocess
import sys
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from difflib import get_close_matches
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

from metrics_book.handlers.host import (
    CallUnansweredError,
    HandlerCall,
    HandlerEnding,
    Reply,
    run_handler,
)
from metrics_book.handlers.protocol import Channel
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, as_refusal, parse_yaml, validate
from metrics_book.project.action_handlers import tests_path
from metrics_book.project.action_kinds import DeclaredAction, load_declared_action
from metrics_book.project.action_questions import for_everyone
from metrics_book.project.action_result import read_values
from metrics_book.project.connection_tests import printable
from metrics_book.project.syncs import safe_input
from metrics_book.project.writes import WriteDefinition, read_writes

# Every answer is there at once, so a handler that takes this long hangs.
TEST_SECONDS = 20
_MISSING = object()

EXAMPLE = """\
- name: a new product
  fields: {title: Red mug}
  responses:
    - {operation: create_product, status: 201, json: {id: p1}}
  expect:
    requests:
      - {operation: create_product, json: {title: Red mug}}
    result: {}
"""


@dataclass(frozen=True)
class ActionTest:
    name: str
    requests: tuple[dict[str, Any], ...]
    # How the handler ended: `result`, `fail`, or `status` with what went wrong.
    ended: dict[str, Any]
    # How the run would end for the person: `done`, `failed` or `unknown`. A sentence
    # of `fail` stands beside either of the last two.
    status: str
    refusals: tuple[Refusal, ...]


def run_action_tests(root: Path, name: str) -> tuple[ActionTest, ...]:
    definition, declared = _action(root, name)
    relative = tests_path(name)
    path = safe_input(root, relative, optional=True)
    if not path.is_file():
        raise refuse(
            codes.ACTIONS_TEST_MISSING,
            f"{name} has no test",
            field=relative,
            value="missing",
            suggestion=f"Write {relative}, such as:\n{EXAMPLE}",
        )
    try:
        cases = parse_yaml(relative, path.read_text())
        validate(relative, cases, "action_test")
    except ProjectError as error:
        raise as_refusal(
            error, relative, code=codes.ACTIONS_TEST_INVALID, exit_code=1
        ) from error
    return tuple(
        _run(definition, declared, case, f"{relative}:{printable(case['name'])}")
        for case in cases
    )


def _invalid(field: str, value: str, rule: str, suggestion: str) -> RefusalError:
    return refuse(
        codes.ACTIONS_TEST_INVALID,
        rule,
        field=field,
        value=value,
        suggestion=suggestion,
    )


def _action(root: Path, name: str) -> tuple[WriteDefinition, DeclaredAction]:
    found = {each.name: each for each in read_writes(root, "actions")}
    if name not in found:
        near = get_close_matches(name, found, n=1, cutoff=0)
        raise refuse(
            codes.ACTIONS_UNKNOWN,
            f"No action is named {name}",
            field="name",
            value=name,
            suggestion=near[0] if near else "Add actions/<name>.yml.",
        )
    where = f"actions/{name}.yml"
    if "handler" not in (found[name].document or {}).get("target", {}):
        raise _invalid(
            f"{where}:target",
            "no handler",
            "mb actions test runs an action's handler",
            "For an action with an operation, mb connections test shows its request.",
        )
    try:
        return found[name], load_declared_action(root, name)
    except (ValueError, ProjectError) as error:
        raise _invalid(
            where,
            str(error),
            "The action, its handler and its connections pass mb check",
            "Run mb check, and correct what it names.",
        ) from error


@contextmanager
def handler_process() -> Iterator[Channel]:
    """The handler's process on this machine, with an empty environment."""
    process = subprocess.Popen(
        [sys.executable, "-I", "-m", "metrics_book.handlers.child"],
        env={},
        cwd="/",
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    assert process.stdin is not None and process.stdout is not None
    try:
        yield Channel(process.stdout.fileno(), process.stdin.fileno())
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            process.kill()
        process.stdout.close()
        with suppress(BrokenPipeError):
            process.stdin.close()
        process.wait()


def _run(
    definition: WriteDefinition,
    declared: DeclaredAction,
    case: Mapping[str, Any],
    where: str,
) -> ActionTest:
    _check_input(definition, declared, case, where)

    def full(name: str) -> str:
        return name if "." in name else f"{declared.connections[0]}.{name}"

    waiting = [
        {**each, "operation": full(each["operation"])}
        for each in case.get("responses", [])
    ]
    calls: list[HandlerCall] = []
    stray: list[Refusal] = []

    def send(call: HandlerCall, _: float) -> Reply:
        calls.append(call)
        following = waiting[0]["operation"] if waiting else "missing"
        if following != call.name:
            stray.append(
                _failed(
                    f"{where}.responses",
                    following,
                    f"The handler called {call.name} next",
                    f"Add the answer to {call.name} there, or correct the handler.",
                )
            )
            raise CallUnansweredError("sender_failed", began=False)
        answer = waiting.pop(0)
        if 300 <= answer.get("status", 200) < 400:
            # The sender follows no redirect and gives the handler no answer.
            raise CallUnansweredError("destination_refused", began=True)
        body = answer.get("text", "")
        if "json" in answer:
            body = json.dumps(answer["json"], ensure_ascii=False)
        return Reply(answer.get("status", 200), body)

    person = case.get("person", {})
    # `everyone` is no role, so somebody it lets in may hold none that the file names.
    named = [] if for_everyone(definition.document) else definition.document["roles"]
    with handler_process() as channel:
        ending = run_handler(
            channel,
            declared,
            {
                "id": "test-1",
                "entity_key": case.get("entity_key"),
                "fields": case.get("fields", {}),
                "person": {
                    "id": person.get("id", "person-1"),
                    "email": person.get("email"),
                    "roles": person.get("roles", named),
                },
            },
            send=send,
            finish=lambda values: read_values(
                declared.result,
                values,
                {declared.operation(*pair).origin for pair in declared.uses},
                (),
            ),
            deadline=time.monotonic() + TEST_SECONDS + declared.limits.call_seconds,
        )
    sent = tuple(_shown(call) for call in calls)
    ended = _ended(ending)
    expect = case["expect"]
    refusals = [
        *stray,
        *(
            _failed(
                f"{where}.responses",
                each["operation"],
                "The handler calls every operation that has an answer here",
                "Remove the answer, or correct the handler.",
            )
            for each in (waiting if ending.status == "done" else [])
        ),
        *_request_differences(
            [
                {**each, "operation": full(each["operation"])}
                for each in expect.get("requests", [])
            ],
            sent,
            [call.operation.reads for call in calls],
            where,
        ),
        *([] if stray else _ending_differences(expect, ended, where)),
    ]
    return ActionTest(
        printable(case["name"]), sent, ended, ending.status, tuple(refusals)
    )


def _check_input(
    definition: WriteDefinition,
    declared: DeclaredAction,
    case: Mapping[str, Any],
    where: str,
) -> None:
    if declared.from_nothing == ("entity_key" in case):
        raise _invalid(
            f"{where}.entity_key",
            case.get("entity_key", "missing"),
            f"{definition.name} starts from no row"
            if declared.from_nothing
            else f"{definition.name} starts from a row",
            "Remove entity_key." if declared.from_nothing else 'entity_key: "1001"',
        )
    fields = {each["name"]: each for each in definition.document["fields"]}
    given = case.get("fields", {})
    needed = {name for name, each in fields.items() if each.get("required")}
    if wrong := sorted((given.keys() - fields) | (needed - given.keys())):
        raise _invalid(
            f"{where}.fields",
            wrong[0],
            "A test gives the action's own fields, and every required one",
            f"Remove {wrong[0]}." if wrong[0] in given else f"Add {wrong[0]}.",
        )


def _shown(call: HandlerCall) -> dict[str, Any]:
    shown: dict[str, Any] = {"operation": call.name}
    if call.path:
        shown["path"] = call.path
    if call.query:
        shown["query"] = _named(call.query)
    if call.content == "json":
        shown["json"] = json.loads(call.body)
    elif call.content == "form":
        text = call.body.decode()
        shown["form"] = {
            name: values[0] if len(values) == 1 else values
            for name, values in parse_qs(text, keep_blank_values=True).items()
        }
    return shown


def _named(pairs: tuple[tuple[str, str], ...]) -> dict[str, Any]:
    named: dict[str, Any] = {}
    for name, value in pairs:
        if name not in named:
            named[name] = value
        elif isinstance(named[name], list):
            named[name].append(value)
        else:
            named[name] = [named[name], value]
    return named


def _ended(ending: HandlerEnding) -> dict[str, Any]:
    if ending.status == "done":
        return {"result": dict(ending.result or {})}
    if ending.message is not None:
        return {"fail": ending.message}
    # `unknown`: a call that writes was made, so the person is told to go and look.
    said = {
        "status": ending.status,
        "cause": ending.cause,
        "at": ending.error,
        "detail": ending.detail,
    }
    return {name: value for name, value in said.items() if value}


def _failed(field: str, value: object, rule: str, suggestion: str) -> Refusal:
    return Refusal(codes.ACTIONS_TEST_FAILED, field, str(value), rule, suggestion)


def _request_differences(
    wanted: list[dict[str, Any]],
    sent: tuple[dict[str, Any], ...],
    reads: list[bool],
    where: str,
) -> Iterator[Refusal]:
    """The listed calls in their order. One that only reads may be left out; one that
    writes may not, or the test would hide it."""
    left = list(wanted)
    for number, (request, only_reads) in enumerate(zip(sent, reads, strict=True)):
        field = f"{where}.expect.requests"
        if not left or left[0]["operation"] != request["operation"]:
            if not only_reads:
                yield _failed(
                    field,
                    json.dumps(request, ensure_ascii=False)[:1000],
                    f"The test names every call that writes, and call {number + 1} "
                    f"is {request['operation']}",
                    "Add it to expect.requests if it is right.",
                )
            continue
        expected = left.pop(0)
        for part in ("path", "query", "json", "form"):
            actual = request.get(part, _MISSING)
            if part in ("path", "query") and part in expected:
                same = actual is not _MISSING and _texts(expected[part]) == _texts(
                    actual
                )
            else:
                same = expected.get(part, _MISSING) == actual
            if not same:
                yield _failed(
                    f"{field}[{len(wanted) - len(left) - 1}].{part}",
                    "missing"
                    if actual is _MISSING
                    else json.dumps(actual, ensure_ascii=False)[:1000],
                    f"The test expects {json.dumps(expected[part])[:1000]}"
                    if part in expected
                    else "The test does not expect this",
                    "Correct the handler. If the call is right, copy it from "
                    "requests in the answer to --json.",
                )
    for expected in left:
        yield _failed(
            f"{where}.expect.requests",
            expected["operation"],
            "The handler makes every call the test lists, in this order",
            "Correct the handler, or remove the call from the test.",
        )


def _texts(named: Mapping[str, Any]) -> dict[str, Any]:
    """An address holds text, so 7 and "7" are one there."""

    def text(value: Any) -> Any:
        if isinstance(value, list):
            return [text(each) for each in value]
        return ("true" if value else "false") if isinstance(value, bool) else str(value)

    return {name: text(value) for name, value in named.items()}


def _ending_differences(
    expect: Mapping[str, Any], ended: Mapping[str, Any], where: str
) -> Iterator[Refusal]:
    kind = "result" if "result" in expect else "fail"
    if kind not in ended:
        yield _failed(
            f"{where}.expect.{kind}",
            json.dumps(ended, ensure_ascii=False),
            f"The test expects the handler to end with {kind}",
            "Correct the handler. at names its line."
            if "at" in ended
            else "Name the status it reckons with, as in call(..., expect=[409]), or "
            "end with action.fail."
            if ended.get("cause") == "refusal_unnamed"
            else "Correct the handler, or what the test expects.",
        )
        return
    wanted, actual = expect[kind], ended[kind]
    if kind == "result":
        # A declared value the handler left out is null, and the test may leave it out.
        wanted = {name: value for name, value in wanted.items() if value is not None}
        actual = {name: value for name, value in actual.items() if value is not None}
    if wanted != actual:
        yield _failed(
            f"{where}.expect.{kind}",
            json.dumps(actual, ensure_ascii=False),
            f"The test expects {json.dumps(wanted, ensure_ascii=False, default=str)}",
            "Correct the handler, or what the test expects.",
        )
