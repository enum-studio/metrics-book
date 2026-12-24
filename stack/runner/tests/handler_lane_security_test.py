"""The sender makes a handler's calls, and keeps from it what the calls carry.

The handler runs in its real process, the calls go over real TLS and the send is a real
row. Only the api's half of the database, which keeps how a run ended, is made here.
"""

import base64
import html
import json
import subprocess
from collections.abc import Callable, Mapping
from pathlib import Path
from textwrap import dedent, indent
from types import SimpleNamespace
from typing import Any
from urllib.parse import quote, quote_plus

import psycopg
import pytest
import yaml
from action_lane_security_test import (
    declare_action,
    enqueue,
    operation_project,
    pause,
    redeclare,
)
from connection_sign_in_security_test import (
    CREDENTIALS as SIGN_IN,
)
from connection_sign_in_security_test import (
    FETCHED,
    Service,
    client_credentials,
    service,
    tls,
    token_answer,
)
from sync_sender_security_test import (
    TOKEN,
    Handler,
    Receiver,
    dial,
    https,
    transport,
)

from metrics_book.handlers import host
from metrics_book.project import ProjectError, load_project
from metrics_book.project.action_kinds import DeclaredAction, load_declared_action
from metrics_book.project.action_tests import handler_process
from metrics_book.project.connection_operations import load_connection_operation
from metrics_book.secrets.redact import redactor
from metrics_book_runner import (
    action_lane,
    context,
    descendants,
    handler_lane,
    identity,
    sync_sender,
    sync_worker,
)
from metrics_book_runner.action_lane import deliver_pending
from metrics_book_runner.answer_text import without_credentials
from metrics_book_runner.context import action_environment
from metrics_book_runner.credential_forms import answer_forms
from metrics_book_runner.sync_worker import handler_of

__all__ = ["dial", "https", "service", "tls", "transport"]

CREDENTIALS = {"CONNECTION__CRM__TOKEN": TOKEN}
HANDLER = "create_task"
FIND = {"operation": "find", "method": "GET", "path": "/tasks"}
CREATE = {"operation": "create", "method": "POST", "path": "/tasks/{list}"}
REMOVE = {"operation": "remove", "method": "DELETE", "path": "/tasks/{id}"}


def handler(root: Path, body: str, **changes: Any) -> Path:
    """An action over three operations of crm, whose handler has `body` in run."""
    (root / "handlers").mkdir(exist_ok=True)
    (root / f"handlers/{HANDLER}.py").write_text(
        "def run(action, call):\n" + indent(dedent(body).strip(), "    ") + "\n"
    )
    settings: dict[str, Any] = {
        "target": {"connection": "crm", "handler": HANDLER},
        "does": "update",
        "uses": ["find", "create"],
        **changes,
    }
    declare_action(root, **settings)
    return root


def crm(folder: Path, body: str, **changes: Any) -> Path:
    folder.mkdir(exist_ok=True)
    root = operation_project(folder / "project")
    redeclare(root, allow=[FIND, CREATE, REMOVE])
    return handler(root, body, **changes)


def ran(
    database,
    root: Path,
    credentials: Mapping[str, str] = CREDENTIALS,
    *,
    digest: str | None = None,
    given: Mapping[str, Any] | None = None,
) -> tuple[tuple[str, str | None], Any, dict[str, Any] | None]:
    """One send of the action: its row, its result and how the run ended."""
    bound = digest or load_declared_action(root, HANDLER).digest
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, bound)
        if given is not None:
            connection.execute(
                "select public.action_send_row_keep(%s,%s::jsonb,%s)",
                (send_id, json.dumps(given), "d" * 64),
            )
        with handler_process() as channel:
            assert deliver_pending(
                connection, root, send_id, credentials, channel=channel
            )
        assert connection.execute("select from action_send_row").fetchall() == []
        row = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
        kept = connection.execute(
            "select result,run from action_send_result where send_id=%s", (send_id,)
        ).fetchone()
    assert row is not None
    return row, *(kept or (None, None))


def answers(monkeypatch: pytest.MonkeyPatch, *given: tuple[int, bytes] | None) -> None:
    """What the service answers, in order, whatever the method. None: it hangs up."""
    waiting = list(given)

    def respond(self: Handler) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        self.server.requests.append(
            (self.command, self.path, dict(self.headers), self.rfile.read(length))
        )
        answer = waiting.pop(0)
        if answer is None:
            self.close_connection = True
            return
        self.send_response(answer[0])
        self.send_header("Content-Length", str(len(answer[1])))
        self.end_headers()
        self.wfile.write(answer[1])

    for method in ("GET", "POST", "DELETE"):
        monkeypatch.setattr(Handler, f"do_{method}", respond, raising=False)


