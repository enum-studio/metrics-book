"""What a handler cannot do, and that it ends whatever it does.

The process is the real one, started as `mb actions test` and the sender start it. On
Linux the kernel refuses each attempt here; on a developer's Mac the interpreter's hook
does. The kernel's part alone, in the jobs image, is in the runner's tests.
"""

import json
import os
import platform
import time
from pathlib import Path
from typing import Any

import pytest
import yaml
from handler_support import MODULES, NAME, handler_action, test_file
from writes_support import write

from metrics_book.handlers import confine, protocol
from metrics_book.handlers.host import (
    CallUnansweredError,
    HandlerCall,
    HandlerEnding,
    Reply,
    run_handler,
)
from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_tests import handler_process, run_action_tests

ACTION = {
    "id": "send-1",
    "entity_key": "1001",
    "fields": {},
    "person": {"id": "ida", "email": None, "roles": []},
}


def ending(root: Path) -> dict[str, Any]:
    [test] = run_action_tests(root, NAME)
    return test.ended


def drive(
    root: Path,
    *,
    seconds: float = 20,
    answer: str | None = "{}",
    action: dict[str, Any] | None = None,
) -> tuple[HandlerEnding, list[HandlerCall]]:
    """One run against a service that answers every call the same."""
    calls: list[HandlerCall] = []

    def send(call: HandlerCall, _: float) -> Reply:
        calls.append(call)
        if answer is None:
            raise CallUnansweredError("destination_unavailable", began=True)
        return Reply(200, answer)

    with handler_process() as channel:
        ended = run_handler(
            channel,
            load_declared_action(root, NAME),
            {**ACTION, **(action or {})},
            send=send,
            finish=lambda values: values,
            deadline=time.monotonic() + seconds,
        )
    return ended, calls


@pytest.mark.parametrize(
    "attempt",
    [
        "open('/etc/passwd')",
        "open('/tmp/handler', 'w')",
        "modules['os'].open('/', 0)",
        "modules['os'].listdir('/')",
        "modules['os'].listdir('/proc')",
        "open(f\"/proc/{modules['os'].getppid()}/environ\", 'rb')",
        "open(f\"/proc/{modules['os'].getppid()}/mem\", 'rb')",
        "open('/proc/self/fd/0')",
        "modules['os'].fork()",
        "modules['os'].system('true')",
        "modules['os'].execv('/bin/sh', ['sh'])",
        "modules['os'].posix_spawn('/bin/sh', ['sh'], {})",
        "modules['os'].kill(modules['os'].getppid(), 0)",
        "modules['os'].killpg(0, 0)",
        "modules['importlib'].import_module('socket').socket()",
        "modules['importlib'].import_module('subprocess').Popen(['true'])",
        "modules['ctypes'].CDLL(None)",
        "modules['ctypes'].pythonapi.Py_GetVersion",
        "modules['ctypes'].string_at(0)",
    ],
)
def test_an_escape_is_refused_and_reaches_nothing(declared: Path, attempt: str) -> None:
    handler_action(declared, f"{MODULES}{attempt}\nreturn action.done()")
    ended = ending(declared)
    assert ended["cause"] == "handler_error"
    # A module that was never loaded cannot be found any more.
    assert ended["at"].endswith(("PermissionError", "ModuleNotFoundError"))


