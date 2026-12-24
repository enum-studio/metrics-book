"""Serve one handler: check each call it asks for, and say how the action ended.

`run_handler` trusts nothing that comes over the pipe. It makes no call itself: the
sender and `mb actions test` each give it a `send`. Whatever the handler does, it ends
within the action's own time and calls, in one of three ways: done, failed, or unknown
when something may have been written and nobody can say how the action stands. Or it
asks to be run again later, and then the action has not ended.
"""

import json
import time
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field, replace
from typing import Any, Literal
from urllib.parse import parse_qs

from metrics_book.handlers.protocol import (
    MAX_STATE_BYTES,
    NUL_REFUSED,
    Channel,
    HandlerGoneError,
    HandlerSilentError,
    ProtocolError,
    holds_nul,
)
from metrics_book.project.action_kinds import (
    DeclaredAction,
)
from metrics_book.project.action_result import ResultRefusedError, ResultTooLargeError
from metrics_book.project.connection_operations import ConnectionOperation, Verdict

MAX_MESSAGE_CHARACTERS = 500
# How often a run may say which step it is on, a loop included. The database holds the
# same bound (action_send_step).
MAX_STEPS_NAMED = 1000
# The record of a job, with the calls of every run before this one. The database holds
# the same bound (action_send_result_shape_check).
MAX_RECORD_BYTES = 524_288
# What stands in it beside the calls: a sentence of the handler, and where it stopped.
_RECORD_HEAD_BYTES = 8192
_CONTENT_TYPES = {
    "json": "application/json",
    "form": "application/x-www-form-urlencoded",
}

# The reasons the database knows (action_send_reason_check).
Reason = Literal[
    "request_refused",
    "destination_refused",
    "destination_unavailable",
    "response_too_large",
    "token_refused",
    "token_changes",
    "handler_failed",
    "sender_failed",
    "wait_over",
]
Cause = Literal[
    "handler_said_so",
    "handler_error",
    "handler_ended",
    "handler_timeout",
    "handler_protocol",
    "handler_unconfined",
    "call_refused",
    "call_limit",
    "call_unanswered",
    "step_limit",
    # Which step it is on could not be written down.
    "step_unkept",
    # It asked for one more look than the action's file allows.
    "wait_over",
    # What it kept for its next run could not be written down.
    "wait_unkept",
    "result_refused",
    # It ended with `done`, but every write was refused, and not all as it named.
    "refusal_unnamed",
]


class CallRefusedError(ValueError):
    """The handler asked for something no call may be. Nothing was sent."""


class CallUnansweredError(Exception):
    """A call that has no answer. `began`: it may have reached the service."""

    def __init__(self, reason: Reason, *, began: bool) -> None:
        super().__init__(reason)
        self.reason: Reason = reason
        self.began = began


@dataclass(frozen=True)
class HandlerCall:
    """One call as the handler asked for it, checked against the deployed files."""

    operation: ConnectionOperation
    path: dict[str, Any]
    query: tuple[tuple[str, str], ...]
    content: str | None
    body: bytes = field(repr=False)
    # The refusals the handler reckons with, each a 4xx.
    expect: frozenset[int] = frozenset()

    @property
    def name(self) -> str:
        return f"{self.operation.connection}.{self.operation.operation}"

    @property
    def content_type(self) -> str:
        return _CONTENT_TYPES[self.content or "json"]


@dataclass(frozen=True)
class Reply:
    status: int
    body: str | None = field(repr=False)
    # More than one where the sender made a read again with a new token.
    attempts: int = 1


@dataclass(frozen=True)
class CallRecord:
    """What is kept of a call: never its address, its body or its answer."""

    operation: str
    status: int | None
    ms: int
    # Not a read, by the connection's own word. The handler has no say in it.
    write: bool
    # It may have reached the service. False only where the sender knows that it
    # never left.
    started: bool = True
    # Refused with a status the handler named when it made the call.
    expected: bool = False
    # A 2xx whose body holds a refusal, or one nobody can read for a refusal. Both by
    # the connection's own `refused_at`, and judged here. Neither proves that a write of
    # a handler did nothing: it wrote the request, which may hold a second change.
    refused: bool = False
    unclear: bool = False