def test_several_calls_make_one_action(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path,
        """
        found = call("find", query={"title": action.fields["note"], "page": [1, 2]})
        if found.status != 404:
            return action.fail("There already.")
        made = call("create", path={"list": "a/b"}, json={"id": action.entity_key})
        call("crm.create", path={"list": 7}, form={"by": action.person.id, "x": "a b"})
        return action.done(task=made.json["id"], price=made.json["price"], kept=True)
        """,
        result=[
            {"name": "task", "type": "text", "max": 20},
            {"name": "price", "type": "number"},
            {"name": "kept", "type": "bool"},
            {"name": "page", "type": "url"},
        ],
    )
    answers(monkeypatch, (404, b"no"), (201, b'{"id":"t1","price":10.50}'), (204, b""))
    row, result, run = ran(database, root)
    assert row == ("done", None)
    assert result == {"task": "t1", "price": "10.5", "kept": True, "page": None}
    first, second, third = transport.requests
    assert (first[0], first[1], first[3]) == (
        "GET",
        "/tasks?title=hello&page=1&page=2",
        b"",
    )
    assert (second[0], second[1], second[3]) == (
        "POST",
        "/tasks/a%2Fb",
        b'{"id": "entity"}',
    )
    assert third[1] == "/tasks/7"
    assert third[2]["Content-Type"] == "application/x-www-form-urlencoded"
    assert third[3] == b"by=action_fixture&x=a+b"
    assert {request[2]["Authorization"] for request in transport.requests} == {
        f"Bearer {TOKEN}"
    }
    assert run is not None
    assert [(each["operation"], each["status"]) for each in run["calls"]] == [
        ("crm.find", 404),
        ("crm.create", 201),
        ("crm.create", 204),
    ]
    # Which of them write is the connection's word, never the handler's.
    assert [each["write"] for each in run["calls"]] == [False, True, True]
    assert set(run["calls"][0]) == {
        *("operation", "status", "ms", "write", "started"),
        *("expected", "refused", "unclear"),
    }


COLUMNS = ["fixture.title", "fixture.price"]
FROM_ROW = """
row = action.row
json = {"title": row["fixture.title"], "price": row["fixture.price"]}
call("create", path={"list": "a"}, json=json)
return action.done()
"""