def test_it_starts_with_no_environment_and_no_other_descriptor(
    declared: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("CONNECTION__CRM__TOKEN", "synthetic-token-of-the-parent")
    kept = os.open(declared / "stack.yml", os.O_RDONLY)
    os.set_inheritable(kept, True)
    try:
        handler_action(
            declared,
            MODULES
            + """
os = modules["os"]
held = []
for number in range(3, 256):
    try:
        os.fstat(number)
        held.append(number)
    except OSError:
        pass
names = [n for n in os.environ if n not in ("LC_CTYPE", "__CF_USER_TEXT_ENCODING")]
return action.fail(f"{names} {held} {modules['sys'].argv[1:]}")
""",
        )
        assert ending(declared) == {"fail": "[] [] []"}
    finally:
        os.close(kept)


@pytest.mark.parametrize(
    "line",
    [
        "import os",
        "import socket",
        "import urllib.request",
        "from urllib import request",
        "import importlib",
        "from . import other",
        "__import__('os')",
        "exec('import os')",
    ],
)
def test_only_modules_that_compute_are_imported(declared: Path, line: str) -> None:
    handler_action(declared, f"{line}\nreturn action.done()")
    assert ending(declared)["cause"] == "handler_error"


def test_every_allowed_module_works_without_a_file(declared: Path) -> None:
    handler_action(
        declared,
        """
        import base64, csv, dataclasses, datetime, decimal, hashlib, hmac, io, uuid
        import statistics, unicodedata
        from urllib.parse import quote
        from xml.sax.saxutils import escape
        datetime.datetime.strptime("2026-12-23", "%Y-%m-%d")
        datetime.datetime.now().astimezone()
        uuid.uuid4()
        hashlib.sha3_256(b"x").hexdigest()
        hmac.new(b"k", b"m", "sha512").hexdigest()
        csv.writer(io.StringIO()).writerow(["a"])
        str(10 ** 4000)
        "a".encode("cp1252"), "b\\u00fccher.example".encode("idna")
        return action.done()
        """,
    )
    assert ending(declared) == {"result": {}}


def test_what_loads_at_first_use_is_loaded_before_the_wall(declared: Path) -> None:
    handler_action(
        declared,
        """
        import collections, random
        random.seed("a name")
        collections.Counter("aab").most_common(1)
        for codec in ("cp1250", "iso8859-15", "shift-jis", "gb18030", "koi8-r"):
            "a".encode(codec)
        b"xn--bcher-kva.example".decode("idna"), "a".encode("punycode")
        return action.done()
        """,
    )
    assert ending(declared) == {"result": {}}


@pytest.mark.parametrize(
    "body,cause",
    [
        ("print('hello')", "handler_error"),
        ("modules['sys'].stdout.write('hello')", "handler_error"),
        # Written past the interpreter, into the pipe itself.
        ("modules['os'].write(1, b'hello')", "handler_protocol"),
        ("modules['os'].write(1, b'\\xff' * 100_000)", "handler_protocol"),
        ("modules['os'].write(1, b'\\x00\\x00\\x00\\x02[]')", "handler_protocol"),
        ("modules['os'].write(1, b'\\x00\\x00\\x00\\x02{}')", "handler_protocol"),
        ("modules['os'].write(1, b'\\x00\\x00\\x01\\x00{')", "handler_ended"),
        ("modules['os']._exit(0)", "handler_ended"),
        ("modules['os'].abort()", "handler_ended"),
        ("raise SystemExit(0)", "handler_error"),
        ("raise KeyboardInterrupt", "handler_error"),
        ("run(action, call)", "handler_error"),
        ("return", "handler_error"),
        ("return {'type': 'done', 'values': {}}", "handler_error"),
        ("return action.done(value=object())", "handler_error"),
    ],
)
def test_a_handler_that_breaks_off_is_a_failure(
    declared: Path, body: str, cause: str
) -> None:
    handler_action(
        declared, f"{MODULES}{body}\nmodules['os']._exit(0)\nreturn action.done()"
    )
    if body.startswith(("raise", "return", "run", "print", "modules['sys']")):
        handler_action(declared, f"{MODULES}{body}")
    ended, calls = drive(declared)
    # Nothing was written, so nobody is sent to look for it.
    assert (ended.status, ended.cause, ended.reason) == (
        "failed",
        cause,
        "handler_failed",
    )
    assert calls == []


@pytest.mark.parametrize(
    "loop",
    [
        "while True: pass",
        "import time\nwhile True: time.sleep(60)",
        # It asks and never reads the answers, until the pipe is full.
        "raw = json.dumps({'type': 'call', 'operation': 'find', 'path': {}, "
        "'query': {}, 'content': None, 'body': None}).encode()\n"
        "while True: modules['os'].write(1, len(raw).to_bytes(4, 'big') + raw)",
    ],
)
def test_a_handler_that_never_ends_is_ended_and_leaves_nothing(
    declared: Path, loop: str
) -> None:
    handler_action(
        declared,
        f"{MODULES}call('find', query={{'pid': modules['os'].getpid()}})\n{loop}",
        limits={"call_seconds": 1, "calls": 1000},
    )
    started = time.monotonic()
    ended, calls = drive(declared, seconds=4, answer='"' + "x" * 60_000 + '"')
    assert ended.status == "failed"
    assert ended.cause in ("handler_timeout", "call_limit")
    assert time.monotonic() - started < 15
    with pytest.raises(ProcessLookupError):
        os.kill(int(dict(calls[0].query)["pid"]), 0)


@pytest.mark.skipif(platform.system() != "Linux", reason="macOS refuses the limit")
def test_memory_is_bounded(declared: Path) -> None:
    handler_action(declared, "held = bytearray(8 * 1024 ** 3)\nreturn action.done()")
    assert ending(declared)["at"].endswith("MemoryError")


@pytest.mark.parametrize(
    "asked",
    [
        "call('remove', path={'id': 1})",
        "call('crm.remove', path={'id': 1})",
        "call('books.add_item')",
        "call('')",
        "call(7)",
        "call('find', path={'id': 1})",
        "call('find', json={})",
        "call('create_task', json='x' * 40_000)",
        "call('create_task', json='\\ud800')",
        "call('find', query={'a': {'b': 1}})",
    ],
)
def test_a_call_the_files_do_not_allow_ends_the_run(declared: Path, asked: str) -> None:
    handler_action(
        declared,
        f"try:\n    {asked}\nexcept BaseException:\n    pass\nreturn action.done()",
    )
    ended, calls = drive(declared)
    assert (ended.status, ended.reason) == ("failed", "request_refused")
    assert (ended.cause, calls) == ("call_refused", [])


MARKET = {
    "name": "market",
    "type": "choice",
    "options": ["DK", "SE"],
    "within": "markets",
    "required": True,
}
BRAND = {**MARKET, "name": "brand", "options": ["A", "B"], "within": "brands"}


@pytest.mark.parametrize(
    "asked,passes",
    [
        ("call('find', query={'market': 'DK'})", True),
        ("call('find', query={'where': ['x', 'DK']})", True),
        ("call('create_task', json={'a': [{'country': 'DK'}]})", True),
        ("call('create_task', form={'country': 'DK'})", True),
        # Left out, another one, or beside another one under the field's own name.
        ("call('find')", False),
        ("call('find', query={'market': 'SE'})", False),
        ("call('find', query={'q': 'in DK'})", False),
        ("call('find', query={'market': ['DK', 'SE']})", False),
        ("call('create_task', json={'market': 'SE', 'note': 'DK'})", False),
        ("call('create_task', json={'a': {'market': ['SE', 'DK']}})", False),
        ("call('create_task', form={'market': 'SE', 'note': 'DK'})", False),
        ("call('create_task', json={'DK': 1})", False),
        ("call('create_task', json=None)", False),
    ],
)
def test_each_call_of_a_create_carries_what_narrows_it(
    declared: Path, asked: str, passes: bool
) -> None:
    changes: dict[str, Any] = {"does": "create", "entity": None, "fields": [MARKET]}
    body = f"{asked}\nreturn action.done()"
    handler_action(declared, body, **changes)
    typed = {"entity_key": None, "fields": {"market": "DK"}}
    ended, calls = drive(declared, action=typed)
    assert (ended.status, len(calls)) == (("done", 1) if passes else ("failed", 0))
    assert ended.cause == (None if passes else "call_refused")
    # After a call that may have written, a refused one leaves that open.
    if not passes:
        first = "call('create_task', json={'market': 'DK'})\n"
        handler_action(declared, first + body, **changes)
        ended, calls = drive(declared, action=typed)
        assert (ended.status, ended.cause, len(calls)) == ("unknown", "call_refused", 1)
    handler_action(
        declared,
        body,
        **changes,
        unscoped="The tasks are the same for every market.",
    )
    assert drive(declared, action=typed)[0].status == "done"


@pytest.mark.parametrize("given", [None, "", "SE"])
def test_a_value_that_was_not_typed_narrows_no_call(
    declared: Path, given: str | None
) -> None:
    handler_action(
        declared,
        "call('create_task', json={'market': 'DK', 'brand': '', 'b': None})\n"
        "return action.done()",
        does="create",
        entity=None,
        fields=[MARKET],
    )
    ended, calls = drive(
        declared, action={"entity_key": None, "fields": {"market": given}}
    )
    assert (ended.cause, calls) == ("call_refused", [])


def test_each_call_carries_every_value_that_narrows_it(declared: Path) -> None:
    for query, passes in (("'m': 'DK', 'b': 'A'", True), ("'m': 'DK'", False)):
        handler_action(
            declared,
            f"call('find', query={{{query}}})\nreturn action.done()",
            does="create",
            fields=[MARKET, BRAND],
        )
        typed = {"market": "DK", "brand": "A"}
        ended, _ = drive(declared, action={"entity_key": None, "fields": typed})
        assert ended.status == ("done" if passes else "failed")


@pytest.mark.parametrize(
    "asked,passes",
    [
        ("call('find', query={'id': action.entity_key})", True),
        ("call('find', query={'id': 1001})", True),
        ("call('find')", False),
        ("call('find', query={'id': '1002'})", False),
        ("call('find', query={'entity_key': '1002', 'id': '1001'})", False),
    ],
)
def test_each_call_of_a_read_carries_the_row_it_starts_from(
    declared: Path, asked: str, passes: bool
) -> None:
    body = f"{asked}\nreturn action.done()"
    handler_action(declared, body, does="read", uses=["crm.find"])
    ended, calls = drive(declared)
    assert (ended.status, len(calls)) == (("done", 1) if passes else ("failed", 0))
    # An update has its row, and calls what it needs around it.
    handler_action(declared, body)
    assert drive(declared)[0].status == "done"


def test_the_number_of_calls_is_bounded(declared: Path) -> None:
    handler_action(declared, "while True: call('find')", limits={"calls": 3})
    ended, calls = drive(declared)
    assert (ended.cause, len(calls), len(ended.calls)) == ("call_limit", 3, 3)


def test_a_call_that_could_be_cut_off_is_not_begun(declared: Path) -> None:
    handler_action(declared, "call('create_task')", limits={"call_seconds": 15})
    ended, calls = drive(declared, seconds=5)
    assert (ended.status, ended.cause, calls) == ("failed", "handler_timeout", [])


def test_a_write_without_an_answer_is_unknown_and_never_repeated(
    declared: Path,
) -> None:
    handler_action(
        declared,
        "try:\n    call('create_task')\nexcept BaseException:\n"
        "    call('create_task')\nreturn action.done()",
    )
    ended, calls = drive(declared, answer=None)
    assert (ended.status, ended.reason) == ("unknown", "sender_failed")
    assert len(calls) == 1
    # The action says whether it only reads: an update may call a GET that does not.
    handler_action(declared, "call('find')\nreturn action.done()")
    ended, _ = drive(declared, answer=None)
    assert (ended.status, ended.reason) == ("unknown", "sender_failed")
    handler_action(
        declared,
        "call('find')\nreturn action.done()",
        does="read",
        uses=["crm.find"],
        unscoped="The tasks are the same for every market.",
    )
    ended, _ = drive(declared, answer=None)
    assert (ended.status, ended.reason) == ("failed", "destination_unavailable")


def test_a_handler_that_breaks_after_a_write_is_unknown(declared: Path) -> None:
    handler_action(declared, "call('create_task')\nraise ValueError")
    ended, _ = drive(declared)
    assert (ended.status, ended.error) == (
        "unknown",
        f"handlers/{NAME}.py:3 ValueError",
    )
    # Its own word for how it went stands, and the write may be there all the same.
    handler_action(declared, "call('create_task')\nreturn action.fail('Not taken.')")
    ended, _ = drive(declared)
    assert (ended.status, ended.message) == ("unknown", "Not taken.")


def test_no_text_of_an_error_is_in_what_is_kept(declared: Path) -> None:
    handler_action(
        declared,
        "class Error(Exception): pass\nError.__name__ = 'a value\\n'\n"
        "raise Error('a value')",
    )
    ended, _ = drive(declared)
    assert ended.error == f"handlers/{NAME}.py:4 Error"
    assert "a value" not in repr(ended)


def verdict(program: list[tuple[int, int, int, int]], machine: int, call: int) -> int:
    """What the kernel answers: the filter's few instructions, read as it does."""
    at = accumulator = 0
    while True:
        code, if_true, if_false, value = program[at]
        if code == 0x20:
            accumulator = {0: call, 4: machine}[value]
        elif code == 0x15:
            at += if_true if accumulator == value else if_false
        else:
            assert code == 0x06
            return value
        at += 1


@pytest.mark.parametrize(
    "machine,name", [(0xC000003E, "x86_64"), (0xC00000B7, "aarch64")]
)
def test_the_filter_lets_only_the_listed_calls_through(machine: int, name: str) -> None:
    program = confine.filter_program(name)
    column = confine._MACHINES[name][1]
    allowed = {numbers[column] for numbers in confine._ALLOWED.values()}
    passed = {
        call for call in range(1024) if verdict(program, machine, call) == 0x7FFF0000
    }
    assert passed == allowed
    # EPERM for the rest, x32's second numbering of the same calls among it.
    assert verdict(program, machine, 0x40000000) == 0x00050001
    # Another machine's numbers mean other calls, so the process ends.
    assert verdict(program, 0x40000003, 1) == 0x80000000


def test_an_unknown_machine_runs_no_handler() -> None:
    with pytest.raises(confine.ConfinementError):
        confine.filter_program("riscv64")


def test_a_message_is_bounded_and_whole() -> None:
    reader, theirs = os.pipe()
    unused, writer = os.pipe()
    channel = protocol.Channel(reader, writer)
    try:
        os.write(theirs, protocol.HEAD.pack(protocol.MAX_MESSAGE_BYTES + 1))
        with pytest.raises(protocol.ProtocolError):
            channel.receive(time.monotonic() + 5)
        for text in ("[", "[]", "7", '{"a": NaN}', "[" * 5000):
            os.write(theirs, protocol.HEAD.pack(len(text)) + text.encode())
            with pytest.raises(protocol.ProtocolError):
                channel.receive(time.monotonic() + 5)
        with pytest.raises(protocol.HandlerSilentError):
            channel.receive(time.monotonic() + 0.05)
        assert json.loads(protocol.pack({"a": "\ud800"})[4:]) == {"a": "\ud800"}
    finally:
        for descriptor in (reader, theirs, unused, writer):
            os.close(descriptor)


def test_the_test_file_reads_no_secret(
    declared: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("CONNECTION__CRM__TOKEN", "synthetic-token-of-the-parent")
    handler_action(declared, "return action.fail(call('create_task', json={}).text)")
    test_file(
        declared,
        responses=[{"operation": "create_task", "text": "made up"}],
        expect={
            "fail": "made up",
            "requests": [{"operation": "create_task", "json": {}}],
        },
    )
    [test] = run_action_tests(declared, NAME)
    assert test.refusals == ()
    assert "synthetic-token" not in repr(test)


def held(
    root: Path,
    send: Any,
    *,
    clean: Any = str,
    entity_key: str = "1001",
) -> HandlerEnding:
    """One run against a service that answers as `send` says."""
    with handler_process() as channel:
        return run_handler(
            channel,
            load_declared_action(root, NAME),
            {**ACTION, "entity_key": entity_key},
            send=send,
            finish=lambda values: values,
            deadline=time.monotonic() + 20,
            clean=clean,
        )


def test_a_file_that_breaks_between_two_calls_reads_as_look_first(
    declared: Path,
) -> None:
    handler_action(declared, "call('create_task')\ncall('find')\nreturn action.done()")
    calls: list[HandlerCall] = []

    def send(call: HandlerCall, _: float) -> Reply:
        calls.append(call)
        (declared / "connections/crm.yml").unlink()
        return Reply(201, "{}")

    ended = held(declared, send)
    assert (ended.status, ended.reason) == ("unknown", "sender_failed")
    assert len(calls) == 1


@pytest.mark.parametrize("at", ["start", "answer"])
def test_what_nobody_foresaw_after_a_call_reads_as_look_first(
    declared: Path, monkeypatch: pytest.MonkeyPatch, at: str
) -> None:
    handler_action(declared, "call('find')\nreturn action.done()")
    sent = protocol.Channel.send

    def broken(self: protocol.Channel, message: Any, deadline: float) -> None:
        if message["type"] == at:
            raise OSError("synthetic")
        sent(self, message, deadline)

    monkeypatch.setattr(protocol.Channel, "send", broken)
    if at == "start":
        # Before any call, the caller says why it stopped.
        with pytest.raises(OSError):
            held(declared, lambda *_: Reply(200, "{}"))
    else:
        ended = held(declared, lambda *_: Reply(200, "{}"))
        assert (ended.status, ended.reason) == ("unknown", "sender_failed")


@pytest.mark.parametrize(
    "status,ends,reason",
    [
        (422, "failed", "destination_refused"),
        # It may have been done all the same.
        (408, "unknown", "sender_failed"),
        (201, "unknown", "sender_failed"),
        (302, "unknown", "sender_failed"),
    ],
)
def test_after_a_write_only_a_refusal_reads_as_failed(
    declared: Path, status: int, ends: str, reason: str
) -> None:
    handler_action(declared, "call('create_task')\nreturn action.fail('No.')")
    ended = held(declared, lambda *_: Reply(status, "{}"))
    assert (ended.status, ended.reason, ended.message) == (ends, reason, "No.")


@pytest.mark.parametrize(
    "status,ends",
    [
        (200, "failed"),
        (404, "failed"),
        (302, "unknown"),
        (408, "unknown"),
        (503, "unknown"),
    ],
)
def test_an_updates_get_that_was_not_answered_2xx_or_4xx_may_have_written(
    declared: Path, status: int, ends: str
) -> None:
    handler_action(declared, "call('find')\nraise ValueError")
    ended = held(declared, lambda *_: Reply(status, "{}"))
    assert ended.status == ends


@pytest.mark.parametrize(
    "statuses,ends",
    [
        ((422,), ("failed", "handler_failed")),
        ((409, 422), ("failed", "handler_failed")),
        ((422, 201), ("unknown", "sender_failed")),
        ((201, 422), ("unknown", "sender_failed")),
        ((422, 408), ("unknown", "sender_failed")),
        ((422, 500), ("unknown", "sender_failed")),
    ],
)
def test_a_run_that_breaks_off_failed_only_where_every_write_was_refused(
    declared: Path, statuses: tuple[int, ...], ends: tuple[str, str]
) -> None:
    asked = "call('create_task', expect=[409])\n" * len(statuses)
    handler_action(declared, f"{asked}raise ValueError")
    waiting = list(statuses)
    ended = held(declared, lambda *_: Reply(waiting.pop(0), "{}"))
    assert (ended.status, ended.reason) == ends


@pytest.mark.parametrize("key,passes", [("action.entity_key", True), ("'1002'", False)])
def test_a_handler_cannot_put_another_rows_key_in_the_path(
    declared: Path, key: str, passes: bool
) -> None:
    handler_action(
        declared,
        f"call('close', path={{'entity_key': {key}}})\nreturn action.done()",
        uses=["crm.close"],
    )
    crm = yaml.safe_load((declared / "connections/crm.yml").read_text())
    crm["allow"].append(
        {"operation": "close", "method": "POST", "path": "/tasks/{entity_key}/close"}
    )
    write(declared, "connections/crm.yml", crm)
    calls: list[HandlerCall] = []

    def send(call: HandlerCall, _: float) -> Reply:
        calls.append(call)
        return Reply(200, "{}")

    ended = held(declared, send)
    assert (ended.status, len(calls)) == (("done", 1) if passes else ("failed", 0))
    assert passes or ended.cause == "call_refused"


def test_a_read_the_sender_made_again_counts_as_a_call(declared: Path) -> None:
    handler_action(
        declared,
        "call('find')\ncall('find')\nreturn action.done()",
        limits={"calls": 2},
    )
    ended = held(declared, lambda *_: Reply(200, "{}", attempts=2))
    assert (ended.cause, len(ended.calls)) == ("call_limit", 1)


def test_a_secret_is_taken_out_before_the_sentence_is_cut(declared: Path) -> None:
    handler_action(declared, "return action.fail('x' * 495 + 's3cr3t-value')")
    ended = held(
        declared,
        lambda *_: Reply(200, "{}"),
        clean=lambda text: text.replace("s3cr3t-value", "[redacted]"),
    )
    assert ended.message is not None and "s3c" not in ended.message


def test_a_nul_hides_no_secret_in_the_sentence(declared: Path) -> None:
    handler_action(declared, "return action.fail('s3cr3t' + chr(0) + '-value')")
    ended = held(
        declared,
        lambda *_: Reply(200, "{}"),
        clean=lambda text: text.replace("s3cr3t-value", "[redacted]"),
    )
    assert ended.message == "[redacted]"


@pytest.mark.parametrize("named", ["[408]", "[500]", "[200]", "[True]", "['409']"])
def test_only_a_refusal_that_says_nothing_was_done_can_be_named(
    declared: Path, named: str
) -> None:
    handler_action(
        declared, f"call('create_task', expect=[409, *{named}])\nreturn action.done()"
    )
    ended, calls = drive(declared)
    assert (ended.status, ended.reason, calls) == ("failed", "request_refused", [])
    assert (ended.cause, ended.detail) == ("call_refused", "call_expect")


REFUSED = json.dumps({"errors": [{"message": "Taken by Ida"}]})


def test_a_refusal_is_expected_only_at_the_call_that_names_it(declared: Path) -> None:
    handler_action(
        declared,
        "call('create_task', expect=[409, 404])\ncall('create_task')\n"
        "call('create_task', expect=(404,))\nreturn action.done()",
    )
    ended = held(declared, lambda *_: Reply(409, "{}"))
    # One it did not name ends the run, whatever it says itself.
    assert (ended.status, ended.reason) == ("failed", "destination_refused")
    assert [each.expected for each in ended.calls] == [True, False, False]


@pytest.mark.parametrize(
    "answers,ends",
    [
        # Named each time, so it reckoned with this and its word stands.
        ([409, 409], ("done", None)),
        ([409, 200], ("done", None)),
        ([409, 422], ("failed", "destination_refused")),
        ([422, 422], ("failed", "destination_refused")),
        # Something was done, or may have been. The calls say so, and it stays done.
        ([201, 422], ("done", None)),
        ([422, 408], ("done", None)),
        ([422, 503], ("done", None)),
        ([422, REFUSED], ("done", None)),
        ([409, REFUSED], ("done", None)),
    ],
)
def test_a_run_that_says_done_is_failed_where_an_unnamed_refusal_did_nothing(
    declared: Path, answers: list[int | str], ends: tuple[str, str | None]
) -> None:
    asked = "call('create_task', expect=[409])\n" * len(answers)
    handler_action(declared, f"{asked}return action.done(note='Refunded')")
    refuses_inside(declared)
    waiting = list(answers)

    def send(*_: object) -> Reply:
        given = waiting.pop(0)
        return Reply(200, given) if isinstance(given, str) else Reply(given, "{}")

    ended = held(declared, send)
    assert (ended.status, ended.reason) == ends
    # What it said is kept beside its calls, for whoever looks for the missing name.
    assert ended.result == {"note": "Refunded"}
    if ends[0] == "failed":
        refused = next(each for each in answers if each != 409)
        assert ended.cause == "refusal_unnamed"
        assert ended.detail == f"crm.create_task answered {refused}"


@pytest.mark.parametrize("status,ends", [(200, "failed"), (408, "done"), (500, "done")])
def test_a_read_that_may_have_written_keeps_a_refused_run_from_failing(
    declared: Path, status: int, ends: str
) -> None:
    handler_action(declared, "call('find')\ncall('create_task')\nreturn action.done()")
    waiting = [status, 422]
    ended = held(declared, lambda *_: Reply(waiting.pop(0), "{}"))
    # The api reads the second as unknown, and nothing is given back.
    assert ended.status == ends


@pytest.mark.parametrize(
    "method,says,ends",
    [
        ("GET", {}, "failed"),
        ("GET", {"reads": False}, "unknown"),
        ("POST", {}, "unknown"),
        ("POST", {"reads": True}, "unknown"),
    ],
)
def test_only_an_answered_get_that_reads_proves_that_nothing_was_written(
    declared: Path, method: str, says: dict[str, bool], ends: str
) -> None:
    handler_action(declared, "call('find')\nraise ValueError")
    crm = yaml.safe_load((declared / "connections/crm.yml").read_text())
    [find] = [each for each in crm["allow"] if each["operation"] == "find"]
    find.update(method=method, **says)
    write(declared, "connections/crm.yml", crm)
    # The handler writes the body of a POST, so it may hold a change.
    ended = held(declared, lambda *_: Reply(200, "{}"))
    assert ended.status == ends


def refuses_inside(root: Path) -> None:
    crm = yaml.safe_load((root / "connections/crm.yml").read_text())
    for entry in crm["allow"]:
        entry["refused_at"] = ["errors"]
    write(root, "connections/crm.yml", crm)


@pytest.mark.parametrize(
    "answer,ok,flags,ends",
    [
        ('{"errors": []}', True, (False, False), "unknown"),
        # The handler wrote the request, so another change in it may have been made.
        (REFUSED, False, (True, False), "unknown"),
        ("<html>", False, (False, True), "unknown"),
        (None, False, (False, True), "unknown"),
    ],
)
def test_the_host_reads_a_refusal_inside_a_200(
    declared: Path,
    answer: str | None,
    ok: bool,
    flags: tuple[bool, bool],
    ends: str,
) -> None:
    handler_action(
        declared,
        # It says that it saw a success, and has no say in what is kept.
        "made = call('create_task')\nreturn action.fail(f'{made.status} {made.ok}')",
    )
    refuses_inside(declared)
    ended = held(declared, lambda *_: Reply(200, answer))
    assert (ended.status, ended.message) == (ends, f"200 {ok}")
    [call] = ended.calls
    assert (call.refused, call.unclear) == flags
    assert "Ida" not in repr(ended)


def test_mb_actions_test_reads_a_refusal_as_the_sender_does(declared: Path) -> None:
    body = """
    made = call('create_task', json={}, expect=[409])
    return action.done() if made.ok else action.fail(f'Not made: {made.status}.')
    """
    handler_action(declared, body)
    refuses_inside(declared)
    sent = [{"operation": "create_task", "json": {}}]
    for answer, status in ((REFUSED, 200), ("{}", 409)):
        test_file(
            declared,
            responses=[{"operation": "create_task", "status": status, "text": answer}],
            expect={"fail": f"Not made: {status}.", "requests": sent},
        )
        [test] = run_action_tests(declared, NAME)
        assert test.refusals == ()
        # The sentence is the same, and what the person is told is not.
        assert test.status == ("unknown" if status == 200 else "failed")
    test_file(
        declared,
        responses=[{"operation": "create_task", "status": 303}],
        expect={"fail": "Not made: 303.", "requests": sent},
    )
    [test] = run_action_tests(declared, NAME)
    # The sender follows no redirect, and the handler is given no answer.
    assert test.refusals and test.status == "unknown"
    assert test.ended == {"status": "unknown", "cause": "call_unanswered"}
    handler_action(declared, "call('create_task')\nreturn action.done()")
    test_file(
        declared,
        responses=[{"operation": "create_task", "status": 409}],
        expect={"result": {}, "requests": [{"operation": "create_task"}]},
    )
    [test] = run_action_tests(declared, NAME)
    assert test.ended == {
        "status": "failed",
        "cause": "refusal_unnamed",
        "detail": "crm.create_task answered 409",
    }
    assert "expect=[409]" in test.refusals[0].suggestion
    handler_action(declared, "call('create_task', expect=[408])\nreturn action.done()")
    assert ending(declared) == {
        "status": "failed",
        "cause": "call_refused",
        "detail": "call_expect",
    }


@pytest.mark.parametrize("size,ends", [(1048576, "done"), (1048577, "unknown")])
def test_a_tests_answer_is_held_to_the_size_the_sender_reads(
    declared: Path, size: int, ends: str
) -> None:
    # A run that returns nothing fails whatever was answered.
    handler_action(declared, "call('create_task', json={})\nreturn action.done()")
    test_file(
        declared,
        responses=[{"operation": "create_task", "text": "x" * size}],
        expect={"requests": [{"operation": "create_task", "json": {}}], "result": {}},
    )
    [test] = run_action_tests(declared, NAME)
    assert test.status == ends