@dataclass(frozen=True)
class HandlerEnding:
    # `waiting`: it asked to be run again, and that is written down.
    status: Literal["done", "failed", "unknown", "waiting"]
    cause: Cause | None = None
    reason: Reason | None = None
    # A sentence of the handler's own, for the person.
    message: str | None = None
    # What it gave back with `done`. Beside another status it is only what the handler
    # said, never how the action stands.
    result: Mapping[str, Any] | None = None
    # Where the handler's code stopped, for whoever wrote it.
    error: str | None = None
    # The text of that error. It may hold a value, so only a test shows it.
    detail: str | None = field(default=None, repr=False)
    calls: tuple[CallRecord, ...] = ()
    # Set where the person may continue: what the handler keeps for that run.
    kept: "Kept | None" = None


@dataclass(frozen=True)
class Kept:
    """What a run that failed leaves for the one a person may continue with."""

    # JSON text of at most MAX_STATE_BYTES.
    state: str = field(repr=False)
    wrote: bool


@dataclass(frozen=True)
class Earlier:
    """What the runs before this one came to. An action's limits count over all of
    them, and one that may have written is never one that did nothing."""

    calls: tuple[CallRecord, ...] = ()
    # The calls that went out, the ones a sender made again included.
    spent: int = 0
    wrote: bool = False
    steps: int = 0


FIRST_RUN = Earlier()


@dataclass(frozen=True)
class Waiting:
    """A handler's wish to be run again, and what stands then."""

    after: int
    # JSON text of at most MAX_STATE_BYTES. It is for the next run alone.
    state: str = field(repr=False)
    calls: tuple[CallRecord, ...]
    spent: int
    wrote: bool


def continued(calls: tuple[CallRecord, ...], wrote: bool) -> Earlier:
    """What a run that a person continued starts from. Its calls count from zero, since
    it was allowed anew. The handler said where to go on from after each refusal, so
    none of them stands against how this run ends."""
    return Earlier(
        tuple(
            replace(call, expected=call.expected or is_refusal(call.status))
            for call in calls
        ),
        wrote=wrote,
    )


def _taken(call: CallRecord) -> bool:
    """A 2xx, with no refusal in it where the call writes."""
    answered = call.status is not None and 200 <= call.status < 300
    return answered and not (call.write and (call.refused or call.unclear))


def _not_continued(declared: DeclaredAction, calls: list[CallRecord]) -> str | None:
    """Why the person may not go on from here, whatever the handler asks, or None. The
    database holds the sender to what is said of the calls (action_send_goes_on)."""
    if declared.reads_only:
        return "it only reads, so it is asked again and not continued"
    for call in calls:
        # A service that did it may have answered with an error too, so only a 2xx with
        # no refusal in it and a 4xx say how a call stands.
        if not (_taken(call) or is_refusal(call.status)):
            return (
                f"{call.operation} answered {call.status}, so nobody "
                "can tell what was done, and it cannot be continued"
            )
    if not any(call.write and _taken(call) for call in calls):
        return "nothing was done yet, so it is started again and not continued"
    if _record_bytes(calls) + _next_run_bytes(declared) > MAX_RECORD_BYTES:
        return (
            f"the record of its {len(calls)} calls has no room left for the "
            f"{declared.limits.calls} that one more run may make, so it cannot be "
            "continued. Lower limits.calls in the action's file"
        )
    return None


def _record_bytes(calls: list[CallRecord]) -> int:
    return len(json.dumps([vars(each) for each in calls], ensure_ascii=False).encode())


def _next_run_bytes(declared: DeclaredAction) -> int:
    """The most that one more run adds: every call it may make, by its longest name."""
    name = max((".".join(pair) for pair in declared.uses), key=len, default="")
    # No call runs for longer than the action, an hour at most.
    longest = CallRecord(name, None, 3_600_000, False, False)
    return _RECORD_HEAD_BYTES + declared.limits.calls * _record_bytes([longest])


def is_refusal(status: object) -> bool:
    """A status that says the service did nothing. A 408 does not: it may have done it
    and answered too late."""
    return type(status) is int and 400 <= status < 500 and status != 408


