"""Run an action's tests: what it sends, against the answers its author wrote down.

Nothing is sent and no secret is read. A handler runs in the process the sender
starts (`metrics_book.handlers.child`), and each call passes the check the sender makes,
so a test proves the code that runs. Only the answers are made up. Who may run it is
the api's to decide, and `metrics_book.checks.action_decisions` asks that.
"""

import json
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass, replace
from decimal import Decimal
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qs

from metrics_book.handlers.answer_text import without_credentials
from metrics_book.handlers.host import (
    FIRST_RUN,
    CallUnansweredError,
    Earlier,
    HandlerCall,
    HandlerEnding,
    Kept,
    Reply,
    Waiting,
    continued,
    is_refusal,
    run_handler,
)
from metrics_book.handlers.protocol import Channel
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, as_refusal, parse_yaml, validate
from metrics_book.project.action_handlers import tests_path
from metrics_book.project.action_kinds import DeclaredAction, load_declared_action
from metrics_book.project.action_questions import for_everyone
from metrics_book.project.action_result import (
    MAX_ANSWER_BYTES,
    MAX_HANDLER_ANSWER_BYTES,
    ResultTooLargeError,
    read_result,
    read_values,
)
from metrics_book.project.connection_tests import printable
from metrics_book.project.syncs import safe_input
from metrics_book.project.writes import WriteDefinition, read_writes
from metrics_book.secrets.redact import written_redactor

PEOPLE = "tests/people.yml"
# Every answer is there at once, so a handler that takes this long hangs.
TEST_SECONDS = 20
# With more wakes than this, only the first and last call of an operation get faults.
_ALL_CALLS_WAKES = 5
# What a test may say happened while the action waited, as the person is told of it.
_MEANWHILE = {
    "access_lost": "The person no longer has access",
    "paused": "What it calls was paused",
    "action_changed": "The action changed while it waited",
}
# No service has it: it stands for a secret one hands back in its answer.
MADE_UP_SECRET = "made-up-credential-5d1f0b7e"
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
    # How the action ended: `result`, `fail`, or `status` with what went wrong.
    ended: dict[str, Any]
    # How the run would end for the person: `done`, `failed` or `unknown`. A sentence
    # of `fail` stands beside either of the last two. None where nothing is run.
    status: str | None
    refusals: tuple[Refusal, ...]
    # False for a press that is refused, so nothing of it is ever run.
    ran: bool = True
    # Each step the handler named, in its order, a loop's as often as it named it.
    steps: tuple[str, ...] = ()
    # The seconds of each `action.again`, over all runs.
    waits: tuple[int, ...] = ()


def read_tests(root: Path, name: str) -> list[dict[str, Any]]:
    """The action's tests as written, held to their schema."""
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
        cases: list[dict[str, Any]] = parse_yaml(relative, path.read_text())
        validate(relative, cases, "action_test")
    except ProjectError as error:
        raise as_refusal(
            error, relative, code=codes.ACTIONS_TEST_INVALID, exit_code=1
        ) from error
    for case in cases:
        if case["expect"].get("outcome") == "refused" and "who" not in case:
            raise _invalid(
                f"{place_of(name, case)}.who",
                "missing",
                "A refused test says who is refused",
                f"Add who: with a name from {PEOPLE}.",
            )
        if "who" in case and "person" in case:
            raise _invalid(
                f"{place_of(name, case)}.person",
                case["who"],
                f"A test with who: has its person in {PEOPLE}",
                "Remove person.",
            )
    return cases


def place_of(action: str, case: Mapping[str, Any]) -> str:
    """The file and the name of a test, as a refusal says where it is."""
    return f"{tests_path(action)}:{printable(case['name'])}"


def read_people(root: Path) -> dict[str, dict[str, Any]]:
    """The people of the project's tests, by name; none without the file."""
    path = safe_input(root, PEOPLE, optional=True)
    if not path.is_file():
        return {}
    try:
        people: dict[str, dict[str, Any]] = parse_yaml(PEOPLE, path.read_text())
        validate(PEOPLE, people, "people")
    except ProjectError as error:
        raise as_refusal(
            error, PEOPLE, code=codes.ACTIONS_TEST_INVALID, exit_code=1
        ) from error
    return people


