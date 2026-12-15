"""Bounded messages across the step identity boundary, without a run row."""

import json
import os
import selectors
import sys
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import copy_context
from typing import Any

from metrics_book_runner.descendants import stop_descendants
from metrics_book_runner.identity import (
    CHILD_LOCK,
    DEVNULL,
    PIPE,
    ChildProcess,
    launch_child,
)
from metrics_book_runner.warehouses import WarehouseError

MAX_BYTES = 4 * 1024 * 1024
# The child's first line, once it has started and before it reads a request.
READY = b'{"ready":true}'


class WarehouseRefusalError(Exception):
    def __init__(self, code: str, value: object) -> None:
        super().__init__(
            json.dumps(
                {
                    "code": code,
                    "field": "warehouse.child",
                    "value": value,
                    "rule": (
                        "A native child must return bounded, well-formed data "
                        "before its deadline."
                    ),
                    "suggestion": "Correct the build inputs and retry the operation.",
                }
            )
        )


def refuse_constant(value: str) -> None:
    raise ValueError("non-finite reply number")


def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate reply key")
        result[key] = value
    return result


def malformed(value: object) -> WarehouseRefusalError:
    measured: dict[str, object] = {"type": type(value).__name__}
    if isinstance(value, (dict, list, tuple, str, bytes)):
        measured["items"] = len(value)
    return WarehouseRefusalError("warehouse_child_malformed", measured)


def strings(value: Any) -> list[str]:
    if not isinstance(value, list) or any(type(item) is not str for item in value):
        raise malformed(value)
    return value


class NativeSession:
    def __init__(self, process: ChildProcess, deadline: float) -> None:
        self.process, self.deadline = process, deadline
        self.pending = bytearray()
        self.started = time.monotonic()

    def ready(self, timeout: float) -> None:
        """Waits for the child to start, then starts the session's deadline. A
        loaded host can take most of a fixed deadline just to start Python and
        import DuckDB, so the deadline covers the child's work and not its start.
        The start stays bounded by `deadline` until then: 900 seconds or the
        benchmark's remaining time. The child reads nothing a step controls
        before it is ready."""
        from metrics_book_runner.warehouses.diagnostics import remaining_seconds

        if self._line(memoryview(b"")) != READY:
            raise malformed("ready")
        self.started = time.monotonic()
        self.deadline = self.started + min(timeout, remaining_seconds())

    def _line(self, outgoing: memoryview) -> bytes:
        """Sends a request, if there is one, and reads one line before the
        deadline."""
        process = self.process
        assert process.stdin is not None and process.stdout is not None
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdin, selectors.EVENT_WRITE)
            selector.register(process.stdout, selectors.EVENT_READ)
            while b"\n" not in self.pending or outgoing:
                remaining = self.deadline - time.monotonic()
                if remaining <= 0:
                    raise WarehouseRefusalError(
                        "warehouse_child_timeout",
                        round((time.monotonic() - self.started) * 1000),
                    )
                for key, _ in selector.select(min(remaining, 0.05)):
                    if key.fileobj is process.stdin:
                        try:
                            outgoing = outgoing[
                                os.write(process.stdin.fileno(), outgoing) :
                            ]
                        except BrokenPipeError:
                            raise WarehouseRefusalError(
                                "warehouse_child_crashed",
                                {
                                    "exit_code": process.poll(),
                                    "reply_bytes": len(self.pending),
                                },
                            ) from None
                        if not outgoing:
                            selector.unregister(process.stdin)
                    else:
                        data = os.read(process.stdout.fileno(), 65536)
                        if not data:
                            raise WarehouseRefusalError(
                                "warehouse_child_crashed",
                                {
                                    "exit_code": process.poll(),
                                    "reply_bytes": len(self.pending),
                                },
                            )
                        self.pending.extend(data)
                        if len(self.pending) > MAX_BYTES:
                            raise WarehouseRefusalError(
                                "warehouse_child_oversized", len(self.pending)
                            )
        line, _, rest = self.pending.partition(b"\n")
        self.pending = bytearray(rest)
        return bytes(line)

    def call(self, *request: object) -> Any:
        encoded = json.dumps(request, allow_nan=False).encode() + b"\n"
        if len(encoded) > MAX_BYTES:
            raise WarehouseRefusalError("warehouse_child_oversized", len(encoded))
        line = self._line(memoryview(encoded))
        try:
            reply = json.loads(
                line, object_pairs_hook=unique_object, parse_constant=refuse_constant
            )
            # JSON escapes can otherwise smuggle lone surrogates into a native API.
            json.dumps(reply, ensure_ascii=False, allow_nan=False).encode()
        except (ValueError, UnicodeError, RecursionError):
            raise malformed(line) from None
        if not isinstance(reply, dict) or set(reply) not in ({"result"}, {"error"}):
            raise malformed(reply)
        if "error" in reply:
            error = strings(reply["error"])
            if len(error) != 2 or error[0] not in {
                "warehouse",
                "build_file_unsafe",
                "blocker",
                "dependency",
                "catalog",
                "parser",
                "parquet",
            }:
                raise malformed(reply)
            if error[0] == "build_file_unsafe":
                raise WarehouseError(
                    "build_file_unsafe: native child refused a build path"
                )
            # Fixed exception classes preserve callers' refusals without executing data.
            if error[0] == "parquet" and request[0] != "columns":
                raise malformed(reply)
            if error[0] in {"dependency", "catalog", "parser", "parquet"}:
                import duckdb

                kind = {
                    "dependency": duckdb.DependencyException,
                    "catalog": duckdb.CatalogException,
                    "parser": duckdb.ParserException,
                    "parquet": duckdb.Error,
                }[error[0]]
                detail = (
                    str(request[1]) if request[0] == "execute" else "native operation"
                )
                message = "native child refused " + detail
                if error[0] == "parser":
                    message += "; dynamic PIVOT cannot be used in views"
                raise kind(message)
            if error[0] == "blocker":
                from metrics_book_runner.warehouses.pruning import PruneBlockerError

                code, _, name = error[1].partition(":")
                if code not in {"prune_unresolved_dependent", "prune_metadata"}:
                    raise malformed(reply)
                raise PruneBlockerError(code, name)
            if error[1] not in {
                "diagnostics_sql",
                "diagnostics_failed",
                "diagnostics_timeout",
                "diagnostics_plan_too_large",
                "explain takes exactly one select statement",
            }:
                raise malformed(reply)
            raise WarehouseError(error[1])
        if request[0] in {"open", "commit"} and reply["result"] is not None:
            raise malformed(reply)
        return reply["result"]