def handler_call(declared: DeclaredAction, message: Mapping[str, Any]) -> HandlerCall:
    """The call, or a refusal. `DeclaredAction.operation` decides which may be made."""
    if message.keys() - {"expect"} != {
        "type",
        "operation",
        "path",
        "query",
        "content",
        "body",
    }:
        raise CallRefusedError("call_shape")
    expect = message.get("expect", [])
    if not isinstance(expect, list) or not all(map(is_refusal, expect)):
        raise CallRefusedError("call_expect")
    name, path, query = (message[key] for key in ("operation", "path", "query"))
    content, text = message["content"], message["body"]
    if (
        not isinstance(name, str)
        or not isinstance(path, dict)
        or not isinstance(query, dict)
        or content not in (None, *_CONTENT_TYPES)
        or isinstance(text, str) != (content is not None)
    ):
        raise CallRefusedError("call_shape")
    connection, dot, operation = name.partition(".")
    if not dot:
        if len(declared.connections) != 1:
            raise CallRefusedError("call_connection_unnamed")
        connection, operation = declared.connections[0], name
    found = declared.operation(connection, operation)
    if path.keys() != found.path_fields():
        raise CallRefusedError("call_path")
    # Refuses what could walk to another path, as it does for a typed field.
    found.target(path)
    pairs = []
    for key, value in query.items():
        for each in value if isinstance(value, list) else [value]:
            if not isinstance(each, (str, int, float)):
                raise CallRefusedError("call_query")
            text_of = str(each).lower() if isinstance(each, bool) else str(each)
            pairs.append((key, text_of))
    try:
        body = (text or "").encode()
    except UnicodeEncodeError:
        raise CallRefusedError("call_body") from None
    if content is not None and found.method in ("GET", "DELETE"):
        raise CallRefusedError("call_body")
    if len(body) > declared.limits.request_bytes:
        raise CallRefusedError("call_size")
    return HandlerCall(found, path, tuple(pairs), content, body, frozenset(expect))


def _carried(name: str, value: Any) -> Iterator[tuple[str, str]]:
    """Each value of a call with the name it stands under, however deep."""
    if isinstance(value, dict):
        for key, each in value.items():
            yield from _carried(str(key), each)
    elif isinstance(value, list):
        for each in value:
            yield from _carried(name, each)
    elif value is not None:
        yield name, str(value).lower() if isinstance(value, bool) else str(value)


def check_scope(
    declared: DeclaredAction, action: Mapping[str, Any], call: HandlerCall
) -> None:
    """Refuse another row's key in a path, and a call of a create or a read that
    leaves out what narrows it.

    A handler builds its requests itself, so no check of the files can tell. In a path,
    `{entity_key}` is the key of the action's row, as for an action without a handler.
    Each call of a create or a read carries every value typed in a field with `within`,
    or that key, under any name. Where it uses the field's own name, it holds that
    value and no other. What the service makes of it, and what a handler hides in other
    path fields, the query or the body, this cannot know.
    """
    if "entity_key" in call.path and (
        action["entity_key"] is None
        or str(call.path["entity_key"]) != str(action["entity_key"])
    ):
        raise CallRefusedError("call_scope")
    if declared.scope is None:
        return
    try:
        body = (
            json.loads(call.body)
            if call.content == "json"
            else parse_qs(call.body.decode(), keep_blank_values=True)
        )
        pairs = [*_carried("", call.path), *call.query, *_carried("", body)]
    except (ValueError, RecursionError):
        raise CallRefusedError("call_body") from None
    sent = {value for _, value in pairs}
    typed = {
        "entity_key": action["entity_key"],
        **{
            name: action["fields"].get(name) for each in declared.scope for name in each
        },
    }
    # A list holds several values, and a call is narrowed by any of them.
    held = {
        name: {str(each) for each in (value if isinstance(value, list) else [value])}
        for name, value in typed.items()
        if value not in (None, "", [])
    }
    if any(name in held and value not in held[name] for name, value in pairs):
        raise CallRefusedError("call_scope")
    within = bool(declared.scope) and all(
        any(held.get(name, set()) & sent for name in each) for each in declared.scope
    )
    if not within and not held.get("entity_key", set()) & sent:
        raise CallRefusedError("call_scope")


