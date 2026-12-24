"""The process a handler runs in: `python -I -m metrics_book.handlers.child`.

It is started with an empty environment and two pipes, reads the handler's source from
one of them, gives up every right (`confine.py`) and only then runs it. It holds no
secret, and it never learns one: the other side makes the calls.
"""

import builtins
import contextlib
import encodings
import importlib
import json
import os
import pkgutil
import re
import sys
import types
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, NoReturn
from urllib.parse import urlencode

from metrics_book.handlers.confine import confine
from metrics_book.handlers.modules import ALLOWED, INTERNAL, importable
from metrics_book.handlers.protocol import (
    MAX_STATE_BYTES,
    NUL_REFUSED,
    HandlerGoneError,
    holds_nul,
    read_blocking,
    write_blocking,
)

_IN, _OUT = 0, 1
_NOTHING: Any = object()


class HandlerError(Exception):
    """The handler did something it cannot do. The message is for its author."""


# What the specs name and this process does not do yet, with what to do instead.
# Only words: nothing here gives a handler anything.
_UNBUILT_ON_ACTION = {
    "save": "Write the record with an action of its own, and give back what to "
    "keep with action.done(...)",
}
_UNBUILT_ON_ANSWER = {
    "file": "Give the file's address back as a result of type url",
}


def _unbuilt(name: str, instead: str) -> HandlerError:
    return HandlerError(f"{name} is not built yet. {instead}")


@dataclass(frozen=True)
class Person:
    id: str
    email: str | None
    roles: tuple[str, ...]


@dataclass(frozen=True)
class _Ending:
    message: Mapping[str, Any]


class _Row(dict[str, Any]):
    """The columns under `from_row`, by the name the action's file gives each."""

    def __missing__(self, name: object) -> NoReturn:
        raise HandlerError(
            f"action.row has no {name}. List it under from_row in the action's file, "
            "as <model>.<dimension>"
        )


@dataclass(frozen=True)
class Action:
    """What the person asked for. `id` is the send's own, the same at every call and in
    every run of it. A Continue is a new send, with an id of its own."""

    id: str
    entity_key: str | None
    fields: dict[str, Any]
    person: Person
    # What our data said of the row at the press: read by the api and shown to the
    # person. None is an empty value, and a number is exact decimal text.
    row: Mapping[str, Any] = field(default_factory=_Row, repr=False)
    _steps: tuple[str, ...] = field(default=(), repr=False)
    # What the run before this one gave to `again`, or to `fail` with `resume=True`.
    # Empty in the first.
    state: dict[str, Any] = field(default_factory=dict, repr=False)
    # `waits` of the action's file, for the words of a refusal. The host holds it.
    _waits: Mapping[str, int] | None = field(default=None, repr=False)
    # The first send's id, where a person continued one that stopped.
    _first: str | None = field(default=None, repr=False)

    @property
    def chain_id(self) -> str:
        """The first send's id, through every wait and every Continue: the key for a
        service that knows a request by one."""
        return self._first or self.id

    def __getattr__(self, name: str) -> NoReturn:
        if name in _UNBUILT_ON_ACTION:
            raise _unbuilt(f"action.{name}", _UNBUILT_ON_ACTION[name])
        raise AttributeError(f"'Action' object has no attribute '{name}'")

    def step(self, name: str) -> None:
        """What the run is on now, by a name under `steps` in the action's file. Its
        place in that list is all that leaves this process."""
        if name not in self._steps:
            raise HandlerError(
                f"The action's file lists no step {name!r}. Under steps it has: "
                f"{', '.join(self._steps) or 'nothing'}"
            )
        write_blocking(_OUT, {"type": "step", "step": self._steps.index(name) + 1})

    def again(self, *, after: int, state: Mapping[str, Any]) -> _Ending:
        """End this run and be run again in `after` seconds, with `action.state`."""
        if self._waits is None:
            raise HandlerError(
                "The action's file allows no wait. Add waits: {pause_seconds: 10, "
                "wakes: 20} to it"
            )
        least, most = self._waits["pause_seconds"], self._waits["total_seconds"]
        if type(after) is not int or not least <= after < most:
            raise HandlerError(
                f"action.again waits a whole number of seconds from {least} to "
                f"{most - 1}, "
                f"as waits in the action's file says, and not {after!r}"
            )
        _check_state(state)
        return _Ending({"type": "again", "after": after, "state": state})

    def done(self, **values: Any) -> _Ending:
        return _Ending({"type": "done", "values": values})

    def fail(
        self,
        message: str,
        *,
        resume: bool = False,
        state: Mapping[str, Any] | None = None,
    ) -> _Ending:
        """End the run with a sentence for the person. With `resume=True` they may
        continue it for 24 hours, in a new run that is given `state`."""
        if not isinstance(message, str) or not message.strip():
            raise HandlerError("action.fail takes a sentence for the person")
        if not resume:
            if state is not None:
                raise HandlerError(
                    "action.fail keeps state only for a person who may continue. Add "
                    "resume=True, or leave state out"
                )
            return _Ending({"type": "fail", "message": message})
        if state is None:
            raise HandlerError(
                "action.fail(..., resume=True) needs state={...}: what this run did, "
                "such as the id it got, for the run that goes on from here"
            )
        _check_state(state)
        return _Ending({"type": "fail", "message": message, "state": state})