def launch(configuration: list[str]) -> tuple[ChildProcess, set[int]]:
    process, existing = launch_child(
        [
            sys.executable,
            "-I",
            "-m",
            "metrics_book_runner.warehouses.native_child",
            *configuration,
        ],
        {"PATH": os.defpath, "RUNTIME__DLTHUB_TELEMETRY": "false"},
        stdin=PIPE,
        stderr=DEVNULL,
    )
    assert process.stdin is not None and process.stdout is not None
    os.set_blocking(process.stdin.fileno(), False)
    os.set_blocking(process.stdout.fileno(), False)
    return process, existing


@contextmanager
def session(
    configuration: list[str], *, timeout: float = 30
) -> Iterator[NativeSession]:
    from metrics_book_runner.warehouses.diagnostics import remaining_seconds

    with CHILD_LOCK:
        process, existing = launch(configuration)
        assert process.stdin is not None and process.stdout is not None
        try:
            child = NativeSession(process, time.monotonic() + remaining_seconds())
            child.ready(timeout)
            yield child
        finally:
            try:
                result = stop_descendants(
                    existing, process.pid, process.returncode is not None
                )
                if result is not None:
                    process.returncode = result[0]
            finally:
                process.stdin.close()
                process.stdout.close()


def side_by_side(
    configuration: list[str],
    count: int,
    work: Callable[[NativeSession], None],
    *,
    timeout: float = 30,
) -> int:
    """Runs work in count sessions at once, each in a child and with a deadline
    of its own, and returns how many of them were refused.

    Descendant cleanup covers the whole process and cannot tell which child left
    a process behind, so the sessions share one hold of CHILD_LOCK and their
    children end together, after the last session is done."""
    from metrics_book_runner.warehouses.diagnostics import remaining_seconds

    def refused(process: ChildProcess) -> bool:
        try:
            child = NativeSession(process, time.monotonic() + remaining_seconds())
            child.ready(timeout)
            work(child)
        except (WarehouseRefusalError, WarehouseError):
            return True
        return False

    started: list[ChildProcess] = []
    excluded: set[int] | None = None
    with CHILD_LOCK, ThreadPoolExecutor(count) as threads:
        try:
            for _ in range(count):
                process, existing = launch(configuration)
                started.append(process)
                # Only what ran before the first child is not theirs.
                excluded = existing if excluded is None else excluded
            # A copied context carries a benchmark's deadline into the thread.
            sessions = [
                threads.submit(copy_context().run, refused, process)
                for process in started
            ]
            return sum(session.result() for session in sessions)
        finally:
            try:
                for process in started:
                    result = stop_descendants(
                        excluded or set(), process.pid, process.poll() is not None
                    )
                    if result is not None:
                        process.returncode = result[0]
            finally:
                # A stopped child ends its session, so no thread still reads
                # the pipes that close here.
                threads.shutdown()
                for process in started:
                    assert process.stdin is not None and process.stdout is not None
                    process.stdin.close()
                    process.stdout.close()