def unknown_name(field: str, name: str, known: Iterable[str], what: str) -> Refusal:
    """A name of a test that no project file has. Cerbos refuses what it is not told,
    so the test would pass as a refusal for the wrong reason."""
    near = get_close_matches(name, sorted(known), n=1, cutoff=0)
    return Refusal(
        codes.SCENARIOS_UNKNOWN_NAME,
        field,
        name,
        what,
        near[0] if near else "Remove it: there is none.",
    )


def unknown_fields(
    action: str, fields: Iterable[str], case: Mapping[str, Any]
) -> list[Refusal]:
    return [
        unknown_name(
            f"{place_of(action, case)}.fields",
            name,
            fields,
            f"A test gives the fields of {action}",
        )
        for name in case.get("fields", {})
        if name not in fields
    ]


def person_of(
    people: Mapping[str, dict[str, Any]], action: str, case: Mapping[str, Any]
) -> dict[str, Any]:
    """Who presses in this test: one of the project's people, or what it says itself."""
    if "who" not in case:
        return dict(case.get("person", {}))
    if (who := case["who"]) not in people:
        field = f"{place_of(action, case)}.who"
        raise RefusalError(
            [unknown_name(field, who, people, f"who: is a person in {PEOPLE}")],
            exit_code=1,
        )
    return {"id": who, **people[who]}


def key_of(case: Mapping[str, Any]) -> str | None:
    """The key of the row a test starts from."""
    key = case.get("entity_key", case.get("row", {}).get("key"))
    return None if key is None else str(key)


def leaving_row(declared: DeclaredAction, case: Mapping[str, Any]) -> dict[str, Any]:
    """What the handler is given of the row, as the api hands it on: a number is its
    exact decimal text, and an empty value is None."""
    given = case.get("row", {})
    return {
        column: _handed_on(given[name])
        for column in declared.from_row
        if (name := column.rpartition(".")[2]) in given
    }


def _handed_on(value: Any) -> Any:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return value
    return format(Decimal(str(value)), "f")


def ends_done(case: Mapping[str, Any]) -> bool:
    expect = case["expect"]
    return expect.get("outcome") == "done" or (
        "outcome" not in expect and "result" in expect
    )


def run_action_tests(
    root: Path, name: str, *, unwritten: bool = False
) -> tuple[ActionTest, ...]:
    """What the action sends and how it ends, for each test that is not refused.

    `unwritten` adds what is known without being asked: each call of a test that ends
    done, with its answer lost, with an error and with nonsense."""
    definition, declared = _action(root, name)
    cases = read_tests(root, name)
    people = read_people(root) if any("who" in case for case in cases) else {}
    # Beside each test, how each Continue it names went.
    found = []
    after: list[ActionTest] = []
    for case in cases:
        if case["expect"].get("outcome") == "refused":
            asked = {"not_run": "mb check asks whether it is refused"}
            found.append(
                ActionTest(printable(case["name"]), (), asked, None, (), False)
            )
            continue
        person = person_of(people, name, case)
        first, *more = _run(definition, declared, case, place_of(name, case), person)
        found.append(first)
        after += more
    if unwritten and declared.handler is not None:
        # Where a test itself fails, what is made from it says nothing new.
        for case, test in zip(cases, tuple(found), strict=True):
            if ends_done(case) and not test.refusals:
                person = person_of(people, name, case)
                where = place_of(name, case)
                after += _unwritten(definition, declared, case, where, person)
                break
    return (*found, *after)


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
    if "records" in (found[name].document or {}).get("target", {}):
        raise _invalid(
            f"{where}:target",
            "records",
            "mb actions test runs what an action sends, and this one writes a record",
            "mb check asks who may run it.",
        )
    try:
        # A file test reads connections as the files have them.
        declared = load_declared_action(root, name)
        return found[name], replace(declared, connection_environ={})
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


@dataclass
class _Played:
    """One run of an action against made-up answers."""

    calls: list[HandlerCall]
    # What the answers did not foresee: the call made, and the answer that was next.
    stray: list[tuple[str, str]]
    waiting: list[dict[str, Any]]
    ending: HandlerEnding
    steps: tuple[str, ...] = ()
    waits: tuple[int, ...] = ()
    # The answers nobody asked for, of each run that ended with a wait.
    unused: tuple[dict[str, Any], ...] = ()
    # The wakes that the test names and the handler never came to.
    unwoken: int = 0
    # What it kept for each next run, for what no state may hold.
    states: tuple[str, ...] = ()

    @property
    def sent(self) -> tuple[dict[str, Any], ...]:
        return tuple(_shown(call) for call in self.calls)