def test_a_handler_sends_what_the_api_read_of_the_row(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(tmp_path, FROM_ROW, from_row=COLUMNS)
    answers(monkeypatch, (201, b"{}"))
    given = {"fixture.title": "Crimson mug 7341", "fixture.price": None}
    row, _, run = ran(database, root, given=given)
    assert row == ("done", None)
    [request] = transport.requests
    assert json.loads(request[3]) == {"title": "Crimson mug 7341", "price": None}
    # How it went says nothing of the values.
    assert "Crimson" not in json.dumps(run)


@pytest.mark.parametrize(
    "given",
    [
        None,
        {"fixture.title": "a"},
        {"fixture.title": "a", "fixture.price": "1", "fixture.cost": "2"},
        {"fixture.title": "a", "fixture.cost": "1"},
    ],
)
def test_a_send_with_other_columns_than_the_file_lists_is_not_sent(
    given: dict[str, Any] | None, tmp_path: Path, database, transport: Receiver
) -> None:
    root = crm(tmp_path, FROM_ROW, from_row=COLUMNS)
    row, _, _ = ran(database, root, given=given)
    assert row[0] == "failed"
    assert transport.requests == []


SPLIT = json.dumps("".join(f"\\u{ord(letter):04x}" for letter in TOKEN)).replace(
    "\\\\", "\\"
)


@pytest.mark.parametrize(
    "answer",
    [
        TOKEN.encode(),
        f"Bearer {TOKEN}".encode(),
        quote(TOKEN, safe="").encode(),
        quote_plus(TOKEN).encode(),
        html.escape(TOKEN).encode(),
        TOKEN.encode().hex().encode(),
        TOKEN.encode().hex().upper().encode(),
        base64.b64encode(TOKEN.encode()),
        base64.urlsafe_b64encode(TOKEN.encode()),
        base64.b64encode(f"u:{TOKEN}".encode()),
        base64.b64encode(f"us:{TOKEN}:more".encode()),
        base64.b64encode(f"use:{TOKEN}".encode()),
        json.dumps({"a": [{"b": f"x{TOKEN}x"}]}).encode(),
        json.dumps({TOKEN: 1}).encode(),
        json.dumps({"nested": json.dumps({"a": TOKEN})}).encode(),
        f'{{"a": {SPLIT}}}'.encode(),
        # The parser keeps the last of two names, so the first must go as well.
        f'{{"a": "{TOKEN}", "a": "plain"}}'.encode(),
        # Escaped where the whole body is not one JSON document.
        b"\xef\xbb\xbf" + f'{{"a": {SPLIT}}}'.encode(),
        f'{{"a": {SPLIT}}}\n{{"b": 1}}'.encode(),
        ('<script>var a = "' + TOKEN.replace("/", "\\/") + '"</script>').encode(),
        json.dumps({"a": '{"b": "' + TOKEN.replace("/", "\\/") + '"}'}).encode(),
    ],
)
@pytest.mark.parametrize("status", [200, 500])
def test_the_secret_reaches_no_handler_in_any_form(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    answer: bytes,
    status: int,
) -> None:
    # Backwards, so nothing that leaves the handler could be what took it out.
    root = crm(
        tmp_path,
        "return action.done(text=call('find').text[::-1])",
        result=[{"name": "text", "type": "text", "max": 5000}],
    )
    answers(monkeypatch, (status, answer))
    row, result, _ = ran(database, root)
    assert row == ("done", None)
    seen = result["text"][::-1]
    assert "[redacted]" in seen or seen == '{"a": "plain"}'
    written = seen + seen.encode().decode("unicode_escape", "ignore")
    raw = TOKEN.encode()
    core = base64.b64encode(raw).decode()[4:-4]
    for form in (TOKEN, quote(TOKEN, safe=""), raw.hex(), raw.hex().upper(), core):
        assert form not in written


def test_what_leaves_the_handler_is_cleaned_as_well(
    tmp_path: Path, database, transport: Receiver
) -> None:
    # A handler that was given the value by its author's mistake.
    root = crm(tmp_path, f"return action.fail('It is {TOKEN}')")
    row, _, run = ran(database, root)
    assert row == ("failed", "destination_refused")
    assert run is not None and run["message"] == "It is [redacted]"


def test_an_answer_that_is_not_text_is_none() -> None:
    clean = redactor(answer_forms(TOKEN))
    assert without_credentials(b"\xff\x00", clean) is None
    # Deeper than can be read again: as text, or not at all, and never uncleaned.
    deep = b"[" * 50_000 + json.dumps(TOKEN).encode() + b"]" * 50_000
    assert TOKEN not in (without_credentials(deep, clean) or "")
    assert (
        without_credentials(b'{"a": 1.5, "b": null}', clean) == '{"a": 1.5, "b": null}'
    )
    assert json.loads(
        without_credentials(b'{"a": 83749283}', redactor(["83749283"])) or ""
    ) == {"a": "[redacted]"}


@pytest.mark.parametrize(
    "asked",
    [
        "call('remove', path={'id': 1})",
        "call('crm.remove', path={'id': 1})",
        "call('books.add_item', json={})",
        "call('create', path={'list': '../../oauth'}, json={})",
        "call('create', path={'list': 'a', 'more': 'b'}, json={})",
        "call('create', json={})",
        "call('find', json={})",
    ],
)
def test_a_call_that_is_not_declared_sends_nothing(
    tmp_path: Path, database, transport: Receiver, asked: str
) -> None:
    root = crm(tmp_path, f"{asked}\nreturn action.done()")
    row, _, run = ran(database, root)
    assert row == ("failed", "request_refused")
    assert run is not None and (run["cause"], run["calls"]) == ("call_refused", [])
    assert transport.requests == []


def test_a_read_whose_handler_calls_a_write_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    body = "call('create', path={'list': 1}, json={})\nreturn action.done()"
    # The files say it: the send is refused before the handler starts.
    root = crm(tmp_path / "listed", body, does="read")
    row, _, run = ran(database, root, digest="0" * 64)
    assert (row, run) == (("failed", "request_refused"), {"calls": []})
    # Only the code says it: the call is refused.
    root = crm(tmp_path / "called", body, does="read", uses=["find"])
    row, _, run = ran(database, root)
    assert row == ("failed", "request_refused")
    assert run is not None and run["cause"] == "call_refused"
    assert transport.requests == []


def test_a_read_whose_handler_asks_about_another_row_sends_nothing(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    for asked, status in (("'other'", "failed"), ("action.entity_key", "done")):
        root = crm(
            tmp_path / status,
            f"call('find', query={{'id': {asked}}})\nreturn action.done()",
            does="read",
            uses=["find"],
        )
        answers(monkeypatch, (200, b""))
        row, _, run = ran(database, root)
        assert row[0] == status
        assert run is not None
        assert run["cause"] == (None if status == "done" else "call_refused")
    assert [target for _, target, *_ in transport.requests] == ["/tasks?id=entity"]


def test_a_fifth_connection_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = crm(tmp_path, "call('crm.find')\nreturn action.done()")
    names = ["crm", "one", "two", "three", "four"]
    for name in names[1:]:
        second_connection(root, name)
    handler(
        root,
        "call('crm.find')\nreturn action.done()",
        target={"connections": names, "handler": HANDLER},
        uses=["crm.find", *(f"{name}.add_item" for name in names[1:])],
    )
    row, _, run = ran(database, root, digest="0" * 64)
    assert (row, run) == (("failed", "connection_changed"), None)
    assert transport.requests == []


def second_connection(root: Path, name: str = "books") -> None:
    document = yaml.safe_load((root / "connections/crm.yml").read_text())
    secret = f"CONNECTION__{name.upper()}__TOKEN"
    document["secret_names"] = [secret]
    document["allow"] = [{"operation": "add_item", "method": "POST", "path": "/items"}]
    (root / f"connections/{name}.yml").write_text(yaml.safe_dump(document))
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.append({**entries[-1], "name": secret})
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))


def two_connections(root: Path, body: str) -> Path:
    second_connection(root)
    return handler(
        root,
        body,
        target={"connections": ["crm", "books"], "handler": HANDLER},
        uses=["crm.find", "books.add_item"],
    )


