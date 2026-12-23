"""The sender holds an action to its own file, also where `mb check` was skipped."""

import json
from collections.abc import Iterator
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

from metrics_book.project.action_kinds import (
    ActionCallRefusedError,
    load_declared_action,
)
from metrics_book.project.connection_operations import load_connection_operation
from metrics_book_runner import action_result
from metrics_book_runner.action_lane import deliver_pending
from metrics_book_runner.action_result import (
    ResultRefusedError,
    ResultTooLargeError,
    read_result,
)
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


def answer_with(monkeypatch: pytest.MonkeyPatch, method: str, document: object) -> None:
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
        handler.send_response(200)
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)

    monkeypatch.setattr(Handler, f"do_{method}", respond, raising=False)


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
def test_a_read_never_reaches_an_operation_that_writes(
    tmp_path: Path, database, transport: Receiver, method: str
) -> None:
    root = operation_project(tmp_path / "project", method)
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


def test_an_action_the_files_no_longer_declare_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    (root / "actions/create_task.yml").unlink()
    assert delivered(database, root, CREDENTIALS) == ("failed", "connection_changed")
    assert transport.requests == []


@pytest.fixture
def rowless(database) -> Iterator[Any]:
    """The queue as it will be when the api can queue a send without a row: the
    column takes null, and nothing else of it changes."""
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        connection.execute(
            "alter table action_send alter column entity_key drop not null"
        )
        yield database
        connection.execute(
            "delete from action_send_grant g using action_send s "
            "where s.id=g.send_id and s.entity_key is null"
        )
        connection.execute("delete from action_send where entity_key is null")
        connection.execute(
            "alter table action_send alter column entity_key set not null"
        )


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
    tmp_path: Path, rowless, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer_with(monkeypatch, "POST", {})
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "POST", "path": "/tasks"})
    declare_action(root, does="create", entity=None, unscoped="The same for everyone.")
    assert sent_without_a_row(rowless, root) == ("done", None)
    assert json.loads(transport.requests[0][3]) == {
        "action": "create_task",
        "entity_key": None,
        "fields": {"note": "hello"},
    }


def test_an_update_without_a_row_sends_nothing(
    tmp_path: Path, rowless, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    assert sent_without_a_row(rowless, root) == ("failed", "request_refused")
    assert transport.requests == []


def test_a_create_that_names_a_row_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    declare_action(root, does="create")
    assert delivered(database, root, CREDENTIALS) == ("failed", "request_refused")
    assert transport.requests == []


def test_no_row_never_fills_the_key_in_a_path(
    tmp_path: Path, rowless, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project")
    allow(
        root,
        {"operation": "create_task", "method": "POST", "path": "/tasks/{entity_key}"},
    )
    declare_action(root, does="create")
    assert sent_without_a_row(rowless, root) == ("failed", "request_refused")
    assert transport.requests == []


@pytest.fixture
def keeping(database) -> Iterator[Any]:
    """The function the lane gives a result to, as the api's half will add it."""
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        connection.execute("create table kept_result(send uuid,answer jsonb)")
        connection.execute(
            "create function public.action_send_finish(send uuid,result text,"
            "failure_reason text,answer jsonb) returns void language sql as $$ "
            "select public.action_send_finish(send,result,failure_reason); "
            "insert into public.kept_result values(send,answer) $$"
        )
        yield database
        connection.execute(
            "drop function public.action_send_finish(uuid,text,text,jsonb)"
        )
        connection.execute("drop table kept_result")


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
            each[0] for each in connection.execute("select answer from kept_result")
        ]
    assert row is not None
    return row, kept


def test_a_read_gives_its_table_without_the_secret_the_service_echoes(
    tmp_path: Path, keeping, transport: Receiver, monkeypatch: pytest.MonkeyPatch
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
    status, kept = result_of(keeping, root)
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


@pytest.mark.parametrize(
    "document,reason",
    [
        ([{"id": "a", "password": "x"}], "sender_failed"),
        ([{"id": "a"}] * 1001, "response_too_large"),
    ],
)
def test_a_refused_result_is_not_kept(
    tmp_path: Path,
    keeping,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    document: object,
    reason: str,
) -> None:
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "GET", "path": "/items"})
    declare_action(root, does="read", result=[TABLE])
    answer_with(monkeypatch, "GET", document)
    assert result_of(keeping, root) == (("failed", reason), [])


def test_a_result_nothing_can_keep_fails_and_is_not_lost_in_silence(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = operation_project(tmp_path / "project")
    allow(root, {"operation": "create_task", "method": "GET", "path": "/items"})
    declare_action(root, does="read", result=[TABLE])
    answer_with(monkeypatch, "GET", [])
    with pytest.raises(psycopg.errors.UndefinedFunction):
        delivered(database, root, CREDENTIALS)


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
    target, headers = operation.request(
        secrets, b"", fields={"note": "a"}, send_id="send-1", timestamp=1700000000
    )
    carried = operation.sent_credentials(secrets, target, headers, "minted-token")
    pair = dict(headers)["Authorization"].removeprefix("Basic ")
    assert set(carried) == {"robot", "synthetic", "minted-token", pair}


def test_a_decimal_is_exact() -> None:
    [row] = read_result(TABLE, b'[{"price": 0.10000000000000000001}]', ())["items"]
    assert Decimal(row["price"]) == Decimal("0.10000000000000000001")
