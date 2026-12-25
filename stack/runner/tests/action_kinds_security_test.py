"""The sender holds an action to its own file, also where `mb check` was skipped."""

import asyncio
import base64
import json
from collections.abc import Callable, Iterable
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import quote

import psycopg
import pytest
import yaml
from action_lane_security_test import (
    declare_action,
    delivered,
    enqueue,
    operation_project,
    redeclare,
)
from sync_sender_security_test import (
    TOKEN,
    Handler,
    Receiver,
    dial,
    https,
    transport,
)

from metrics_book.project import ProjectError, action_result
from metrics_book.project.action_kinds import (
    ActionCallRefusedError,
    load_declared_action,
)
from metrics_book.project.action_result import (
    ResultRefusedError,
    ResultTooLargeError,
    read_result,
)
from metrics_book.project.connection_operations import load_connection_operation
from metrics_book_runner import action_lane, sync_sender
from metrics_book_runner.action_lane import deliver_pending
from metrics_book_runner.credential_forms import credential_forms

__all__ = ["dial", "https", "transport"]

CREDENTIALS = {"CONNECTION__CRM__TOKEN": TOKEN}
COLUMNS = [
    {"name": "id", "type": "text"},
    {"name": "stock", "type": "integer"},
    {"name": "price", "type": "decimal"},
    {"name": "shown", "type": "bool"},
    {"name": "since", "type": "date"},
    {"name": "changed", "type": "timestamp"},
]
TABLE = {"name": "items", "type": "table", "columns": COLUMNS}


def allow(root: Path, *entries: dict[str, Any]) -> None:
    redeclare(root, allow=list(entries))


def answer_with(
    monkeypatch: pytest.MonkeyPatch,
    method: str,
    document: object,
    status: int = 200,
    headers: dict[str, str] | None = None,
) -> None:
    def respond(handler: Handler) -> None:
        length = int(handler.headers.get("Content-Length", "0"))
        handler.server.requests.append(
            (
                handler.command,
                handler.path,
                dict(handler.headers),
                handler.rfile.read(length),
            )
        )
        body = json.dumps(document).encode()
        handler.send_response(status)
        for name, value in (headers or {}).items():
            handler.send_header(name, value)
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)

    monkeypatch.setattr(Handler, f"do_{method}", respond, raising=False)


@pytest.mark.parametrize(
    "entry",
    [
        {"method": "POST"},
        {"method": "PUT"},
        {"method": "PATCH"},
        {"method": "DELETE"},
        {"method": "GET", "reads": False},
    ],
)
def test_a_read_never_reaches_an_operation_that_writes(
    tmp_path: Path, database, transport: Receiver, entry: dict[str, Any]
) -> None:
    root = operation_project(tmp_path / "project", entry["method"])
    allow(root, {"operation": "create_task", "path": "/tasks", **entry})
    declare_action(root, does="read")
    assert delivered(database, root, CREDENTIALS) == ("failed", "request_refused")
    assert transport.requests == []


def test_a_graphql_query_is_a_read_only_where_its_connection_says_so(
    tmp_path: Path,
) -> None:
    root = operation_project(tmp_path / "project")
    declare_action(root, does="read")
    entry = {"operation": "create_task", "method": "POST", "path": "/graphql"}
    allow(root, entry)
    with pytest.raises(ActionCallRefusedError, match="action_read_writes"):
        load_declared_action(root, "create_task").operation("crm", "create_task")
    allow(root, {**entry, "reads": True})
    found = load_declared_action(root, "create_task").operation("crm", "create_task")
    assert found.reads
    # Outside the digest, so the api's own reading of it still matches.
    allow(root, entry)
    assert load_connection_operation(root, "crm", "create_task").digest == found.digest