def _check_state(state: object) -> None:
    """What one run may keep for the next, in words for the handler's author."""
    try:
        if not isinstance(state, dict):
            raise TypeError
        text = _json_text(state)
        size = len(text.encode())
    except (TypeError, ValueError, RecursionError):
        raise HandlerError(
            "state is a dict of JSON values: text, numbers, true, false, None, "
            "lists and dicts"
        ) from None
    if not state:
        raise HandlerError(
            "state is empty, which is how a handler knows its first run, so it "
            "would start over. Keep what this run did, such as the id it got"
        )
    if size > MAX_STATE_BYTES:
        raise HandlerError(
            f"state holds {size} bytes as JSON, and at most {MAX_STATE_BYTES} are "
            "kept. Keep an id, and read the rest again"
        )
    if holds_nul(text):
        raise HandlerError(NUL_REFUSED)


@dataclass(frozen=True)
class Answer:
    """What the service answered. A 4xx or a 5xx is an answer too."""

    status: int
    # A 2xx that holds no refusal. The other side reads the answer for one.
    ok: bool
    _body: str | None = field(repr=False)

    def __getattr__(self, name: str) -> NoReturn:
        if name in _UNBUILT_ON_ANSWER:
            raise _unbuilt(f".{name} on an answer", _UNBUILT_ON_ANSWER[name])
        raise AttributeError(f"'Answer' object has no attribute '{name}'")

    @property
    def text(self) -> str:
        if self._body is None:
            raise HandlerError("The service did not answer with text")
        return self._body

    @property
    def json(self) -> Any:
        try:
            return json.loads(self.text)
        except ValueError:
            raise HandlerError("The service did not answer with JSON") from None


def _call(
    operation: str,
    *,
    path: Mapping[str, Any] | None = None,
    query: Mapping[str, Any] | None = None,
    json: Any = _NOTHING,
    form: Mapping[str, Any] | None = None,
    expect: Iterable[int] = (),
) -> Answer:
    if json is not _NOTHING and form is not None:
        raise HandlerError("A call has json or form, not both")
    content, body = None, None
    if json is not _NOTHING:
        content, body = "json", _json_text(json)
    elif form is not None:
        content, body = "form", urlencode(form, doseq=True)
    write_blocking(
        _OUT,
        {
            "type": "call",
            "operation": operation,
            "path": dict(path or {}),
            "query": dict(query or {}),
            "content": content,
            "body": body,
            "expect": list(expect),
        },
    )
    answer = read_blocking(_IN)
    return Answer(answer["status"], answer["ok"], answer["body"])


def _json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


class _Silent:
    """stdout belongs to the protocol, so a handler that prints is told so."""

    def write(self, _: str) -> NoReturn:
        raise HandlerError(
            "A handler prints nothing: nobody would read it. Return "
            "action.done(...) or action.fail(...)"
        )

    def flush(self) -> None:
        return


class _Dropped:
    """stderr: the interpreter's own warnings go nowhere."""

    def write(self, text: str) -> int:
        return len(text)

    def flush(self) -> None:
        return