@dataclass(frozen=True)
class _From:
    """The run that a person continued: what it kept, and where this one begins."""

    kept: Kept
    earlier: Earlier
    number: int


# What takes the place of one answer: the call's number, and a reply or None for lost.
type _Instead = tuple[int, Reply | None]


def _full(declared: DeclaredAction, name: str) -> str:
    return name if "." in name else f"{declared.connections[0]}.{name}"


def _play(
    definition: WriteDefinition,
    declared: DeclaredAction,
    case: Mapping[str, Any],
    person: Mapping[str, Any],
    instead: _Instead | None = None,
    secrets: tuple[str, ...] = (),
    begins: _From | None = None,
) -> _Played:
    waiting = _answers(declared, case)
    calls: list[HandlerCall] = []
    stray: list[tuple[str, str]] = []
    clean = written_redactor(secrets)

    def send(call: HandlerCall, _: float) -> Reply:
        calls.append(call)
        following = waiting[0]["operation"] if waiting else "missing"
        if following != call.name:
            stray.append((call.name, following))
            raise CallUnansweredError("sender_failed", began=False)
        answer = waiting.pop(0)
        if instead is not None and instead[0] == len(calls) - 1:
            reply = instead[1]
        elif "no_answer" in answer:
            reply = None
        else:
            body = answer.get("text", "")
            if "json" in answer:
                body = json.dumps(answer["json"], ensure_ascii=False)
            reply = Reply(answer.get("status", 200), body)
        if reply is None:
            raise CallUnansweredError("destination_unavailable", began=True)
        # A handler gets no answer over its limit. Without one, _one_call holds the
        # sender's smaller limit.
        size = len((reply.body or "").encode())
        if declared.handler is not None and size > MAX_HANDLER_ANSWER_BYTES:
            raise CallUnansweredError("response_too_large", began=True)
        if 300 <= reply.status < 400:
            # The sender follows no redirect and gives the handler no answer.
            raise CallUnansweredError("destination_refused", began=True)
        if not secrets:
            return reply
        # As the sender hands an answer on, in handler_lane.py.
        return replace(
            reply, body=without_credentials((reply.body or "").encode(), clean)
        )

    if declared.handler is None:
        ended = _one_call(declared, case, send)
        return _Played(calls, stray, waiting, ended, unwoken=len(case.get("wakes", ())))
    # `everyone` is no role, so somebody it lets in may hold none that the file names.
    holds = [] if for_everyone(definition.document) else definition.document["roles"]
    steps: list[int] = []
    action = {
        "id": f"test-{1 if begins is None else begins.number}",
        "chain_id": "test-1",
        "entity_key": key_of(case),
        "fields": case.get("fields", {}),
        "row": leaving_row(declared, case),
        "person": {
            "id": person.get("id", "person-1"),
            "email": person.get("email"),
            "roles": person.get("roles", holds),
        },
    }

    def run(state: str, earlier: Earlier, waited: Callable[[Waiting], bool]) -> Any:
        with handler_process() as channel:
            return run_handler(
                channel,
                declared,
                {**action, "state": json.loads(state)},
                send=send,
                finish=lambda values: read_values(
                    declared.result,
                    values,
                    {declared.operation(*pair).origin for pair in declared.uses},
                    secrets,
                ),
                deadline=time.monotonic() + TEST_SECONDS + declared.limits.call_seconds,
                clean=clean,
                stepped=steps.append,
                earlier=earlier,
                waited=waited,
            )

    chain = _Chain(declared)
    wakes = list(case.get("wakes", ()))
    unused: list[dict[str, Any]] = []
    ending: HandlerEnding = (
        run("{}", FIRST_RUN, chain.waited)
        if begins is None
        else run(begins.kept.state, begins.earlier, chain.waited)
    )
    # Without a wake in the test nobody says what comes back, so it ends there.
    while ending.status == "waiting" and wakes:
        unused += waiting
        wake = wakes.pop(0)
        waiting[:] = _answers(declared, wake)
        stopped = chain.woken(wake)
        left = chain.asked[-1]
        ending = stopped or run(
            left.state,
            Earlier(left.calls, left.spent, left.wrote, len(steps)),
            chain.waited,
        )
    return _Played(
        calls,
        stray,
        waiting,
        ending,
        tuple(declared.steps[step - 1] for step in steps),
        tuple(asked.after for asked in chain.asked),
        tuple(unused),
        len(wakes),
        tuple(asked.state for asked in chain.asked),
    )