def test_each_connection_is_called_with_its_own_secret(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = two_connections(
        crm(tmp_path, ""),
        "text = call('crm.find').text\ncall('books.add_item', json={'text': text})\n"
        "return action.done()",
    )
    other = "synthetic-books/secret+value"
    # The first service echoes the second one's secret.
    answers(monkeypatch, (200, other.encode()), (200, b""))
    row, _, _ = ran(database, root, {**CREDENTIALS, "CONNECTION__BOOKS__TOKEN": other})
    assert row == ("done", None)
    first, second = transport.requests
    assert first[2]["Authorization"] == f"Bearer {TOKEN}"
    assert second[2]["Authorization"] == f"Bearer {other}"
    assert json.loads(second[3]) == {"text": "[redacted]"}


def test_a_missing_second_secret_is_found_before_the_first_call(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = two_connections(crm(tmp_path, ""), "call('crm.find')\nreturn action.done()")
    row, _, run = ran(database, root)
    assert (row, run) == (("failed", "connection_changed"), None)
    assert transport.requests == []


@pytest.mark.parametrize("held", ["crm", "books"])
def test_a_handler_is_not_started_while_any_of_its_connections_is_paused(
    tmp_path: Path, database, transport: Receiver, held: str
) -> None:
    root = two_connections(crm(tmp_path, ""), "call('crm.find')\nreturn action.done()")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, load_declared_action(root, HANDLER).digest)
        pause(connection, held)
        try:
            with handler_process() as channel:
                assert not deliver_pending(
                    connection, root, send_id, CREDENTIALS, channel=channel
                )
        finally:
            connection.execute("delete from paused")
        assert connection.execute(
            "select s.status,s.reason,g.consumed_at from action_send s "
            "join action_send_grant g on g.send_id=s.id where s.id=%s",
            (send_id,),
        ).fetchone() == ("failed", "paused", None)
    assert transport.requests == []


def test_the_child_gets_the_secrets_of_its_connections_alone(tmp_path: Path) -> None:
    root = two_connections(crm(tmp_path, ""), "return action.done()")
    second_connection(root, "other")
    source = {
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
        "CONNECTION__CRM__TOKEN": TOKEN,
        "CONNECTION__BOOKS__TOKEN": "synthetic_books",
        "CONNECTION__OTHER__TOKEN": "synthetic_other",
        "DATABASE_URL": "synthetic_jobs",
    }
    declared = handler_of(root, HANDLER)
    assert declared is not None
    given = action_environment(load_project(root), "crm", source, declared.connections)
    assert given.keys() == source.keys() - {"CONNECTION__OTHER__TOKEN", "DATABASE_URL"}


@pytest.mark.parametrize("change", ["handler", "limits", "connection"])
def test_a_file_changed_after_the_click_sends_nothing(
    tmp_path: Path, database, transport: Receiver, change: str
) -> None:
    body = "call('find')\nreturn action.done()"
    root = crm(tmp_path, body)
    digest = load_declared_action(root, HANDLER).digest
    if change == "handler":
        handler(root, body + "  # changed")
    elif change == "limits":
        handler(root, body, limits={"calls": 101})
    else:
        redeclare(root, origin="https://other.test")
    row, _, run = ran(database, root, digest=digest)
    assert (row, run) == (("failed", "connection_changed"), None)
    assert transport.requests == []


@pytest.mark.parametrize(
    "body,given,row,status,sent",
    [
        # A write whose answer is lost.
        ("call('create', path={'list': 1}, json={})", [None], None, "unknown", 1),
        # One that was answered, and a call after it that was not.
        (
            "call('create', path={'list': 1}, json={})\ncall('find')",
            [(200, b""), None],
            None,
            "unknown",
            2,
        ),
        # One that was answered, and a mistake after it.
        (
            "call('create', path={'list': 1}, json={})\nraise ValueError",
            [(200, b"")],
            None,
            "unknown",
            1,
        ),
        # An update may call a GET that changes something, so the action decides.
        ("call('find')", [None], None, "unknown", 1),
        # A write that failed at the service, whatever the handler makes of it.
        (
            "made = call('create', path={'list': 1}, json={})\n"
            "return action.fail(f'Got {made.status}.')",
            [(500, b"")],
            None,
            "unknown",
            1,
        ),
        # The same after a second look that was answered.
        (
            "call('create', path={'list': 1}, json={})\ncall('find')\n"
            "return action.fail('Not there.')",
            [(503, b""), (404, b"")],
            None,
            "unknown",
            2,
        ),
        # Refused, and the handler says so. Its word stands.
        (
            "call('create', path={'list': 1}, json={})\nreturn action.fail('No.')",
            [(422, b"")],
            "destination_refused",
            "failed",
            1,
        ),
        # An update's GET may change something too, and a 5xx does not say it did not.
        (
            "call('find')\nreturn action.fail('It is down.')",
            [(500, b"")],
            None,
            "unknown",
            1,
        ),
        ("call('find')\nraise ValueError", [(503, b"")], None, "unknown", 1),
        # A 4xx does, so nothing can be there.
        (
            "call('find')\nreturn action.fail('Not there.')",
            [(404, b"")],
            "destination_refused",
            "failed",
            1,
        ),
        ("raise ValueError", [], "handler_failed", "failed", 0),
    ],
)
def test_only_a_run_that_wrote_is_unknown(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    body: str,
    given: list[tuple[int, bytes] | None],
    row: str | None,
    status: str,
    sent: int,
) -> None:
    root = crm(tmp_path, f"{body}\nreturn action.done()")
    answers(monkeypatch, *given)
    found, _, run = ran(database, root)
    assert found == ("failed", row or "sender_failed")
    assert run is not None and run["status"] == status
    # Never a second time.
    assert len(transport.requests) == sent


def test_the_record_says_which_refusals_were_expected(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path,
        "call('create', path={'list': 1}, json={}, expect=[409])\n"
        "call('create', path={'list': 2}, json={})\nreturn action.done()",
    )
    answers(monkeypatch, (409, b""), (409, b""))
    row, _, run = ran(database, root)
    # The second was not named, so the run is not done, whatever the handler says.
    assert row == ("failed", "destination_refused")
    assert run is not None
    assert run["cause"] == "refusal_unnamed"
    assert [each["expected"] for each in run["calls"]] == [True, False]


def test_what_a_handler_said_is_kept_beside_the_calls_that_say_otherwise(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path,
        "call('create', path={'list': 1}, json={})\n"
        "return action.done(note='Refunded')",
        result=[{"name": "note", "type": "text", "max": 20}],
    )
    answers(monkeypatch, (422, b""))
    row, result, run = ran(database, root)
    assert row == ("failed", "destination_refused")
    assert result == {"note": "Refunded"}
    assert run is not None and "Refunded" not in json.dumps(run)
    assert (run["status"], run["message"]) == ("failed", None)


@pytest.mark.parametrize(
    "answer,row,ok",
    [
        # Another change in the same request may have been made.
        (b'{"errors": [{"message": "Ida has it"}]}', "sender_failed", False),
        (b"Ida has it", "sender_failed", False),
        (b'{"errors": [], "id": "Ida"}', "sender_failed", True),
    ],
)
def test_the_sender_judges_a_200_and_keeps_nothing_of_it(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    answer: bytes,
    row: str,
    ok: bool,
) -> None:
    root = crm(
        tmp_path,
        "made = call('create', path={'list': 1}, json={})\n"
        "return action.fail(f'It is {made.ok}.')",
    )
    redeclare(root, allow=[FIND, {**CREATE, "refused_at": ["errors"]}, REMOVE])
    answers(monkeypatch, (200, answer))
    found, result, run = ran(database, root)
    assert (found, result) == (("failed", row), None)
    assert run is not None and run["message"] == f"It is {ok}."
    assert "Ida" not in json.dumps(run)


WRITE = "call('create', path={'list': 1}, json={}, expect=[409])\n"
BREAKS = "raise ValueError"
FAILS = "return action.fail('No.')"
DONE = "return action.done()"


@pytest.mark.parametrize(
    "body,given,row,holds",
    [
        # Nothing was written, for sure.
        (f"call('find')\n{BREAKS}", [(200, b"")], "handler_failed", False),
        (f"{WRITE}{BREAKS}", [(422, b"")], "handler_failed", False),
        (f"{WRITE}{FAILS}", [(422, b"")], "destination_refused", False),
        # One the handler expected is a refusal as well.
        (WRITE * 2 + BREAKS, [(409, b""), (422, b"")], "handler_failed", False),
        (f"{WRITE}call('remove')", [(422, b"")], "request_refused", False),
        (
            f"{WRITE}{BREAKS}",
            [(200, b'{"errors": ["No"]}')],
            "sender_failed",
            True,
        ),
        (f"{WRITE}{FAILS}", [(200, b'{"errors": ["No"]}')], "sender_failed", True),
        (
            WRITE * 2 + DONE,
            [(422, b""), (200, b'{"errors": ["No"]}')],
            None,
            True,
        ),
        # A part was done.
        (WRITE * 2 + BREAKS, [(201, b"{}"), (422, b"")], "sender_failed", True),
        (WRITE * 2 + FAILS, [(409, b""), (201, b"{}")], "sender_failed", True),
        # Nobody can tell.
        (f"{WRITE}{BREAKS}", [(408, b"")], "sender_failed", True),
        (f"{WRITE}{FAILS}", [(408, b"")], "sender_failed", True),
        (f"call('find')\n{FAILS}", [(408, b"")], "sender_failed", True),
        (WRITE * 2 + BREAKS, [(422, b""), (503, b"")], "sender_failed", True),
        (WRITE * 2 + BREAKS, [(422, b""), None], "sender_failed", True),
        (f"{WRITE}{BREAKS}", [(200, b"<html>")], "sender_failed", True),
        # It named the refusal, so its word stands and the amount counts.
        (f"{WRITE}{DONE}", [(409, b"")], None, True),
        # It did not, and nothing was done.
        (f"{WRITE}{DONE}", [(422, b"")], "destination_refused", False),
        (WRITE * 2 + DONE, [(409, b""), (422, b"")], "destination_refused", False),
        (WRITE * 2 + DONE, [(201, b"{}"), (422, b"")], None, True),
        (WRITE * 2 + DONE, [(422, b""), (408, b"")], None, True),
        (f"call('find')\n{WRITE}{DONE}", [(500, b""), (422, b"")], None, True),
    ],
)
def test_what_a_send_held_of_a_total_comes_back_only_on_proof(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    body: str,
    given: list[tuple[int, bytes] | None],
    row: str | None,
    holds: bool,
) -> None:
    root = crm(tmp_path, body)
    redeclare(root, allow=[FIND, {**CREATE, "refused_at": ["errors"]}, REMOVE])
    answers(monkeypatch, *given)
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, load_declared_action(root, HANDLER).digest)
        total = f"held_{send_id.replace('-', '')}"
        connection.execute(
            "insert into action_total(action,total,unit,amount,one_person,requested_by,"
            "requested_by_kind,press_id,reserved_at,expires_at,settled_at,send_id) "
            "select action,%s,'EUR',800,true,requested_by,requested_by_kind,"
            "gen_random_uuid(),now(),now()+interval '5 minutes',now(),id "
            "from action_send where id=%s",
            (total, send_id),
        )
        with handler_process() as channel:
            assert deliver_pending(
                connection, root, send_id, CREDENTIALS, channel=channel
            )
        ended = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
        used = connection.execute(
            "select public.action_total_used(action,%s,'EUR',requested_by_kind,"
            "requested_by,true,86400) from action_send where id=%s",
            (total, send_id),
        ).fetchone()
    assert ended == ("done" if row is None else "failed", row)
    assert used is not None and int(used[0]) == (800 if holds else 0)


