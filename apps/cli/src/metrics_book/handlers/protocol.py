"""The pipe between a handler and the side that makes its calls.

A message is a length and a JSON object. The handler's side speaks first after
`start`, and each `call` waits for its `answer`:

    host     start   {type, source, name, action, steps, waits}
    handler  call    {type, operation, path, query, content, body, expect}
    host     answer  {type, status, ok, body}
    handler  step    {type, step}        a place in `steps`, from 1; gets no answer
    handler  done    {type, values}      the last message
    handler  fail    {type, message}     the last message; with `state` where the
                                         person may continue from here
    handler  again   {type, after, state}   the last message: wake it in so many seconds
    handler  error   {type, error, line, message}   the last message
    handler  unconfined  {type}          the last message: nothing of it ran

A new way to end, or a new request, such as saving a record, is a new `type`. The host
refuses one it does not know, so a handler never gets something it was not given. Only
the standard library is imported here: the handler's process loads it.
"""

import json
import os
import re
import select
import struct
import time
from collections.abc import Mapping
from typing import Any, NoReturn

HEAD = struct.Struct(">I")
# A result is at most 1 MiB, and JSON may write a character as six.
MAX_MESSAGE_BYTES = 8 * 1024 * 1024
_CHUNK = 65536
# What a handler may keep for a later run, as JSON text. The database holds the same
# bound (action_send_wait_state_check).
MAX_STATE_BYTES = 8192
# As JSON text writes the character NUL. After an even number of backslashes: a text may
# also hold a backslash and the letters.
_NUL = re.compile(r"(?<!\\)(?:\\\\)*\\u0000")
NUL_REFUSED = (
    "state holds the character NUL, which Postgres keeps in no JSON value. Take it "
    "out, or keep an id and read the rest again"
)


class HandlerGoneError(Exception):
    """The handler's process closed the pipe before it ended the action."""


class HandlerSilentError(Exception):
    """The time ran out while the handler was working, or not reading."""


class ProtocolError(Exception):
    """What came over the pipe is not a message."""


def holds_nul(text: str) -> bool:
    """Whether a value or a name in this JSON text has the character NUL."""
    return _NUL.search(text) is not None


def _not_json(_: str) -> NoReturn:
    raise ProtocolError


def pack(message: Mapping[str, Any]) -> bytes:
    raw = json.dumps(message, ensure_ascii=True, allow_nan=False).encode()
    return HEAD.pack(len(raw)) + raw


class Channel:
    """The host's end. Every wait has a deadline, in both directions."""

    def __init__(self, reader: int, writer: int) -> None:
        self._reader, self._writer = reader, writer
        os.set_blocking(reader, False)
        os.set_blocking(writer, False)

    def send(self, message: Mapping[str, Any], deadline: float) -> None:
        left = memoryview(pack(message))
        while left:
            self._wait([], [self._writer], deadline)
            try:
                left = left[os.write(self._writer, left[:_CHUNK]) :]
            except BlockingIOError:
                continue
            except BrokenPipeError:
                raise HandlerGoneError from None

    def receive(self, deadline: float) -> dict[str, Any]:
        [length] = HEAD.unpack(self._read(HEAD.size, deadline))
        if length > MAX_MESSAGE_BYTES:
            raise ProtocolError
        try:
            message = json.loads(self._read(length, deadline), parse_constant=_not_json)
        except (ValueError, RecursionError):
            raise ProtocolError from None
        if not isinstance(message, dict):
            raise ProtocolError
        return message

    def _read(self, size: int, deadline: float) -> bytes:
        found = bytearray()
        while len(found) < size:
            self._wait([self._reader], [], deadline)
            try:
                chunk = os.read(self._reader, min(_CHUNK, size - len(found)))
            except BlockingIOError:
                continue
            if not chunk:
                raise HandlerGoneError
            found += chunk
        return bytes(found)

    @staticmethod
    def _wait(readers: list[int], writers: list[int], deadline: float) -> None:
        left = deadline - time.monotonic()
        if left <= 0 or not any(select.select(readers, writers, [], left)):
            raise HandlerSilentError


def read_blocking(descriptor: int) -> dict[str, Any]:
    """The handler's end: it has nothing else to do than wait for the answer."""
    [length] = HEAD.unpack(_exactly(descriptor, HEAD.size))
    message: dict[str, Any] = json.loads(_exactly(descriptor, length))
    return message


def write_blocking(descriptor: int, message: Mapping[str, Any]) -> None:
    left = memoryview(pack(message))
    while left:
        left = left[os.write(descriptor, left) :]


def _exactly(descriptor: int, size: int) -> bytes:
    found = bytearray()
    while len(found) < size:
        chunk = os.read(descriptor, min(_CHUNK, size - len(found)))
        if not chunk:
            raise HandlerGoneError
        found += chunk
    return bytes(found)