def _answers(
    declared: DeclaredAction, given: Mapping[str, Any]
) -> list[dict[str, Any]]:
    return [
        {**each, "operation": _full(declared, each["operation"])}
        for each in given.get("responses", ())
    ]


class _Chain:
    """The waits of one test, on a clock of its own: nobody sleeps. It says no to a wait
    where the database does (action_send_wait), by the action's own `waits`."""

    def __init__(self, declared: DeclaredAction) -> None:
        self.asked: list[Waiting] = []
        self._waits = declared.waits
        self._now = 0

    def waited(self, asked: Waiting) -> bool:
        if (
            self._waits is None
            or len(self.asked) >= self._waits.wakes
            or self._now + asked.after >= self._waits.total_seconds
        ):
            return False
        self.asked.append(asked)
        return True

    def woken(self, wake: Mapping[str, Any]) -> HandlerEnding | None:
        """How the send ends at this wake, or None where the handler runs again."""
        assert self._waits is not None
        left = self.asked[-1]
        self._now += left.after + wake.get("late_seconds", 0)
        # As the api tells it: what an earlier run may have done is never nothing.
        status: Literal["failed", "unknown"] = "unknown" if left.wrote else "failed"
        if self._now >= self._waits.total_seconds:
            return HandlerEnding(status, "wait_over", "wait_over", calls=left.calls)
        if "meanwhile" not in wake:
            return None
        why = _MEANWHILE[wake["meanwhile"]]
        return HandlerEnding(status, detail=why, calls=left.calls)


def _one_call(
    declared: DeclaredAction,
    case: Mapping[str, Any],
    send: Callable[[HandlerCall, float], Reply],
) -> HandlerEnding:
    """An action with one operation: the core writes its body, and the answer says how
    it ended, by the rules the sender has (action_lane.py)."""
    operation = declared.operation(*declared.uses[0])
    typed = {**case.get("fields", {}), "entity_key": key_of(case)}
    path = {name: typed.get(name) for name in operation.path_fields()}
    try:
        operation.target(path)
    except ValueError as error:
        return HandlerEnding(
            "failed", "call_refused", "request_refused", detail=str(error)
        )
    reads = declared.reads_only
    # What a call that may have written ends as: only a refusal says it did nothing.
    after: Literal["failed", "unknown"] = "failed" if reads else "unknown"
    try:
        reply = send(HandlerCall(operation, path, (), None, b""), 0)
    except CallUnansweredError as error:
        reason = "sender_failed" if error.began and not reads else error.reason
        return HandlerEnding(after, "call_unanswered", reason)
    if not 200 <= reply.status < 300:
        if is_refusal(reply.status):
            return HandlerEnding("failed", None, "destination_refused")
        reason = "destination_refused" if reads else "sender_failed"
        return HandlerEnding(after, None, reason)
    if len((reply.body or "").encode()) > MAX_ANSWER_BYTES:
        reason = "response_too_large" if reads else "sender_failed"
        return HandlerEnding(after, None, reason)
    said = operation.verdict(reply.body)
    if said == "refused":
        return HandlerEnding("failed", None, "destination_refused")
    if said == "unclear":
        return HandlerEnding(after, None, "sender_failed")
    if not declared.result:
        return HandlerEnding("done")
    try:
        table = read_result(declared.result[0], (reply.body or "").encode(), ())
    except ResultTooLargeError as error:
        reason = "response_too_large" if reads else "sender_failed"
        return HandlerEnding(after, "result_refused", reason, detail=str(error))
    except ValueError as error:
        return HandlerEnding(
            after, "result_refused", "sender_failed", detail=str(error)
        )
    return HandlerEnding("done", result=table)