def _import(
    name: str,
    globals: Mapping[str, object] | None = None,
    locals: Mapping[str, object] | None = None,
    fromlist: Sequence[str] | None = (),
    level: int = 0,
) -> types.ModuleType:
    known = name in INTERNAL or importable(name, tuple(fromlist or ()))
    if level or not known:
        raise HandlerError(f"A handler cannot import {name}")
    return __import__(name, globals, locals, fromlist or (), level)


# What an allowed module imports only when it is first used: `Counter.most_common`,
# and hashing where OpenSSL has none, as `random.seed` does with a text.
_LATE = ("html.entities", "heapq", "_md5", "_sha1", "_sha2", "_sha3")


def _load_everything() -> None:
    for name in (*ALLOWED, *INTERNAL):
        importlib.import_module(name)
    # A codec loads at first use, one may use another (idna uses punycode), and a
    # service may answer in any of them. Two exist on Windows alone.
    codecs = [
        f"encodings.{each.name}" for each in pkgutil.iter_modules(encodings.__path__)
    ]
    for name in (*_LATE, *codecs):
        with contextlib.suppress(ImportError):
            importlib.import_module(name)
    # Each opens a file the first time: OpenSSL its settings, the clock its zone.
    import hashlib
    import hmac
    import time
    from datetime import datetime

    for digest in ("md5", "sha1", "sha256", "sha512"):
        hashlib.new(digest, b"")
    hmac.new(b"key", b"", "sha256").hexdigest()
    time.localtime()
    datetime.strptime("2026-01-01", "%Y-%m-%d")


def _run(start: Mapping[str, Any]) -> Mapping[str, Any]:
    filename = f"handlers/{start['name']}.py"
    module = types.ModuleType("handler")
    module.__dict__["__builtins__"] = {**vars(builtins), "__import__": _import}
    sys.modules["handler"] = module
    given = start["action"]
    person = given["person"]
    action = Action(
        given["id"],
        given["entity_key"],
        given["fields"],
        Person(person["id"], person["email"], tuple(person["roles"])),
        _Row(given.get("row", {})),
        tuple(start["steps"]),
        given.get("state", {}),
        start.get("waits"),
        given.get("chain_id"),
    )
    try:
        # The project's own reviewed code, in the process made for it.
        exec(compile(start["source"], filename, "exec"), module.__dict__)
        run: Callable[..., Any] | None = module.__dict__.get("run")
        if not callable(run):
            raise HandlerError("A handler has def run(action, call)")
        ending = run(action, _call)
        if not isinstance(ending, _Ending):
            raise HandlerError(
                "run returns action.done(...), action.fail(...) or "
                "action.again(...), with return"
            )
        # Read here, so a value that is no JSON names the handler's own mistake.
        _json_text(ending.message)
        return ending.message
    except HandlerGoneError:
        raise
    except BaseException as error:
        return _told(error, filename)


def _told(error: BaseException, filename: str) -> Mapping[str, Any]:
    line, trace = None, error.__traceback__
    if isinstance(error, SyntaxError):
        line = error.lineno
    while trace is not None:
        if trace.tb_frame.f_code.co_filename == filename:
            line = trace.tb_lineno
        trace = trace.tb_next
    kind = type(error).__name__
    try:
        message = str(error)[:500]
    except Exception:
        message = ""
    return {
        "type": "error",
        "error": kind
        if re.fullmatch(r"[A-Za-z_]\w{0,79}", kind, re.ASCII)
        else "Error",
        "line": line,
        "message": message.encode("utf-8", "replace").decode(),
    }


def main() -> None:
    try:
        _load_everything()
        start = read_blocking(_IN)
        sys.stdin = None
        sys.stdout, sys.stderr = _Silent(), _Dropped()
        try:
            confine()
        except BaseException:
            write_blocking(_OUT, {"type": "unconfined"})
            os._exit(1)
        write_blocking(_OUT, _run(start))
    except BaseException:
        # The other side is gone, or this one cannot speak. It says nothing more.
        os._exit(1)
    # Nothing of the handler's runs at the end: no destructor, no exit hook.
    os._exit(0)


if __name__ == "__main__":
    main()
