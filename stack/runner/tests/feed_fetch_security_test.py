"""The feeds worker and the process that fetches a feed's pages: it holds the app's
token and nothing else, and whatever it says or does, the worker takes only a page.

What the user of its own keeps out is feed_image_security_test.py's."""

import json
import os
import subprocess
import sys
import threading
from collections.abc import Callable
from contextlib import nullcontext
from pathlib import Path
from typing import Any

import pytest
import typer
from feed_support import TOKEN, ThreadChild, stand_in

from metrics_book_runner import cli, feed_child, feed_fetch, identity
from metrics_book_runner.descendants import LaneCleanup
from metrics_book_runner.feed_page import FEED_PAGE_BYTES, HEAD, REASONS, FeedPage
from metrics_book_runner.feed_read import FeedError

ORIGIN = "https://purchasing.example.com"
OK = REASONS.index("ok")
HTTP = REASONS.index("http")

# Takes the first request, then does what the test says.
HOSTILE = """
import os, signal, sys, time
sys.stdin.buffer.readline()
sys.stdin.buffer.readline()
def say(data):
    while data:
        data = data[os.write(1, data):]
"""


def hostile(code: str) -> Callable[[], subprocess.Popen[bytes]]:
    return lambda: subprocess.Popen(
        [sys.executable, "-I", "-c", HOSTILE + code],
        env={},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        bufsize=0,
        start_new_session=True,
    )


def answer(reason: int, status: int, body: bytes = b"", size: int | None = None) -> str:
    head = HEAD.pack(reason, status, len(body) if size is None else size)
    return f"say({head + body!r})\n"


def read(pages: int = 1, seconds: float = 5) -> list[FeedPage]:
    with feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN) as reader:
        return [reader.page(None, seconds) for _ in range(pages)]


def test_the_child_is_given_the_token_over_its_pipe_alone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    started: list[tuple[list[str], dict[str, Any]]] = []
    asked: list[tuple[Any, ...]] = []

    class Reader:
        def __init__(self, *given: str) -> None:
            asked.append(given)

        def page(self, after: str | None, seconds: float) -> FeedPage:
            asked.append((after, seconds))
            return FeedPage("ok", 200, b"page")

    monkeypatch.setattr(feed_child, "FeedReader", Reader)
    cleaned = stand_in(monkeypatch, ThreadChild)
    with feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN) as reader:
        assert reader.page(None, 7) == FeedPage("ok", 200, b"page")
        assert reader.page('a"\n\u00e9', 5.5) == FeedPage("ok", 200, b"page")
        assert cleaned == []
    assert cleaned == ["feeds"]
    assert asked == [
        (ORIGIN, "/feeds/orders", TOKEN),
        (None, 7),
        ('a"\n\u00e9', 5.5),
    ]

    monkeypatch.setattr(identity.platform, "system", lambda: "Linux")
    monkeypatch.setattr(identity.os, "geteuid", lambda: 1001)
    monkeypatch.setattr(identity, "process_status", lambda: {b"CapBnd": b"0"})
    monkeypatch.setattr(
        identity.subprocess,
        "Popen",
        lambda command, **options: started.append((command, options)),
    )
    identity.start_feed_child()
    ((command, options),) = started
    assert {"--no-new-privs", "--reuid=1006", "--regid=1006", "--clear-groups"} <= set(
        command
    )
    assert command[-4:] == [
        sys.executable,
        "-I",
        "-m",
        "metrics_book_runner.feed_child",
    ]
    assert command[command.index(identity.CHOOM) :][:3] == [
        identity.CHOOM,
        "-n",
        "1000",
    ]
    assert (options["env"], options["cwd"]) == ({}, "/")
    assert options["start_new_session"] and "pass_fds" not in options
    assert options["stderr"] == subprocess.DEVNULL