def _run(
    definition: WriteDefinition,
    declared: DeclaredAction,
    case: Mapping[str, Any],
    where: str,
    person: Mapping[str, Any],
) -> Iterator[ActionTest]:
    """How the test went, and after it each run that `continues` names."""
    _check_input(definition, declared, case, where)
    case = _in_option_order(definition, case)
    played = _play(definition, declared, case, person)
    yield _went(declared, case, where, played)
    for number, more in enumerate(case.get("continues", ())):
        place = f"{where}.continues.{number}"
        name = f"{case['name']}, continued" + (f" {number + 1}" if number else "")
        ending = played.ending
        if ending.kept is None:
            why = ending.detail or "it did not end with action.fail(..., resume=True)"
            yield ActionTest(
                printable(name),
                (),
                {"not_run": why},
                None,
                (
                    _failed(
                        place,
                        why,
                        "A test continues only a run that stopped where it can go on",
                        "Correct the handler, the answers of the run before, or remove "
                        "it.",
                    ),
                ),
            )
            return
        # The same action, row and values. Only what the row holds may have changed.
        again = {
            **{key: each for key, each in case.items() if key != "continues"},
            "responses": [],
            "wakes": [],
            **more,
            "name": name,
            **(
                {"row": {**case.get("row", {}), **more["row"]}} if "row" in more else {}
            ),
        }
        _check_input(definition, declared, again, place)
        begins = _From(
            ending.kept, continued(ending.calls, ending.kept.wrote), number + 2
        )
        played = _play(definition, declared, again, person, begins=begins)
        yield _went(declared, again, place, played)


def _went(
    declared: DeclaredAction, case: Mapping[str, Any], where: str, played: _Played
) -> ActionTest:
    ending, sent = played.ending, played.sent
    ended = _ended(ending)
    expect = case["expect"]
    said = "handler" if declared.handler is not None else "action"
    refusals = [
        *(
            _failed(
                f"{where}.responses",
                following,
                f"The {said} called {called} next",
                f"Add the answer to {called} there, or correct the {said}.",
            )
            for called, following in played.stray
        ),
        *(
            _failed(
                f"{where}.responses",
                each["operation"],
                f"The {said} calls every operation that has an answer here",
                f"Remove the answer, or correct the {said}.",
            )
            for each in [
                *(() if played.stray else played.unused),
                *(played.waiting if ending.status == "done" else ()),
            ]
        ),
        *_wake_differences(played, where),
        *(
            _request_differences(
                [
                    {**each, "operation": _full(declared, each["operation"])}
                    for each in expect.get("requests", [])
                ],
                sent,
                [call.operation.reads for call in played.calls],
                where,
            )
            # A test of who may run it need not say what is sent.
            if "requests" in expect or "outcome" not in expect
            else []
        ),
        *(
            []
            if played.stray or ending.status == "waiting"
            else [
                *_step_differences(expect, played.steps, where),
                *_wait_differences(expect, played.waits, where),
                *_ending_differences(expect, ending, ended, where),
            ]
        ),
    ]
    return ActionTest(
        printable(case["name"]),
        sent,
        ended,
        ending.status,
        tuple(refusals),
        steps=played.steps,
        waits=played.waits,
    )


def _unwritten(
    definition: WriteDefinition,
    declared: DeclaredAction,
    case: Mapping[str, Any],
    where: str,
    person: Mapping[str, Any],
) -> Iterator[ActionTest]:
    """What every handler is held to, made from one test that ends done: each call in
    turn gets no answer, an error or nonsense, and both hold a made-up secret."""
    calls = _play(definition, declared, case, person).calls
    lost: tuple[str, Reply | None] = ("no answer to", None)
    wrong: tuple[tuple[str, Reply | None], ...] = (
        ("an error from", Reply(500, json.dumps({"error": MADE_UP_SECRET}))),
        ("nonsense from", Reply(200, f"<p>{MADE_UP_SECRET}</p>")),
    )
    tried = list(enumerate(calls))
    if len(case.get("wakes", ())) > _ALL_CALLS_WAKES:
        # Each fault is every run again, so in a long wait not every call gets one.
        first: dict[str, int] = {}
        last: dict[str, int] = {}
        for number, call in tried:
            first.setdefault(call.name, number)
            last[call.name] = number
        picked = {*first.values(), *last.values()}
        tried = [each for each in tried if each[0] in picked]
    for number, call in tried:
        # A call that only reads may be lost, and nothing was written.
        writes = not (call.operation.reads or declared.reads_only)
        for what, reply in ((lost,) if writes else ()) + wrong:
            played = _play(
                definition, declared, case, person, (number, reply), (MADE_UP_SECRET,)
            )
            ended = _ended(played.ending)
            name = f"{what} call {number + 1}, {call.name}"
            yield ActionTest(
                name,
                played.sent,
                ended,
                played.ending.status,
                tuple(_unwritten_faults(played, ended, f"{where} ({name})", reply)),
                steps=played.steps,
                waits=played.waits,
            )