@pytest.mark.parametrize("uses", [["create_task"], ["create_task", "books.add_item"]])
def test_no_action_reaches_a_write_on_a_second_connection_for_a_read(
    tmp_path: Path, uses: list[str]
) -> None:
    root = operation_project(tmp_path / "project", "POST")
    allow(
        root,
        {"operation": "create_task", "method": "GET", "path": "/tasks"},
        {"operation": "remove", "method": "DELETE", "path": "/tasks"},
    )
    books = yaml.safe_load((root / "connections/crm.yml").read_text())
    books["secret_names"] = ["CONNECTION__BOOKS__TOKEN"]
    books["allow"] = [{"operation": "add_item", "method": "POST", "path": "/items"}]
    (root / "connections/books.yml").write_text(yaml.safe_dump(books))
    declare_action(root, does="read", uses=uses)
    action = load_declared_action(root, "create_task")
    assert action.operation("crm", "create_task").method == "GET"
    for connection, operation in (
        ("books", "add_item"),
        ("crm", "remove"),
        # The name of its own operation, on another service.
        ("books", "create_task"),
    ):
        with pytest.raises(ActionCallRefusedError):
            action.operation(connection, operation)


def test_a_call_outside_uses_is_refused_for_an_update_too(tmp_path: Path) -> None:
    root = operation_project(tmp_path / "project")
    allow(
        root,
        {"operation": "create_task", "method": "POST", "path": "/tasks"},
        {"operation": "remove", "method": "DELETE", "path": "/tasks"},
    )
    action = load_declared_action(root, "create_task")
    assert action.operation("crm", "create_task").method == "POST"
    with pytest.raises(ActionCallRefusedError, match="undeclared"):
        action.operation("crm", "remove")


@pytest.mark.parametrize(
    "entry,changes,reason",
    [
        ({"method": "GET"}, {}, "sender_failed"),
        ({"method": "GET", "reads": False}, {}, "sender_failed"),
        ({"method": "GET"}, {"does": "delete", "confirm": True}, "sender_failed"),
        ({"method": "POST"}, {}, "sender_failed"),
        ({"method": "POST", "reads": True}, {}, "sender_failed"),
        # Only what changes nothing may be tried again without a look first.
        ({"method": "GET"}, {"does": "read"}, "destination_unavailable"),
        (
            {"method": "POST", "reads": True},
            {"does": "read"},
            "destination_unavailable",
        ),
    ],
)
def test_a_lost_answer_is_unreachable_only_for_an_action_that_reads(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    entry: dict[str, Any],
    changes: dict[str, Any],
    reason: str,
) -> None:
    def wait(handler: Handler) -> None:
        handler.rfile.read(int(handler.headers.get("Content-Length", "0")))
        handler.server.requests.append(
            (handler.command, handler.path, dict(handler.headers), b"")
        )
        handler.close_connection = True
        handler.server.stall()

    monkeypatch.setattr(Handler, f"do_{entry['method']}", wait, raising=False)
    monkeypatch.setattr(sync_sender, "_SEND_SECONDS", 1)
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "path": "/tasks", **entry})
    declare_action(root, **changes)
    try:
        assert delivered(database, root, CREDENTIALS) == ("failed", reason)
    finally:
        transport.peer_release.set()
        for thread in transport.peer_threads:
            thread.join(timeout=60)
    # The service had the whole request, and it was sent once.
    assert [method for method, *_ in transport.requests] == [entry["method"]]


HUGE = "x" * 65536