@pytest.mark.parametrize("lost", ["answer", "sender"])
def test_a_write_is_on_the_record_before_it_is_sent(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    lost: str,
) -> None:
    root = crm(
        tmp_path,
        "call('find')\ncall('create', path={'list': 1}, json={})\nreturn action.done()",
    )
    answers(monkeypatch, (200, b"[]"), None)
    noted: list[tuple[str, int]] = []
    record = host.CallRecord

    def note(operation: str, status: int | None, ms: int, *flags: bool) -> object:
        noted.append((operation, len(transport.requests)))
        return record(operation, status, ms, *flags)

    monkeypatch.setattr(host, "CallRecord", note)
    if lost == "sender":
        real = sync_sender.SyncSender.send

        async def send(self: Any, *given: Any, **more: Any) -> Any:
            sent = await real(self, *given, **more)
            if len(transport.requests) == 2:
                raise RuntimeError("synthetic")
            return sent

        monkeypatch.setattr(sync_sender.SyncSender, "send", send)
    row, _, run = ran(database, root)
    assert row == ("failed", "sender_failed")
    # Written down while the service had only the read, and again when it was over.
    assert noted == [
        ("crm.find", 0),
        ("crm.find", 1),
        ("crm.create", 1),
        ("crm.create", 2),
    ]
    assert run is not None
    last = run["calls"][-1]
    assert (last["operation"], last["status"]) == ("crm.create", None)
    assert (last["write"], last["started"]) == (True, True)