def _unwritten_faults(
    played: _Played, ended: Mapping[str, Any], where: str, reply: Reply | None
) -> Iterator[Refusal]:
    ending = played.ending
    kept = ending.kept and ending.kept.state
    held = [played.sent, ended, played.states, kept]
    if MADE_UP_SECRET in json.dumps(held, default=str):
        yield Refusal(
            codes.SCENARIOS_FAILED,
            where,
            "the secret",
            "A secret in a service's answer is nowhere in what the action sends, keeps "
            "or gives back",
            "This is a mistake of the core. Report it with this test.",
        )
    if reply is None and ending.status != "unknown":
        yield Refusal(
            codes.SCENARIOS_FAILED,
            where,
            ending.status,
            "A call that writes and gets no answer ends as unknown, never as an "
            "invitation to try again",
            "This is a mistake of the core. Report it with this test.",
        )
    elif (
        reply is not None
        and reply.status >= 500
        and ending.cause == "handler_error"
        # A call the test foresaw no answer to is not the handler's own mistake.
        and not played.stray
    ):
        yield Refusal(
            codes.SCENARIOS_FAILED,
            where,
            ending.error or "handler_error",
            "The handler stops with a mistake of its own where the service answers "
            "with an error, so the person gets no sentence that says what happened",
            "Ask .ok before .json, and end with action.fail(...).",
        )


def _check_input(
    definition: WriteDefinition,
    declared: DeclaredAction,
    case: Mapping[str, Any],
    where: str,
) -> None:
    answers = [("responses", each) for each in case.get("responses", [])] + [
        (f"wakes.{number}.responses", each)
        for number, wake in enumerate(case.get("wakes", []))
        for each in wake.get("responses", [])
    ]
    for index, (part, answer) in enumerate(answers):
        key = "json" if "json" in answer else "text"
        said = json.dumps(answer.get(key, ""), ensure_ascii=False)
        try:
            said.encode()
        except UnicodeEncodeError:
            raise _invalid(
                f"{where}.{part}.{index}.{key}",
                key,
                "An answer is text that UTF-8 can hold, and this one has half of a "
                "character",
                "Write the character itself, not the two halves of its \\u escape.",
            ) from None
    if declared.from_nothing == (key_of(case) is not None):
        key = "row.key" if "who" in case else "entity_key"
        raise _invalid(
            f"{where}.{key}",
            key_of(case) or "missing",
            f"{definition.name} starts from no row"
            if declared.from_nothing
            else f"{definition.name} starts from a row",
            f"Remove {key}."
            if declared.from_nothing
            else 'row: {key: "1001"}'
            if "who" in case
            else 'entity_key: "1001"',
        )
    # `key` names the row, and may also be a column of it under from_row.
    row = set(case.get("row", {}))
    asked = {name.rpartition(".")[2] for name in declared.from_row}
    if absent := sorted(asked - row):
        raise _invalid(
            f"{where}.row.{absent[0]}",
            "missing",
            "A test gives every column under from_row, as the api reads the row",
            f"Add {absent[0]} under row, or {absent[0]}: null for one that is empty.",
        )
    # Of a test with who:, mb check asks this of the row's own model.
    decided = {
        name.rpartition(".")[2]
        for name in definition.document.get("decide_on", {}).get("row", ())
    }
    if "who" not in case and (stray := sorted(row - asked - decided - {"key"})):
        raise _invalid(
            f"{where}.row.{stray[0]}",
            stray[0],
            "A test's row has key and the columns the action reads",
            f"Remove {stray[0]}, or list it under from_row.",
        )
    if declared.handler is None and any(
        each.keys() - {"operation", "path"}
        for each in case["expect"].get("requests", [])
    ):
        raise _invalid(
            f"{where}.expect.requests",
            "a body or a query",
            "Without a handler the core writes the body itself: the action, the row's "
            "key and the fields",
            "Give operation and path alone. mb connections test shows the request.",
        )
    fields = {each["name"]: each for each in definition.document["fields"]}
    given = case.get("fields", {})
    if "who" in case and (unknown := unknown_fields(definition.name, fields, case)):
        raise RefusalError(unknown, exit_code=1)
    for name, value in given.items():
        of_list = fields.get(name, {}).get("type") == "list"
        if name in fields and of_list != isinstance(value, list):
            raise _invalid(
                f"{where}.fields.{name}",
                str(value),
                "A list field is given a list, and no other field is",
                f"{name}: [a, b]" if of_list else f"Give {name} one value.",
            )
    needed = {name for name, each in fields.items() if each.get("required")}
    if wrong := sorted((given.keys() - fields) | (needed - given.keys())):
        raise _invalid(
            f"{where}.fields",
            wrong[0],
            "A test gives the action's own fields, and every required one",
            f"Remove {wrong[0]}." if wrong[0] in given else f"Add {wrong[0]}.",
        )