@pytest.mark.parametrize(
    "status,body,headers,writes,reads",
    [
        (500, "", {}, "sender_failed", "destination_refused"),
        (503, HUGE, {}, "sender_failed", "response_too_large"),
        (200, HUGE, {}, "sender_failed", "response_too_large"),
        # The service gave up waiting, and may have done it.
        (408, "", {}, "sender_failed", "destination_refused"),
        # Often the answer to a write that was done: "see it there".
        (303, "", {"Location": "/tasks/1"}, "sender_failed", "destination_refused"),
        # The service says that it did nothing, whatever else is wrong with the page.
        (400, "", {}, "destination_refused", "destination_refused"),
        (422, HUGE, {}, "destination_refused", "response_too_large"),
        (
            403,
            "",
            {"Content-Encoding": "br"},
            "destination_refused",
            "request_refused",
        ),
    ],
)
@pytest.mark.parametrize("does", ["update", "delete", "read"])
def test_only_a_4xx_says_that_a_write_was_not_done(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    status: int,
    body: str,
    headers: dict[str, str],
    writes: str,
    reads: str,
    does: str,
) -> None:
    answer_with(monkeypatch, "POST", body, status, headers)
    root = operation_project(tmp_path / "project")
    # The operation says that it reads in each case: the action decides, not that.
    entry = {"operation": "create_task", "method": "POST", "path": "/tasks"}
    allow(root, {**entry, "reads": True})
    declare_action(root, does=does, confirm=True if does == "delete" else None)
    reason = reads if does == "read" else writes
    assert delivered(database, root, CREDENTIALS) == ("failed", reason)
    assert len(transport.requests) == 1


@pytest.mark.parametrize(
    "status,reason", [(408, "sender_failed"), (422, "destination_refused")]
)
def test_a_refused_write_keeps_the_status_that_tells_a_408_from_a_refusal(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    status: int,
    reason: str,
) -> None:
    answer_with(monkeypatch, "POST", "", status)
    root = operation_project(tmp_path / "project")
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest)
        assert deliver_pending(connection, root, send_id, CREDENTIALS)
        row = connection.execute(
            "select s.status,s.reason,r.result,r.run from action_send s "
            "left join action_send_result r on r.send_id=s.id where s.id=%s",
            (send_id,),
        ).fetchone()
    assert row is not None and row[:3] == ("failed", reason, None)
    if status == 408:
        # The reason says it now, and without a record it reads as unknown.
        assert row[3] is None
        return
    [call] = row[3]["calls"]
    assert row[3].keys() == {"calls"} and isinstance(call.pop("ms"), int)
    assert call == {
        "operation": "crm.create_task",
        "status": status,
        "write": True,
        "started": True,
        "expected": False,
        "refused": False,
        "unclear": False,
    }


@pytest.mark.parametrize(
    "answer,writes,reads",
    [
        ({"errors": []}, None, None),
        ({}, None, None),
        ({"errors": ["Ida has it"]}, "destination_refused", "destination_refused"),
        # Nobody can read it, so the write may have been done.
        ("Ida has it", "sender_failed", "answer_refused"),
        ({"errors": ""}, "sender_failed", "answer_refused"),
    ],
)
@pytest.mark.parametrize("does", ["update", "read"])
def test_a_refusal_inside_a_200_is_never_taken_for_done(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
    answer: object,
    writes: str | None,
    reads: str | None,
    does: str,
) -> None:
    answer_with(monkeypatch, "POST", answer)
    root = operation_project(tmp_path / "project")
    entry = {"operation": "create_task", "method": "POST", "path": "/tasks"}
    allow(root, {**entry, "reads": True, "refused_at": ["errors"]})
    declare_action(root, does=does)
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest)
        assert deliver_pending(connection, root, send_id, CREDENTIALS)
        row = connection.execute(
            "select s.status,s.reason,r.result,r.run from action_send s "
            "left join action_send_result r on r.send_id=s.id where s.id=%s",
            (send_id,),
        ).fetchone()
    assert row is not None
    reason = reads if does == "read" else writes
    assert row[:3] == ("done" if reason is None else "failed", reason, None)
    if reason == "destination_refused":
        assert [each["refused"] for each in row[3]["calls"]] == [True]
    assert "Ida" not in json.dumps(row[3])
    assert "Ida" not in "".join(capfd.readouterr())
    assert len(transport.requests) == 1