def run_handler(
    channel: Channel,
    declared: DeclaredAction,
    action: Mapping[str, Any],
    *,
    send: Callable[[HandlerCall, float], Reply],
    finish: Callable[[Any], Mapping[str, Any]],
    deadline: float,
    clean: Callable[[str], str] = str,
    stepped: Callable[[int], object] = lambda _: None,
    earlier: Earlier = FIRST_RUN,
    waited: Callable[[Waiting], bool] | None = None,
) -> HandlerEnding:
    """`send` makes one call before the deadline it is given. `finish` holds what the
    handler gives back to the declared result. `clean` takes the run's secrets out of
    the handler's sentence. `stepped` keeps which step the run is on, by its place in
    the action's file from 1, before anything else is asked of this side. `waited`
    writes down that the handler wants to be run again, and says no where its file
    allows no more of that. `earlier` is what the runs before this one came to."""
    handler = declared.handler
    if handler is None:
        raise ValueError("action_handler_missing")
    calls = list(earlier.calls)
    steps = earlier.steps
    # How many went out, the ones a sender made again included.
    spent = earlier.spent
    # A call left, and no status proves that the service did nothing with it. A failed
    # run gives back what it held of a total, so without that proof it is unknown.
    wrote = earlier.wrote

    def ended(cause: Cause, reason: Reason, **more: Any) -> HandlerEnding:
        # Only a handler that ended itself can say how a written thing stands. Where
        # it wrote nothing, or every write was refused, there is nothing to look for.
        if wrote:
            # One look too many keeps its reason: that it wrote is kept with the send.
            said: Reason = "wait_over" if reason == "wait_over" else "sender_failed"
            return HandlerEnding("unknown", cause, said, calls=tuple(calls), **more)
        return HandlerEnding(
            "failed",
            cause,
            "handler_failed" if reason == "sender_failed" else reason,
            calls=tuple(calls),
            **more,
        )

    try:
        channel.send(
            {
                "type": "start",
                "source": handler.source,
                "name": handler.name,
                "action": action,
                "steps": declared.steps,
                "waits": None if declared.waits is None else vars(declared.waits),
            },
            deadline,
        )
        while True:
            message = channel.receive(deadline)
            kind = message.get("type")
            if kind == "call":
                if spent >= declared.limits.calls:
                    return ended("call_limit", "request_refused")
                try:
                    call = handler_call(declared, message)
                    check_scope(declared, action, call)
                except Exception as error:
                    # A name of a rule. A file that no longer reads names itself. An
                    # earlier call may have written, so nothing may leave here.
                    return ended(
                        "call_refused", "request_refused", detail=str(error)[:500]
                    )
                if time.monotonic() + declared.limits.call_seconds > deadline:
                    # It could be cut off, and then nobody would know its outcome.
                    return ended("handler_timeout", "destination_unavailable")
                started = time.monotonic()
                status: int | None = None
                left = True
                said: Verdict | None = None
                write = not call.operation.reads
                # Before it leaves, so nothing that goes wrong from here on can
                # keep a call that was made off the record.
                calls.append(CallRecord(call.name, None, 0, write))
                unanswered: Reason = "sender_failed"
                try:
                    reply = send(call, deadline)
                    status = reply.status
                    spent += reply.attempts - 1
                    if 200 <= status < 300:
                        said = call.operation.verdict(reply.body)
                    # A GET of an action that changes something may change it too.
                    # Only a 2xx or a 4xx says that it did not, and a GET that says
                    # reads: false is a write like any other. A 2xx of any other call
                    # proves nothing of a write, also where it is marked as a read or
                    # holds a refusal: the handler wrote the request, so it may hold a
                    # change the connection's file knows nothing of.
                    wrote = wrote or not (
                        declared.reads_only
                        or is_refusal(status)
                        or (
                            call.operation.method == "GET"
                            and call.operation.reads
                            and said is not None
                        )
                    )
                except CallUnansweredError as error:
                    # The action says whether a lost call can have changed anything,
                    # as for one without a handler: an update may call such a GET.
                    wrote = wrote or (error.began and not declared.reads_only)
                    unanswered = error.reason
                    left = error.began
                except Exception:
                    # Nobody can say how far it came.
                    wrote = wrote or not declared.reads_only
                finally:
                    spent += 1
                    calls[-1] = CallRecord(
                        call.name,
                        status,
                        round((time.monotonic() - started) * 1000),
                        write,
                        left,
                        status in call.expect,
                        said == "refused",
                        said == "unclear",
                    )
                if status is None:
                    return ended("call_unanswered", unanswered)
                channel.send(
                    {
                        "type": "answer",
                        "status": reply.status,
                        "ok": said == "taken",
                        "body": reply.body,
                    },
                    deadline,
                )
            elif kind == "step" and message.keys() == {"type", "step"}:
                step = message["step"]
                # A number the file has a word for, and nothing else, is ever kept.
                if type(step) is not int or not 1 <= step <= len(declared.steps):
                    raise ProtocolError
                if steps >= MAX_STEPS_NAMED:
                    return ended("step_limit", "sender_failed")
                steps += 1
                try:
                    stepped(step)
                except Exception:
                    # A later call could leave with nobody knowing how far it came.
                    return ended("step_unkept", "sender_failed")
            elif kind == "done" and message.keys() == {"type", "values"}:
                try:
                    result = finish(message["values"])
                except ResultTooLargeError as error:
                    return ended(
                        "result_refused", "response_too_large", detail=str(error)
                    )
                except Exception as error:
                    # The names of a rule, apart from what Python says of a value.
                    detail = str(error) if isinstance(error, ResultRefusedError) else ""
                    return ended("result_refused", "sender_failed", detail=detail)
                unnamed = [each for each in calls if each.write and not each.expected]
                if unnamed and not wrote:
                    # Every write was refused, and the handler did not reckon with this
                    # one, so its word is not how the action stands.
                    return HandlerEnding(
                        "failed",
                        "refusal_unnamed",
                        "destination_refused",
                        result=result,
                        detail=f"{unnamed[0].operation} answered {unnamed[0].status}",
                        calls=tuple(calls),
                    )
                return HandlerEnding("done", result=result, calls=tuple(calls))
            elif kind == "fail" and message.keys() - {"state"} == {"type", "message"}:
                text = message["message"]
                if not isinstance(text, str):
                    raise ProtocolError
                detail = None
                if "state" in message:
                    state = _state_text(message["state"])
                    if state is None:
                        raise ProtocolError
                    detail = _not_continued(declared, calls)
                    if detail is None:
                        return HandlerEnding(
                            "unknown" if wrote else "failed",
                            "handler_said_so",
                            # What was written is told apart, and never as a run whose
                            # end nobody knows.
                            "destination_refused",
                            message=_sentence(text, clean),
                            calls=tuple(calls),
                            kept=Kept(state, wrote),
                        )
                return HandlerEnding(
                    "unknown" if wrote else "failed",
                    "handler_said_so",
                    "sender_failed" if wrote else "destination_refused",
                    # Cleaned whole, so a cut cannot leave the start of a secret.
                    message=_sentence(text, clean),
                    detail=detail,
                    calls=tuple(calls),
                )
            elif kind == "again" and message.keys() == {"type", "after", "state"}:
                asked = _asked_again(declared, message)
                if asked is None or waited is None:
                    raise ProtocolError
                after, state = asked
                try:
                    kept = waited(Waiting(after, state, tuple(calls), spent, wrote))
                except Exception:
                    return ended("wait_unkept", "sender_failed")
                if not kept:
                    return ended("wait_over", "wait_over")
                return HandlerEnding("waiting", calls=tuple(calls))
            elif kind == "error":
                return ended(
                    "handler_error",
                    "sender_failed",
                    error=_where(handler.name, message),
                    detail=str(message.get("message"))[:500],
                )
            elif kind == "unconfined":
                return ended("handler_unconfined", "sender_failed")
            else:
                raise ProtocolError
    except HandlerSilentError:
        return ended("handler_timeout", "sender_failed")
    except HandlerGoneError:
        return ended("handler_ended", "sender_failed")
    except ProtocolError as error:
        return ended("handler_protocol", "sender_failed", detail=str(error) or None)
    except Exception:
        # Nobody foresaw it. Before the first call nothing has left, and the caller
        # says why it stopped. After it, only "look first" is safe to say.
        if not calls:
            raise
        return HandlerEnding(
            "unknown", "handler_protocol", "sender_failed", calls=tuple(calls)
        )