def test_a_sender_that_dies_with_a_write_out_leaves_no_record_that_lacks_it(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path, "call('create', path={'list': 1}, json={})\nreturn action.done()"
    )
    answers(monkeypatch, (201, b""))
    real = sync_sender.SyncSender.send

    async def killed(self: Any, *given: Any, **more: Any) -> Any:
        await real(self, *given, **more)
        raise SystemExit(9)

    monkeypatch.setattr(sync_sender.SyncSender, "send", killed)
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, load_declared_action(root, HANDLER).digest)
        with handler_process() as channel, pytest.raises(SystemExit):
            deliver_pending(connection, root, send_id, CREDENTIALS, channel=channel)
        # As sync_worker.run_action ends the send of a child it lost.
        connection.execute(
            "select public.action_send_finish(%s,'failed','sender_failed')", (send_id,)
        )
        row = connection.execute(
            "select s.status,s.reason,r.send_id from action_send s "
            "left join action_send_result r on r.send_id=s.id where s.id=%s",
            (send_id,),
        ).fetchone()
    assert len(transport.requests) == 1
    # The api reads this as unknown. A record without the write would read as none.
    assert row == ("failed", "sender_failed", None)


def test_a_write_that_never_left_is_not_recorded_as_started(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path, "call('create', path={'list': 1}, json={})\nreturn action.done()"
    )

    async def unreached(*_: Any, **__: Any) -> sync_sender.SendResult:
        return sync_sender.SendResult("network", None, 0, 0, 0)

    monkeypatch.setattr(sync_sender.SyncSender, "send", unreached)
    row, _, run = ran(database, root)
    assert row == ("failed", "destination_unavailable")
    assert run is not None
    assert [(each["write"], each["started"]) for each in run["calls"]] == [
        (True, False)
    ]


def test_a_handler_may_end_well_after_a_5xx(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path,
        "call('create', path={'list': 1}, json={})\n"
        "return action.done() if call('find').ok else action.fail('No.')",
    )
    answers(monkeypatch, (502, b""), (200, b"[1]"))
    row, _, run = ran(database, root)
    assert row == ("done", None)
    assert run is not None and run["status"] == "done"


def test_a_lost_answer_is_unreachable_for_a_handler_that_only_reads(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path,
        "call('find')\nreturn action.done()",
        does="read",
        uses=["find"],
        unscoped="The tasks are the same for everyone.",
    )
    answers(monkeypatch, None)
    row, _, run = ran(database, root)
    assert row == ("failed", "destination_unavailable")
    assert run is not None and run["status"] == "failed"


@pytest.mark.parametrize("broken", ["file", "result"])
def test_no_failure_after_a_write_reads_as_one_from_before_the_call(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    broken: str,
) -> None:
    root = crm(
        tmp_path,
        "call('create', path={'list': 1}, json={})\ncall('find')\nreturn action.done()",
    )
    if broken == "file":
        checked = DeclaredAction.operation

        def gone(self: DeclaredAction, connection: str, operation: str) -> Any:
            if transport.requests:
                raise ProjectError("synthetic")
            return checked(self, connection, operation)

        monkeypatch.setattr(DeclaredAction, "operation", gone)
        answers(monkeypatch, (201, b""))
    else:

        def unread(*_: object) -> None:
            raise KeyError("synthetic")

        monkeypatch.setattr(handler_lane, "read_values", unread)
        answers(monkeypatch, (201, b""), (200, b""))
    row, _, run = ran(database, root)
    assert row == ("failed", "sender_failed")
    assert run is not None and run["status"] == "unknown"