def test_outside_the_jobs_worker_a_feed_is_refused_and_never_read_here(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def started() -> None:
        raise AssertionError("a process was started")

    stand_in(monkeypatch, started)
    monkeypatch.setattr(feed_fetch, "is_worker", lambda: False)
    with pytest.raises(FeedError, match=r"feeds\.failed: .*did not start"):
        read()

    # And where the user cannot be switched, it is no page either.
    def refused() -> None:
        raise ValueError("lane_worker_identity")

    cleaned = stand_in(monkeypatch, refused)
    with pytest.raises(FeedError, match=r"feeds\.failed: .*did not start"):
        read()
    assert cleaned == ["feeds"]


def test_every_reason_of_the_guard_and_the_largest_page_come_through(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for place, reason in enumerate(REASONS[1:], start=1):
        for status in (0, 404):
            stand_in(monkeypatch, hostile(answer(place, status)))
            assert read() == [FeedPage(reason, status or None)]
    largest = f"say({HEAD.pack(OK, 200, FEED_PAGE_BYTES)!r} + b'x' * {FEED_PAGE_BYTES})"
    stand_in(monkeypatch, hostile(largest))
    assert read(seconds=20) == [FeedPage("ok", 200, b"x" * FEED_PAGE_BYTES)]


@pytest.mark.parametrize(
    "code",
    [
        pytest.param(answer(len(REASONS), 0), id="unknown reason"),
        pytest.param(answer(255, 200, b"{}"), id="unknown reason with a body"),
        pytest.param(answer(OK, 0, b"{}"), id="a page without a status"),
        pytest.param(answer(OK, 500, b"{}"), id="a page with another status"),
        pytest.param(answer(HTTP, 199), id="status too low"),
        pytest.param(answer(HTTP, 65535), id="status too high"),
        pytest.param(answer(HTTP, 500, b"private"), id="a refusal with a body"),
        pytest.param(answer(OK, 200, size=FEED_PAGE_BYTES + 1), id="too long"),
        pytest.param(answer(OK, 200, size=2**32 - 1), id="far too long"),
        pytest.param(answer(OK, 200, b"{", size=2), id="too short"),
        pytest.param("say(b'\\0')", id="half a head"),
        pytest.param("", id="early end"),
        pytest.param("sys.exit(3)", id="early end with a code"),
        pytest.param(answer(OK, 200, b"{}") + "say(b'x')", id="extra byte"),
        pytest.param(answer(OK, 200, b"{}") * 2, id="two answers to one request"),
        pytest.param("say(b'private garbage ' * 9000)", id="garbage"),
        pytest.param("raise SystemExit('private')", id="an error"),
    ],
)
def test_any_other_answer_fails_the_feed_in_words_that_are_ours(
    monkeypatch: pytest.MonkeyPatch, code: str
) -> None:
    cleaned = stand_in(monkeypatch, hostile(code))
    with pytest.raises(FeedError) as refused:
        read()
    assert str(refused.value) == f"feeds.failed: {feed_fetch.BROKEN}"
    assert refused.value.detail == {}
    assert cleaned == ["feeds"] and not feed_fetch.is_stuck()


def test_more_than_was_asked_is_refused_before_the_next_page(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # In one write, so the second is there once the first is read.
    twice = (HEAD.pack(OK, 200, 2) + b"{}") * 2
    stand_in(monkeypatch, hostile(f"say({twice!r})\ntime.sleep(60)"))
    pages: list[FeedPage] = []
    with (
        pytest.raises(FeedError, match=r"feeds\.failed"),
        feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN) as reader,
    ):
        pages.append(reader.page(None, 5))
        pages.append(reader.page("1", 5))
    assert pages == [FeedPage("ok", 200, b"{}")]


@pytest.mark.parametrize(
    "code",
    [
        pytest.param("time.sleep(60)", id="silence"),
        pytest.param(
            "signal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(60)",
            id="ignores a stop",
        ),
        pytest.param(
            f"say({HEAD.pack(OK, 200, 1000)!r})\n"
            "while True:\n    say(b'x')\n    time.sleep(.2)",
            id="a byte at a time",
        ),
    ],
)
def test_a_child_that_hangs_is_left_at_the_workers_own_deadline_and_killed(
    monkeypatch: pytest.MonkeyPatch, code: str
) -> None:
    children: list[subprocess.Popen[bytes]] = []

    def start() -> subprocess.Popen[bytes]:
        children.append(hostile(code)())
        return children[-1]

    stand_in(monkeypatch, start)
    monkeypatch.setattr(feed_fetch, "GRACE_SECONDS", 0.5)
    with pytest.raises(FeedError) as refused:
        read(seconds=1)
    assert str(refused.value) == f"feeds.failed: {feed_fetch.BROKEN}"
    assert children[0].returncode == -9


@pytest.mark.parametrize("ending", [KeyboardInterrupt, RuntimeError, FeedError])
def test_however_the_read_ends_the_child_is_gone(
    monkeypatch: pytest.MonkeyPatch, ending: type[BaseException]
) -> None:
    children: list[subprocess.Popen[bytes]] = []

    def start() -> subprocess.Popen[bytes]:
        children.append(hostile("time.sleep(60)")())
        return children[-1]

    cleaned = stand_in(monkeypatch, start)
    raised = ending("feeds.x", "x") if ending is FeedError else ending("x")
    with (
        pytest.raises(ending) as caught,
        feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN),
    ):
        raise raised
    assert caught.value is raised
    assert children[0].returncode == -9 and cleaned == ["feeds"]


def test_one_that_cannot_be_stopped_is_said_and_no_further_feed_is_read(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    started: list[int] = []

    def start() -> subprocess.Popen[bytes]:
        started.append(1)
        return hostile(answer(OK, 200, b"{}"))()

    def survives(*, lane: str) -> LaneCleanup:
        return LaneCleanup("feeds", False, (4711,))

    stand_in(monkeypatch, start)
    monkeypatch.setattr(feed_fetch, "stop_other_processes", survives)
    for _ in range(2):
        with pytest.raises(FeedError) as refused:
            read()
        assert str(refused.value) == f"feeds.failed: {feed_fetch.STUCK}"
    assert started == [1] and feed_fetch.is_stuck()

    # A worker that is told to stop still stops, and says it all the same.
    monkeypatch.setattr(feed_fetch, "_stuck", threading.Event())
    with (
        pytest.raises(KeyboardInterrupt),
        feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN),
    ):
        raise KeyboardInterrupt
    assert feed_fetch.is_stuck() and feed_fetch.STUCK in capsys.readouterr().err


def test_the_worker_ends_after_it_so_the_supervisor_starts_another(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    taken: list[bool] = []

    def take(*given: object, feeds: bool) -> bool:
        taken.append(feeds)
        if len(taken) == 2:
            feed_fetch._stuck.set()
        return True

    monkeypatch.setattr(feed_fetch, "_stuck", threading.Event())
    for name in ("enter_lane", "load_project", "required"):
        monkeypatch.setattr(cli, name, lambda *given: "")
    monkeypatch.setattr(cli, "stoppable", nullcontext)
    monkeypatch.setattr(cli.psycopg, "connect", lambda *_, **__: nullcontext())
    monkeypatch.setattr(cli, "take_and_run", take)
    with pytest.raises(typer.Exit) as ended:
        cli.feeds_worker()
    assert ended.value.exit_code == 1 and taken == [True, True]


def test_what_a_killed_worker_left_is_stopped_before_a_feed_is_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cleaned = stand_in(monkeypatch, hostile(answer(OK, 200, b"{}")))
    monkeypatch.setattr(feed_fetch, "lane_processes", lambda lane: {4711})
    assert read() == [FeedPage("ok", 200, b"{}")]
    assert cleaned == ["feeds", "feeds"]


def test_the_child_itself_says_nothing_of_a_configuration_it_refuses(
    tmp_path: Path,
) -> None:
    given = {"origin": "https://10.0.0.1", "path": "/feeds", "token": TOKEN}
    ran = subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book_runner.feed_child"],
        input=json.dumps(given).encode() + b"\n",
        capture_output=True,
        env={"PATH": os.defpath},
        cwd=tmp_path,
        timeout=60,
        check=False,
    )
    assert ran.returncode != 0 and ran.stdout == b""
    # identity.start_feed_child gives it no stderr; even there it names no token.
    assert TOKEN.encode() not in ran.stderr