def _asked_again(
    declared: DeclaredAction, message: Mapping[str, Any]
) -> tuple[int, str] | None:
    """The wait a handler asks for and what it keeps, held to the action's file. Its
    own process says in words what is wrong with one. Here a wrong one is refused."""
    after, state = message["after"], message["state"]
    if (
        declared.waits is None
        or type(after) is not int
        or not declared.waits.pause_seconds <= after < declared.waits.total_seconds
        or (text := _state_text(state)) is None
    ):
        return None
    return after, text


def _state_text(state: object) -> str | None:
    # Empty is how a handler knows its first run, so it would start over.
    if not isinstance(state, dict) or not state:
        return None
    try:
        text = json.dumps(state, ensure_ascii=False, allow_nan=False)
        if len(text.encode()) > MAX_STATE_BYTES:
            return None
    except ValueError:
        return None
    if holds_nul(text):
        raise ProtocolError(NUL_REFUSED)
    return text


def _sentence(text: str, clean: Callable[[str], str]) -> str:
    """The handler's words as Postgres keeps text: no NUL and no half character.
    Cleaned whole and after those are gone, so neither hides a secret from it."""
    whole = text.replace("\0", "").encode("utf-8", "replace").decode()
    return clean(whole)[:MAX_MESSAGE_CHARACTERS]


def _where(name: str, message: Mapping[str, Any]) -> str:
    kind, line = message.get("error"), message.get("line")
    # It becomes a line for the author: a name and a number, and nothing else.
    if not (isinstance(kind, str) and kind.isidentifier() and kind.isascii()):
        kind = "Error"
    at = f":{line}" if type(line) is int and 0 < line < 1_000_000 else ""
    return f"handlers/{name}.py{at} {kind[:80]}"