def test_an_answer_over_the_limit_ends_the_run(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(tmp_path, "return action.done(size=len(call('find').text))")
    handler(
        root,
        "return action.done(size=len(call('find').text))",
        result=[{"name": "size", "type": "number"}],
    )
    limit = handler_lane.ANSWER_BYTES
    answers(monkeypatch, (200, b"x" * limit))
    assert ran(database, root)[:2] == (("done", None), {"size": str(limit)})
    answers(monkeypatch, (200, b"x" * (limit + 1)))
    # An update cannot know what the call did. A read did nothing.
    assert ran(database, root)[0] == ("failed", "sender_failed")
    handler(
        root,
        "return action.done(size=len(call('find').text))",
        does="read",
        uses=["find"],
        unscoped="The tasks are the same for everyone.",
        result=[{"name": "size", "type": "number"}],
    )
    answers(monkeypatch, (200, b"x" * (limit + 1)))
    assert ran(database, root)[0] == ("failed", "response_too_large")


@pytest.mark.parametrize(
    "values",
    [
        "other=1",
        "link='https://evil.test/a'",
        "link='http://public.test/a'",
        "link='https://public.test@evil.test/'",
        "link='https://public.test\\\\@evil.test/'",
        "link='javascript:alert(1)'",
        "text='x' * 11",
        "text=7",
        "number='seven'",
        "number=True",
        "day='2026-02-30'",
        "rows=[{'id': 1}]",
        "rows=[{'id': 'a'}] * 1001",
    ],
)
def test_a_result_that_is_not_the_declared_one_is_refused_whole(
    tmp_path: Path, database, transport: Receiver, values: str
) -> None:
    column = {"name": "id", "type": "text"}
    root = crm(
        tmp_path,
        f"return action.done({values})",
        result=[
            {"name": "link", "type": "url"},
            {"name": "text", "type": "text", "max": 10},
            {"name": "number", "type": "number"},
            {"name": "day", "type": "date"},
            {"name": "rows", "type": "table", "columns": [column]},
        ],
    )
    row, result, run = ran(database, root)
    assert row[0] == "failed" and result is None
    assert run is not None and run["cause"] == "result_refused"


def test_a_token_is_fetched_once_for_all_calls_of_a_run(
    tmp_path: Path, database, service: Service
) -> None:
    root = client_credentials(tmp_path)
    redeclare(root, allow=[CREATE])
    body = "call('create', path={'list': 1}, json={})\n"
    handler(root, f"{body}{body}return action.done()", uses=["create"])
    assert ran(database, root, SIGN_IN)[0] == ("done", None)
    assert [host for host, *_ in service.requests] == [
        "login.test",
        "public.test",
        "public.test",
    ]


class Turns(dict[str, tuple[int, dict[str, str], bytes]]):
    """The service's answers in turn; the token's address always gives one."""

    def __init__(self, *statuses: int) -> None:
        super().__init__({"login.test": token_answer()})
        self.statuses = list(statuses)

    def __getitem__(self, host: str) -> tuple[int, dict[str, str], bytes]:
        if host == "public.test":
            return self.statuses.pop(0), {}, FETCHED.encode()
        return super().__getitem__(host)


@pytest.mark.parametrize(
    "reads,last,hosts",
    [
        (True, 200, ["login", "public", "public", "login", "public"]),
        (False, 401, ["login", "public", "public"]),
    ],
)
def test_only_a_call_that_reads_is_made_again_when_a_kept_token_ran_out(
    tmp_path: Path, database, service: Service, reads: bool, last: int, hosts: list[str]
) -> None:
    root = client_credentials(tmp_path)
    search = {"operation": "search", "method": "POST", "path": "/search"}
    redeclare(root, allow=[{**search, **({"reads": True} if reads else {})}])
    handler(
        root,
        "call('search', json={})\nlast = call('search', json={})\n"
        "return action.fail(f'{last.status} {last.text}')",
        uses=["search"],
    )
    service.answers = Turns(200, 401, 200)
    row, _, run = ran(database, root, SIGN_IN)
    assert row[0] == "failed"
    # The token is taken out of what the handler reads, as a secret is.
    assert run is not None and run["message"] == f"{last} [redacted]"
    assert [host.partition(".")[0] for host, *_ in service.requests] == hosts


def test_a_401_to_a_new_token_is_not_asked_again(
    tmp_path: Path, database, service: Service
) -> None:
    root = client_credentials(tmp_path)
    search = {"operation": "search", "method": "POST", "path": "/search"}
    redeclare(root, allow=[{**search, "reads": True}])
    handler(
        root,
        "return action.fail(str(call('search', json={}).status))",
        does="read",
        uses=["search"],
        unscoped="The tasks are the same for everyone.",
    )
    service.answers = Turns(401)
    assert ran(database, root, SIGN_IN)[0][0] == "failed"
    assert len(service.requests) == 2


def test_each_call_has_an_id_of_its_own(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(
        tmp_path,
        "call('find')\ncall('find')\nreturn action.fail(action.id)",
    )
    redeclare(
        root,
        auth={"headers": [{"name": "X-Key", "secret": "CONNECTION__CRM__TOKEN"}]},
        headers={"Idempotency-Key": "{send_id}"},
    )
    answers(monkeypatch, (200, b""), (200, b""))
    _, _, run = ran(database, root)
    assert run is not None
    keys = [request[2]["Idempotency-Key"] for request in transport.requests]
    assert keys == [f"{run['message']}-1", f"{run['message']}-2"]


def request_of(root: Path, *query: tuple[str, str]) -> str:
    operation = load_connection_operation(root, "crm", "find")
    names = operation.secret_names
    url = "https://public.test/hooks/T0?sig=one"
    target, _ = operation.request(
        {name: url if name.endswith("__URL") else TOKEN for name in names},
        b"",
        fields={},
        send_id="send-1",
        timestamp=1700000000,
        query=query,
    )
    return target


def test_a_handlers_query_never_replaces_the_connections_own(tmp_path: Path) -> None:
    root = crm(tmp_path, "return action.done()")
    redeclare(root, auth={"query": {"name": "key", "secret": "CONNECTION__CRM__TOKEN"}})
    assert request_of(root, ("a&b", "c#d/é")) == (
        f"/tasks?key={quote(TOKEN, safe='')}&a%26b=c%23d%2F%C3%A9"
    )
    for name in ("key", "KEY", ""):
        with pytest.raises(ValueError, match="connection_query_name"):
            request_of(root, (name, "x"))
    redeclare(
        root,
        secret_names=["CONNECTION__CRM__URL"],
        auth={"url": "CONNECTION__CRM__URL"},
        allow=[{"operation": "find", "method": "POST"}],
    )
    assert request_of(root, ("a", "b")) == "/hooks/T0?sig=one&a=b"
    with pytest.raises(ValueError, match="connection_query_name"):
        request_of(root, ("sig", "x"))


def test_a_secret_address_is_taken_out_whatever_query_a_handler_added(
    tmp_path: Path,
) -> None:
    root = crm(tmp_path, "return action.done()")
    name = "CONNECTION__CRM__URL"
    redeclare(
        root,
        secret_names=[name],
        auth={"url": name},
        allow=[{"operation": "find", "method": "POST"}],
    )
    operation = load_connection_operation(root, "crm", "find")
    secrets = {name: "https://public.test/hooks/T0?sig=one"}
    assert "/hooks/T0?sig=one" in operation.sent_credentials(secrets, [], None)


def test_a_send_with_a_handler_and_no_process_is_never_sent(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = crm(tmp_path, "call('find')\nreturn action.done()")
    digest = load_declared_action(root, HANDLER).digest
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, digest)
        assert deliver_pending(connection, root, send_id, CREDENTIALS)
        assert connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone() == ("failed", "sender_failed")
    assert transport.requests == []


@pytest.mark.parametrize(
    "form", [lambda raw: raw.hex(), lambda raw: base64.b64encode(b"ab" + raw).decode()]
)
def test_the_forms_of_a_secret_hold_no_common_text(
    form: Callable[[bytes], str],
) -> None:
    assert "[redacted]" in redactor(answer_forms(TOKEN))(form(TOKEN.encode()))
    # A short secret has no sure part inside longer base64.
    assert redactor(answer_forms("a1b2"))("plain words, and 12 numbers") == (
        "plain words, and 12 numbers"
    )


@pytest.mark.parametrize("encoding", ["utf-16", "utf-16-le", "utf-32"])
def test_an_answer_in_another_encoding_is_not_text(encoding: str) -> None:
    clean = redactor(answer_forms(TOKEN))
    assert without_credentials(TOKEN.encode(encoding), clean) is None


@pytest.mark.parametrize("seconds,killed", [(0, False), (600, False), (600, True)])
def test_the_worker_waits_the_actions_own_time_and_ends_a_send_it_killed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, seconds: int, killed: bool
) -> None:
    declared = SimpleNamespace(
        limits=SimpleNamespace(timeout_seconds=seconds), connections=("crm",)
    )
    finished: list[object] = []
    waited: list[float] = []
    handlers: list[object] = []
    stopped: list[dict[str, object]] = []

    class Queue:
        def __enter__(self) -> "Queue":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def execute(self, sql: str, given: tuple[object, ...] = ()) -> object:
            if "action_send_finish" in sql:
                finished.append(given)
            return SimpleNamespace(fetchone=lambda: ("create_task",))

    class Child:
        returncode = 0

        def communicate(self, _: bytes, timeout: float) -> None:
            waited.append(timeout)
            if killed:
                raise subprocess.TimeoutExpired("sender", timeout)

    def stop(**asked: object) -> object:
        stopped.append(asked)
        return SimpleNamespace(quiescent=True)

    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", "synthetic")
    monkeypatch.setattr(psycopg, "connect", lambda *_, **__: Queue())
    monkeypatch.setattr(action_lane, "next_pending", lambda _: ("send-1", "crm"))
    monkeypatch.setattr(context, "action_environment", lambda *_: {})
    monkeypatch.setattr(
        sync_worker, "handler_of", lambda *_: declared if seconds else None
    )
    monkeypatch.setattr(identity, "start_sync", lambda **_: Child())
    monkeypatch.setattr(identity, "start_handler", lambda *ends: handlers.append(ends))
    monkeypatch.setattr(descendants, "stop_other_processes", stop)
    assert sync_worker.run_action(SimpleNamespace(root=tmp_path))
    # The sender's own 15 seconds, and the handler's time where there is one.
    # It waits a minute at a time, to say that the lane works.
    if killed:
        assert sum(waited) == 15 + seconds and max(waited) == 60
    else:
        assert waited == [min(15 + seconds, 60)]
    assert len(handlers) == bool(seconds)
    assert stopped == [{"lane": "actions", "handler": bool(seconds)}]
    assert finished == ([("send-1",)] if killed else [])