def test_a_send_that_never_left_keeps_the_record_that_says_so(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An earlier version gave these reasons after a write too. So the api takes one
    without a record for unknown."""

    async def unreached(*_: Any, **__: Any) -> sync_sender.SendResult:
        return sync_sender.SendResult("network", None, 0, 0, 0)

    monkeypatch.setattr(sync_sender.SyncSender, "send", unreached)
    root = operation_project(tmp_path / "project")
    digest = load_connection_operation(root, "crm", "create_task").digest
    rows = []
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        for entity_key in ("entity", None):
            send_id = enqueue(connection, digest, entity_key=entity_key)
            assert deliver_pending(connection, root, send_id, CREDENTIALS)
            rows += connection.execute(
                "select s.reason,r.run from action_send s "
                "join action_send_result r on r.send_id=s.id where s.id=%s",
                (send_id,),
            ).fetchall()
    [(unavailable, tried), (refused, none)] = rows
    assert unavailable == "destination_unavailable"
    assert [(call["status"], call["started"]) for call in tried["calls"]] == [
        (None, False)
    ]
    # No row where the action needs one: no call was made at all.
    assert (refused, none) == ("request_refused", {"calls": []})
    assert transport.requests == []


def test_a_body_too_large_to_send_is_not_a_lost_answer(
    tmp_path: Path, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project")
    operation = load_connection_operation(root, "crm", "create_task")
    sent = asyncio.run(
        sync_sender.SyncSender(operation, operation.origin).send(
            "", b"x" * 32769, "", fields={"note": "a"}, secrets=CREDENTIALS
        )
    )
    assert (sent.reason, sent.began) == ("too_large", False)
    assert transport.requests == []


def test_an_action_the_files_no_longer_declare_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    (root / "actions/create_task.yml").unlink()
    assert delivered(database, root, CREDENTIALS) == ("failed", "connection_changed")
    assert transport.requests == []


def sent_without_a_row(database, root: Path) -> tuple[str, str | None]:
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest, entity_key=None)
        assert deliver_pending(connection, root, send_id, CREDENTIALS)
        row = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
    assert row is not None
    return row


def test_a_create_is_sent_without_a_row(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer_with(monkeypatch, "POST", {})
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "POST", "path": "/tasks"})
    declare_action(root, does="create", entity=None, unscoped="The same for everyone.")
    assert sent_without_a_row(database, root) == ("done", None)
    assert json.loads(transport.requests[0][3]) == {
        "action": "create_task",
        "entity_key": None,
        "fields": {"note": "hello"},
    }


def test_an_update_without_a_row_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    assert sent_without_a_row(database, root) == ("failed", "request_refused")
    assert transport.requests == []


def test_a_create_that_names_a_row_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    declare_action(root, does="create")
    assert delivered(database, root, CREDENTIALS) == ("failed", "request_refused")
    assert transport.requests == []


def test_no_row_never_fills_the_key_in_a_path(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project")
    allow(
        root,
        {"operation": "create_task", "method": "POST", "path": "/tasks/{entity_key}"},
    )
    declare_action(root, does="create")
    assert sent_without_a_row(database, root) == ("failed", "request_refused")
    assert transport.requests == []


def result_of(
    database, root: Path, credentials: dict[str, str] = CREDENTIALS
) -> tuple[tuple[str, str | None], list[Any]]:
    """One send, and the result the database was given for it."""
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest)
        assert deliver_pending(connection, root, send_id, credentials)
        row = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
        kept = [
            each[0]
            for each in connection.execute(
                "select result from action_send_result where send_id=%s", (send_id,)
            )
        ]
    assert row is not None
    return row, kept


def test_a_read_gives_its_table_without_the_secret_the_service_echoes(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "GET", "path": "/items/{note}"})
    declare_action(root, does="read", result=[TABLE])
    answer_with(
        monkeypatch,
        "GET",
        {"items": [{"id": f"Bearer {TOKEN}", "stock": 3}, {"id": "b"}], "total": 2},
    )
    empty = dict.fromkeys(("stock", "price", "shown", "since", "changed"))
    status, kept = result_of(database, root)
    assert status == ("done", None)
    assert kept == [
        {
            "items": [
                {"id": "Bearer [redacted]", **empty, "stock": 3},
                {"id": "b", **empty},
            ]
        }
    ]
    method, target, headers, body = transport.requests[0]
    assert (method, target, body) == ("GET", "/items/hello", b"")
    assert "Content-Length" not in headers and "Content-Type" not in headers


def kept_beside(reason: str) -> list[None]:
    """An answer that was too large is kept as the call that was made, so the person
    sees it, and nothing of a result."""
    return [None] if reason == "response_too_large" else []


@pytest.mark.parametrize(
    "document,reason",
    [
        ([{"id": "a", "password": "x"}], "answer_refused"),
        ([{"id": "a"}] * 1001, "response_too_large"),
    ],
)
def test_a_refused_result_is_not_kept(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    document: object,
    reason: str,
) -> None:
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "GET", "path": "/items"})
    declare_action(root, does="read", result=[TABLE])
    answer_with(monkeypatch, "GET", document)
    assert result_of(database, root) == (("failed", reason), kept_beside(reason))


@pytest.mark.parametrize("does", ["update", "read"])
@pytest.mark.parametrize(
    "error",
    [
        ResultTooLargeError("result_rows"),
        ResultRefusedError("result_type"),
        # Each of these read as "changed before the write was sent".
        ValueError("synthetic"),
        KeyError("synthetic"),
        ProjectError("synthetic"),
        MemoryError(),
    ],
)
def test_no_failure_after_a_2xx_reads_as_one_from_before_the_call(
    tmp_path: Path,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    does: str,
    error: Exception,
) -> None:
    def broken(*_: object) -> None:
        raise error

    monkeypatch.setattr(action_lane, "read_result", broken)
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "GET", "path": "/items"})
    declare_action(root, does=does, result=[TABLE])
    answer_with(monkeypatch, "GET", [])
    reason = "sender_failed"
    if does == "read":
        large = isinstance(error, ResultTooLargeError)
        reason = "response_too_large" if large else "answer_refused"
    assert result_of(database, root) == (("failed", reason), kept_beside(reason))
    assert len(transport.requests) == 1


def test_a_result_nothing_can_keep_fails_and_is_not_lost_in_silence(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "GET", "path": "/items"})
    declare_action(root, does="read", result=[TABLE])
    answer_with(monkeypatch, "GET", [])
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest)
        # A database that has no way to keep a result, undone when the send raises.
        with (
            pytest.raises(psycopg.errors.UndefinedFunction),
            connection.transaction(),
        ):
            connection.execute(
                "drop function public.action_send_finish(uuid,text,text,jsonb)"
            )
            deliver_pending(connection, root, send_id, CREDENTIALS)
        row = connection.execute(
            "select status from action_send where id=%s", (send_id,)
        ).fetchone()
    assert row is not None and row[0] != "done"


def read(rows: object, secrets: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    forms = [form for value in secrets for form in credential_forms(value)]
    return read_result(TABLE, json.dumps(rows).encode(), forms)["items"]


def test_every_type_comes_out_as_it_is_declared() -> None:
    answer = (
        b'{"items": [{"id": "a", "stock": 3, "price": 12.10, "shown": false,'
        b'"since": "2026-12-23", "changed": "2026-12-23T09:00:00Z"},'
        b'{"id": null, "price": "0.1"}]}'
    )
    assert read_result(TABLE, answer, ()) == {
        "items": [
            {
                "id": "a",
                "stock": 3,
                "price": "12.10",
                "shown": False,
                "since": "2026-12-23",
                "changed": "2026-12-23T09:00:00+00:00",
            },
            {
                "id": None,
                "stock": None,
                "price": "0.1",
                "shown": None,
                "since": None,
                "changed": None,
            },
        ]
    }


@pytest.mark.parametrize(
    "row",
    [
        {"id": 7},
        {"id": ["a"]},
        {"id": "a\0"},
        {"id": "\ud800"},
        {"stock": "3"},
        {"stock": True},
        {"stock": 1.5},
        {"stock": 2**53},
        {"price": "1e3"},
        {"price": "12,10"},
        {"price": True},
        {"price": "1" * 39},
        {"shown": "true"},
        {"shown": 1},
        {"since": "23-12-2026"},
        {"since": "2026-02-30"},
        {"since": "2026-12-23T09:00:00Z"},
        {"changed": "2026-12-23T09:00:00"},
        {"undeclared": "a"},
        {"ID": "a"},
    ],
)
def test_a_value_of_another_type_or_column_refuses_the_whole_answer(
    row: dict[str, Any],
) -> None:
    with pytest.raises(ResultRefusedError) as refused:
        read([{"id": "fine"}, row])
    assert not isinstance(refused.value, ResultTooLargeError)
    assert str(refused.value) in {"result_type", "result_column_undeclared"}


@pytest.mark.parametrize(
    "answer",
    [
        b"",
        b"<html>",
        b"\xff",
        b'{"items": {"id": "a"}}',
        b'{"other": []}',
        b'"items"',
        b'[["a"]]',
        b'[{"price": NaN}]',
        b'[{"price": 1e999999999}]',
        b"[" * 100_000,
    ],
)
def test_an_answer_that_is_no_table_is_refused_without_its_text(answer: bytes) -> None:
    with pytest.raises(ResultRefusedError) as refused:
        read_result(TABLE, answer, ())
    assert str(refused.value).startswith("result_")
    assert refused.value.__cause__ is None


def test_a_result_is_never_cut(monkeypatch: pytest.MonkeyPatch) -> None:
    assert len(read([{"id": "a"}] * 1000)) == 1000
    with pytest.raises(ResultTooLargeError):
        read([{"id": "a"}] * 1001)
    monkeypatch.setattr(action_result, "MAX_RESULT_BYTES", 200)
    assert read([{"id": "a"}])
    with pytest.raises(ResultTooLargeError):
        read([{"id": "\u00e9" * 100}])


def test_a_secret_leaves_no_cell_in_any_form_or_type() -> None:
    secret = "s3cret/with+signs"
    encoded = [form for form in credential_forms(secret) if form != secret]
    rows = read(
        [{"id": f"<{form}>"} for form in (secret, quote(secret, safe=""), *encoded)],
        (secret,),
    )
    assert {row["id"] for row in rows} == {"<[redacted]>"}
    # A number or a date cannot say that something was taken out.
    [row] = read(
        [{"stock": 83749283, "price": "83749283", "since": "2026-12-23"}],
        ("83749283", "2026-12-23"),
    )
    assert (row["stock"], row["price"], row["since"]) == (None, None, None)


def test_the_secrets_are_looked_up_once_for_an_answer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built: list[object] = []
    real = action_result.written_redactor

    def counted(values: Iterable[str]) -> Callable[[str], str]:
        built.append(values)
        return real(values)

    monkeypatch.setattr(action_result, "written_redactor", counted)
    rows = read([{"id": f"<{TOKEN}> {number}"} for number in range(50)], (TOKEN,))
    assert [row["id"] for row in rows] == [f"<[redacted]> {n}" for n in range(50)]
    # A key file has over a thousand forms: built for each cell, a full table
    # outlives the child, which is killed and leaves a send that says nothing.
    assert len(built) == 1


def test_a_signing_key_leaves_no_cell_without_its_label() -> None:
    key = base64.b64encode(b"k" * 32).decode()
    rows = read(
        [{"id": f"<{form}>"} for form in (f"whsec_{key}", key, key.rstrip("="))],
        (f"whsec_{key}",),
    )
    assert {row["id"] for row in rows} == {"<[redacted]>"}


@pytest.mark.parametrize(
    "address,tokens,words",
    [
        (
            "/services/T00000000/B00000000/AbCdEfGhIjKlMnOpQrStUvWx",
            ["AbCdEfGhIjKlMnOpQrStUvWx", "T00000000"],
            ["services"],
        ),
        (
            "/bot123456:ABC-DEF1234ghIkl/sendMessage",
            ["bot123456:ABC-DEF1234ghIkl", "ABC-DEF1234ghIkl"],
            ["sendMessage"],
        ),
        (
            "/run?sv=1.0&sig=ab%2Bcd%3D12345678",
            ["ab%2Bcd%3D12345678", "ab+cd=12345678"],
            ["run", "1.0"],
        ),
        # Six characters are enough where a letter and a digit are among them.
        ("/hooks/ab12cd/", ["ab12cd", "/hooks/ab12cd"], ["hooks", "ab12"]),
        ("/run/?a=b1c2d3", ["b1c2d3", "/run?a=b1c2d3"], ["run"]),
        # Its name says that it is one, whatever it looks like.
        (
            "/run?access_token=qwerty&code=wxyz&sig=1234&user=somebody",
            ["qwerty", "wxyz", "1234"],
            ["somebody", "access_token"],
        ),
        (
            "/run;key=abcd;v=2/head.pay1oad.s1gnature",
            ["abcd", "pay1oad", "s1gnature", "head.pay1oad.s1gnature"],
            ["head", "run"],
        ),
        ("/bot12%3AAb1cde/go", ["bot12%3AAb1cde", "bot12:Ab1cde", "Ab1cde"], ["bot12"]),
        ("/run?ab+cd1234efgh5678", ["ab+cd1234efgh5678", "cd1234efgh5678"], ["run"]),
        ("/run/123456789012", ["123456789012"], ["12345678901"]),
        # Judged as it reads decoded, where %20 is no digit and a day is a day.
        (
            "/new/order?text=a%20new%20order%20came&more=a+new+order+came"
            "&sv=2026-01-01&se=2026-01-01T10%3A30%3A00Z&day=20260101&n=1234567",
            [],
            [
                "a new order came",
                "2026-01-01",
                "2026-01-01T10:30:00Z",
                "20260101",
                "1234567",
            ],
        ),
    ],
)
def test_the_token_in_a_secret_url_leaves_no_cell(
    tmp_path: Path, address: str, tokens: list[str], words: list[str]
) -> None:
    root = operation_project(tmp_path / "project")
    name = "CONNECTION__CRM__URL"
    redeclare(
        root,
        secret_names=[name],
        auth={"url": name},
        allow=[{"operation": "create_task", "method": "POST"}],
    )
    operation = load_connection_operation(root, "crm", "create_task")
    secrets = {name: f"https://public.test{address}"}
    _, headers = operation.request(
        secrets, b"", fields={}, send_id="send-1", timestamp=1700000000
    )
    carried = operation.sent_credentials(secrets, headers, None)
    rows = read([{"id": f"<{token}>"} for token in tokens], carried)
    assert {row["id"] for row in rows} <= {"<[redacted]>"}
    # The plain words around it are no secret.
    assert [row["id"] for row in read([{"id": w} for w in words], carried)] == words


def test_what_was_made_of_the_secrets_counts_as_one(tmp_path: Path) -> None:
    root = operation_project(tmp_path / "project")
    redeclare(
        root,
        secret_names=["CONNECTION__CRM__USER", "CONNECTION__CRM__PASSWORD"],
        auth={
            "basic": {
                "username": "CONNECTION__CRM__USER",
                "password": "CONNECTION__CRM__PASSWORD",
            }
        },
        headers={"X-Api-Version": "2026"},
    )
    operation = load_connection_operation(root, "crm", "create_task")
    secrets = {
        "CONNECTION__CRM__USER": "robot",
        "CONNECTION__CRM__PASSWORD": "synthetic",
    }
    _, headers = operation.request(
        secrets, b"", fields={"note": "a"}, send_id="send-1", timestamp=1700000000
    )
    carried = operation.sent_credentials(secrets, headers, "minted-token")
    pair = dict(headers)["Authorization"].removeprefix("Basic ")
    assert set(carried) == {"robot", "synthetic", "minted-token", pair}


def test_a_decimal_is_exact() -> None:
    [row] = read_result(TABLE, b'[{"price": 0.10000000000000000001}]', ())["items"]
    assert Decimal(row["price"]) == Decimal("0.10000000000000000001")
