"""Holds the process that fetches a feed's pages, and trusts nothing it says.

There is no way to fetch a page in the worker itself: where the process cannot run as
its own user, the feed is refused. Whatever ends the read, everything that runs as that
user is killed and reaped before the worker goes on.
"""

import json
import os
import selectors
import signal
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from types import FrameType
from typing import Final

from metrics_book_runner.descendants import (
    kill_lane_process,
    lane_processes,
    stop_other_processes,
)
from metrics_book_runner.feed_page import (
    FEED_PAGE_BYTES,
    FEED_SECONDS,
    HEAD,
    REASONS,
    FeedPage,
)
from metrics_book_runner.feed_read import FeedError
from metrics_book_runner.identity import (
    ChildProcess,
    ChildTimeout,
    is_worker,
    start_feed_child,
)

# The process has its own deadline for a page. This is what the worker gives it on top,
# its start and the way through the pipe included.
GRACE_SECONDS = 10.0
KILL_SECONDS = 2.0
READ_BYTES: Final = 64 * 1024

NOT_STARTED: Final = (
    "the process that fetches an app's pages did not start; only the worker of the "
    "jobs container can start it"
)
BROKEN: Final = (
    "the process that fetches the app's pages ended, or answered in no form it has"
)
STUCK: Final = (
    "the process that fetches an app's pages could not be stopped, so this worker "
    "reads no further feed"
)

# Set once, for the life of this worker.
_stuck = threading.Event()


def clear() -> bool:
    """Ends what a worker before this one left behind; whether nothing of it runs. It
    asks for no lock, so a read that somebody started by hand fails if it runs just
    then: its last good tables stay."""
    if is_worker() and lane_processes("feeds"):
        try:
            _stop(None)
        except FeedError as error:
            print(f"mbr: {error}", file=sys.stderr)
    return not is_stuck()


def _failed(words: str) -> FeedError:
    return FeedError("feeds.failed", words)


def is_stuck() -> bool:
    return _stuck.is_set()


class Reader:
    """The pages of one feed. Every answer is bounded and checked before it is used."""

    def __init__(
        self, process: ChildProcess, origin: str, path: str, credential: str
    ) -> None:
        assert process.stdin is not None and process.stdout is not None
        self._stdin, self._stdout = process.stdin, process.stdout
        for stream in (self._stdin, self._stdout):
            os.set_blocking(stream.fileno(), False)
        given = {"origin": origin, "path": path, "token": credential}
        self._unsent = json.dumps(given).encode() + b"\n"

    def page(self, after: str | None, seconds: float) -> FeedPage:
        """One page after the app's token, or the first of the whole table."""
        until = time.monotonic() + min(seconds, FEED_SECONDS) + GRACE_SECONDS
        if _ready(self._stdout.fileno(), selectors.EVENT_READ, 0):
            # It has ended, or it said more than it was asked.
            raise _failed(BROKEN)
        asked = {"after": after, "seconds": seconds}
        self._send(json.dumps(asked).encode() + b"\n", until)
        place, status, size = HEAD.unpack(self._take(HEAD.size, until))
        fetched = place == 0
        if (
            place >= len(REASONS)
            or size > FEED_PAGE_BYTES
            or (size and not fetched)
            or not (status == 200 if fetched else status == 0 or 200 <= status <= 999)
        ):
            raise _failed(BROKEN)
        return FeedPage(REASONS[place], status or None, self._take(size, until))

    def end(self) -> None:
        """Nothing may follow the last page but the end of the process's output."""
        self._stdin.close()
        if self._read(1, time.monotonic() + GRACE_SECONDS):
            raise _failed(BROKEN)

    def _send(self, line: bytes, until: float) -> None:
        self._unsent += line
        while self._unsent:
            self._wait(self._stdin.fileno(), selectors.EVENT_WRITE, until)
            try:
                sent = os.write(self._stdin.fileno(), self._unsent[:READ_BYTES])
            except BrokenPipeError:
                raise _failed(BROKEN) from None
            self._unsent = self._unsent[sent:]

    def _take(self, size: int, until: float) -> bytes:
        taken = bytearray()
        while len(taken) < size:
            piece = self._read(size - len(taken), until)
            if not piece:
                raise _failed(BROKEN)
            taken += piece
        return bytes(taken)

    def _read(self, size: int, until: float) -> bytes:
        self._wait(self._stdout.fileno(), selectors.EVENT_READ, until)
        return os.read(self._stdout.fileno(), min(size, READ_BYTES))

    def _wait(self, descriptor: int, event: int, until: float) -> None:
        left = until - time.monotonic()
        if left <= 0 or not _ready(descriptor, event, left):
            raise _failed(BROKEN)


def _ready(descriptor: int, event: int, seconds: float) -> bool:
    with selectors.DefaultSelector() as selector:
        selector.register(descriptor, event)
        return bool(selector.select(seconds))


@contextmanager
def reading(origin: str, path: str, credential: str) -> Iterator[Reader]:
    """A process of its own for one feed, gone with all it started when this ends."""
    if is_stuck():
        raise _failed(STUCK)
    if not is_worker():
        raise _failed(NOT_STARTED)
    if lane_processes("feeds"):
        # What a worker that was killed left behind. The feeds lane's lock is held.
        _stop(None)
    process: ChildProcess | None = None
    try:
        with suppress(OSError, ValueError):
            process = start_feed_child()
        if process is None:
            raise _failed(NOT_STARTED)
        reader = Reader(process, origin, path, credential)
        yield reader
        reader.end()
    finally:
        _stop(process)


@contextmanager
def _signals_wait() -> Iterator[None]:
    """A stop that arrives now is taken once the process is gone. The handlers wait, and
    not this thread's mask: any other thread could take the signal."""
    if threading.current_thread() is not threading.main_thread():
        # Python hands a signal to the main thread alone.
        yield
        return
    came: list[int] = []

    def later(signum: int, _: FrameType | None) -> None:
        came.append(signum)

    before = {
        each: signal.signal(each, later) or signal.SIG_DFL
        for each in (signal.SIGTERM, signal.SIGINT)
    }
    try:
        yield
    finally:
        for each, handler in before.items():
            signal.signal(each, handler)
        for signum in came:
            signal.raise_signal(signum)


def _stop(process: ChildProcess | None) -> None:
    ending = sys.exception()
    with _signals_wait():
        if process is not None:
            # By its handle first: until it has switched it is no process of the lane.
            with suppress(OSError, ChildTimeout):
                process.kill()
                process.wait(timeout=KILL_SECONDS)
            for stream in (process.stdin, process.stdout):
                if stream is not None:
                    stream.close()
        # The worker itself, before a cleanup that runs as their user: one of them could
        # stop that, and none can start another.
        for pid in lane_processes("feeds"):
            kill_lane_process(pid, "feeds")
        gone = stop_other_processes(lane="feeds").quiescent
        if process is not None and process.returncode is None:
            gone = False
        if not gone:
            _stuck.set()
    if gone:
        return
    if ending is not None and not isinstance(ending, Exception):
        # The worker is told to stop, which nothing here may take from it.
        print(f"mbr: {STUCK}", file=sys.stderr)
        return
    raise _failed(STUCK) from None