def _in_option_order(
    definition: WriteDefinition, case: Mapping[str, Any]
) -> Mapping[str, Any]:
    """The case with each list in the order of its options, as the api sends it."""
    ordered = dict(case.get("fields", {}))
    for field in definition.document["fields"]:
        given = ordered.get(field["name"])
        if field["type"] != "list" or "options" not in field:
            continue
        options = field["options"]
        if isinstance(given, list) and set(given) <= set(options):
            ordered[field["name"]] = sorted(given, key=options.index)
    return {**case, "fields": ordered} if "fields" in case else case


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
        return {
            "fail": ending.message,
            **({"can_continue": True} if ending.kept is not None else {}),
            # Its handler asked for that, and the run was not one to go on from.
            **({"not_continued": ending.detail} if ending.detail else {}),
        }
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


def _step_differences(
    expect: Mapping[str, Any], steps: tuple[str, ...], where: str
) -> Iterator[Refusal]:
    """The steps the handler named, all of them and in its order."""
    if "steps" in expect and expect["steps"] != list(steps):
        wanted = json.dumps(expect["steps"], ensure_ascii=False)[:1000]
        yield _failed(
            f"{where}.expect.steps",
            json.dumps(steps, ensure_ascii=False)[:1000],
            f"The test expects {wanted}",
            "Correct the handler, or what the test expects. A step named in a loop is "
            "listed each time.",
        )


def _wake_differences(played: _Played, where: str) -> Iterator[Refusal]:
    """A test names every wake, and no more than there are."""
    if played.ending.status == "waiting":
        yield _failed(
            f"{where}.wakes",
            "missing",
            f"The handler asks to be run again in {played.waits[-1]} seconds, and the "
            "test does not say what comes back then",
            "Add an entry under wakes: {responses: [...]}, or {meanwhile: paused}.",
        )
    elif played.unwoken and not played.stray:
        yield _failed(
            f"{where}.wakes",
            played.unwoken,
            "The test names as many wakes as the handler asks for, which is "
            f"{len(played.waits)}",
            "Remove the wakes it does not come to, or correct the handler.",
        )


def _wait_differences(
    expect: Mapping[str, Any], waits: tuple[int, ...], where: str
) -> Iterator[Refusal]:
    if "waits" in expect and expect["waits"] != list(waits):
        yield _failed(
            f"{where}.expect.waits",
            json.dumps(waits),
            f"The test expects {json.dumps(expect['waits'])}",
            "Correct the handler, or what the test expects.",
        )


def _ending_differences(
    expect: Mapping[str, Any],
    ending: HandlerEnding,
    ended: Mapping[str, Any],
    where: str,
) -> Iterator[Refusal]:
    outcome = expect.get("outcome", ending.status)
    if outcome != ending.status:
        yield Refusal(
            codes.SCENARIOS_FAILED,
            f"{where}.expect.outcome",
            ending.status,
            f"The test expects {outcome}, and it ended as "
            + json.dumps(ended, ensure_ascii=False),
            "Correct the action, the made-up answers or what the test expects.",
        )
        return
    if "result" not in expect and "fail" not in expect:
        return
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
