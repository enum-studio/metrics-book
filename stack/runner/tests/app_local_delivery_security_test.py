"""mb apps try --queued against the real database: it holds the sender's rights and no
more, the database decides as it does for the sender, and a send is posted once."""

import base64
import hashlib
import hmac
import json
import subprocess
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import h11
import pytest
from app_action_lane_security_test import (
    APP,
    PERSON,
    SECRET,
    ended,
    enqueue,
    queue,
    root,
    write,
)

from metrics_book.app_backends import local_delivery
from metrics_book.app_backends.local_delivery import (
    PSQL,
    Delivery,
    LocalStack,
    Queue,
    script,
)
from metrics_book.app_backends.try_operation import Address, local_address
from metrics_book_runner.records import Connection

__all__ = ["queue", "root"]

STACK = "http://localhost:3999"


class Backend(ThreadingHTTPServer):
    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.status = 200
        # Bytes the answer's Content-Length promises and never sends.
        self.missing = 0
        # What is written in place of an answer, before the connection closes.
        self.cut: bytes | None = None
        self.received: list[tuple[str, dict[str, str], bytes]] = []


class Handler(BaseHTTPRequestHandler):
    server: Backend

    def log_message(self, *_: object) -> None:
        pass

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        headers = {name.lower(): value for name, value in self.headers.items()}
        self.server.received.append((self.path, headers, body))
        if self.server.cut is not None:
            self.wfile.write(self.server.cut)
            return
        # An app that repeats what it was given.
        said = f"{SECRET} {headers['webhook-signature']}".encode()
        self.send_response(self.server.status)
        if self.server.status == 302:
            self.send_header("Location", "http://192.0.2.1/elsewhere")
        self.send_header("Content-Length", str(len(said) + self.server.missing))
        self.end_headers()
        self.wfile.write(said)


@pytest.fixture
def backend() -> Iterator[Backend]:
    server = Backend()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.shutdown()
    server.server_close()


@pytest.fixture
def psql(database, queue: Connection) -> Iterator[Any]:
    # What one test leaves waiting is not the next one's.
    nothing_waits = (
        "update action_send set status='failed',reason='grant_expired',"
        "finished_at=clock_timestamp() where status='pending'"
    )
    queue.execute(nothing_waits)
    command = [
        f"--dbname={database.dbname}" if each.startswith("--dbname=") else each
        for each in PSQL
    ]

    def run(text: str) -> str:
        made = subprocess.run(
            [
                *("docker", "exec", "-i", "--user", "postgres", database.container),
                *command,
            ],
            check=False,
            input=text,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if made.returncode != 0:
            raise PermissionError(made.stderr)
        return made.stdout

    yield run
    queue.execute(nothing_waits)


def address(backend: Backend) -> Address:
    found = local_address(f"http://127.0.0.1:{backend.server_address[1]}")
    assert found is not None
    return found


@pytest.fixture
def delivery(root: Path, backend: Backend, psql: Any) -> Delivery:
    return Delivery(
        root, "purchasing", address(backend), SECRET, LocalStack(STACK, Queue(psql))
    )


def record(connection: Connection, send_id: str) -> Any:
    row = connection.execute(
        "select run from action_send_result where send_id=%s", (send_id,)
    ).fetchone()
    return None if row is None else row[0]


def test_a_press_is_delivered_once_signed_and_ends_as_done(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    send_id = enqueue(queue, root, fields={"comment": "Æ, 'soon' \\ $$ 1.10"})
    [made] = delivery.round().ended

    assert (made["id"], made["outcome"], made["status"]) == (send_id, "done", 200)
    assert ended(queue, send_id) == ("done", None)
    [(path, headers, body)] = backend.received
    assert path == "/metrics-book/operations/approve_order"
    sent = json.loads(body)
    assert sent["id"] == send_id == headers["webhook-id"]
    assert sent["stack"] == STACK
    assert sent["origin"] == delivery.address.origin
    assert sent["person"] == {"id": PERSON, "attributes": {"markets": ["DK", "SE"]}}
    assert sent["fields"] == {"comment": "Æ, 'soon' \\ $$ 1.10"}
    signed = f"{send_id}.{headers['webhook-timestamp']}.".encode() + body
    mac = hmac.new(b"k" * 32, signed, hashlib.sha256).digest()
    assert headers["webhook-signature"] == "v1," + base64.b64encode(mac).decode()
    # The record says who made the call, and holds neither key nor signature.
    [call] = record(queue, send_id)["calls"]
    assert call["local"] is True
    assert (call["status"], call["started"]) == (200, True)
    assert call["unclear"] is False
    for secret in (SECRET.removeprefix("whsec_"), headers["webhook-signature"][3:]):
        assert secret.rstrip("=") not in json.dumps([made, call])

    assert delivery.round().ended == ()
    assert len(backend.received) == 1


@pytest.mark.parametrize(
    ("status", "outcome", "reason"),
    [
        (409, "refused", "destination_refused"),
        (408, "unknown", "sender_failed"),
        (500, "unknown", "sender_failed"),
        (302, "unknown", "sender_failed"),
    ],
)
def test_an_answer_means_what_it_means_to_the_sender(
    root: Path,
    queue: Connection,
    backend: Backend,
    delivery: Delivery,
    status: int,
    outcome: str,
    reason: str,
) -> None:
    backend.status = status
    send_id = enqueue(queue, root)
    [made] = delivery.round().ended

    assert made["outcome"] == outcome
    assert ended(queue, send_id) == ("failed", reason)
    assert delivery.round().ended == ()
    assert len(backend.received) == 1


def test_a_2xx_cut_off_before_its_length_is_nobody_can_tell(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    backend.missing = 8
    send_id = enqueue(queue, root)
    [made] = delivery.round().ended

    assert (made["outcome"], made["status"]) == ("unknown", 200)
    assert ended(queue, send_id) == ("failed", "sender_failed")
    # Without the mark, Sent would read the 2xx as a part that was done.
    [call] = record(queue, send_id)["calls"]
    assert call["unclear"] is True


# The status is a 2xx and a refusal: neither counts before its headers have ended.
@pytest.mark.parametrize("status", ["200 OK", "409 Conflict"])
@pytest.mark.parametrize(
    "headers",
    ["", "Content-Type: text/plain\r\n", "Content-Length: 0\r\nContent-Ty"],
)
def test_an_answer_cut_off_inside_its_headers_is_nobody_can_tell(
    root: Path,
    queue: Connection,
    backend: Backend,
    delivery: Delivery,
    status: str,
    headers: str,
) -> None:
    cut = f"HTTP/1.1 {status}\r\n{headers}".encode()
    # The deployed sender reads with h11, which has no answer in these bytes.
    sender = h11.Connection(h11.CLIENT)
    sender.send(h11.Request(method="POST", target="/", headers=[("Host", "app.test")]))
    sender.send(h11.EndOfMessage())
    sender.receive_data(cut)
    assert sender.next_event() is h11.NEED_DATA
    sender.receive_data(b"")
    with pytest.raises(h11.RemoteProtocolError):
        sender.next_event()

    backend.cut = cut
    send_id = enqueue(queue, root)
    [made] = delivery.round().ended

    assert (made["outcome"], made["status"]) == ("unknown", None)
    assert ended(queue, send_id) == ("failed", "sender_failed")
    [call] = record(queue, send_id)["calls"]
    assert (call["status"], call["started"]) == (None, True)
    assert delivery.round().ended == ()
    assert len(backend.received) == 1


def test_an_app_that_does_not_run_is_said_to_be_not_reached(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    backend.shutdown()
    backend.server_close()
    send_id = enqueue(queue, root)
    [made] = delivery.round().ended

    assert made["outcome"] == "not_reached"
    assert ended(queue, send_id) == ("failed", "destination_unavailable")
    [call] = record(queue, send_id)["calls"]
    assert call["started"] is False


@pytest.mark.parametrize(
    ("statement", "reason"),
    [
        (
            "update action_send_grant set issued_at=now()-interval '20 minutes',"
            "expires_at=now()-interval '10 minutes' where send_id=%(send)s",
            "grant_expired",
        ),
        (
            "insert into paused(name,paused_by) "
            "select 'purchasing','operator' where %(send)s::uuid is not null",
            "paused",
        ),
        (
            "update access_assignment set roles='{viewer}',revision=revision+1 "
            "where accepted_user_id=%(person)s and %(send)s::uuid is not null",
            "access_changed",
        ),
        (
            'update access_assignment set attributes=\'{"markets":["DK"]}\','
            "revision=revision+1 "
            "where accepted_user_id=%(person)s and %(send)s::uuid is not null",
            "access_changed",
        ),
    ],
)
def test_the_database_ends_a_send_for_the_senders_reasons_and_nothing_is_posted(
    root: Path,
    queue: Connection,
    backend: Backend,
    delivery: Delivery,
    statement: str,
    reason: str,
) -> None:
    send_id = enqueue(queue, root)
    try:
        queue.execute(statement, {"send": send_id, "person": PERSON})
        [made] = delivery.round().ended
    finally:
        queue.execute("delete from paused")

    # The sender's role cannot read why, and the command does not guess.
    assert (made["outcome"], made["reason"]) == ("not_sent", None)
    assert ended(queue, send_id) == ("failed", reason)
    assert backend.received == []


def test_a_changed_app_file_sends_nothing(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    send_id = enqueue(queue, root)
    write(root, "apps/purchasing.yml", {**APP, "attributes": ["markets"]})
    [made] = delivery.round().ended

    assert made["outcome"] == "not_sent"
    assert ended(queue, send_id) == ("failed", "connection_changed")
    assert backend.received == []


def test_a_send_to_a_connection_is_left_waiting(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    body = {"action": "create_task", "entity_key": "1", "fields": {}}
    row = queue.execute(
        "insert into action_send(action,connection,operation,entity_key,fields,"
        "requested_by,requested_by_kind,body_digest,operation_digest) values("
        "'create_task','crm','create_task','1','{}',%s,'person',"
        "encode(sha256(convert_to(%s::jsonb::text,'UTF8')),'hex'),repeat('a',64)) "
        "returning id::text",
        (PERSON, json.dumps(body)),
    ).fetchone()
    assert row is not None
    made = delivery.round()

    assert made.ended == ()
    assert [each["id"] for each in made.left] == [row[0]]
    assert ended(queue, row[0]) == ("pending", None)
    assert backend.received == []


def test_a_send_that_waits_for_the_api_is_held_until_it_answers(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    send_id = enqueue(queue, root)
    queue.execute("update action_send set needs_release=true where id=%s", (send_id,))
    made = delivery.round()

    assert ([each["id"] for each in made.held], made.ended) == ([send_id], ())
    assert backend.received == []
    # The api was asked, and its yes lets the send go.
    assert queue.execute(
        "select public.action_send_release(id,release_wanted_at) "
        "from action_send where id=%s",
        (send_id,),
    ).fetchone() == (True,)
    [released] = delivery.round().ended
    assert released["outcome"] == "done"


def test_a_run_that_breaks_off_while_posting_ends_as_nobody_can_tell(
    root: Path,
    queue: Connection,
    delivery: Delivery,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[object] = []

    def broken(*arguments: object, **_: object) -> None:
        calls.append(arguments)
        raise KeyboardInterrupt

    monkeypatch.setattr(local_delivery, "exchange", broken)
    send_id = enqueue(queue, root)
    with pytest.raises(KeyboardInterrupt):
        delivery.round()

    assert ended(queue, send_id) == ("failed", "sender_failed")
    assert delivery.round().ended == ()
    assert len(calls) == 1


def test_a_run_that_was_killed_after_the_take_is_never_sent_again(
    root: Path, queue: Connection, backend: Backend, delivery: Delivery
) -> None:
    send_id = enqueue(queue, root)
    row = delivery.stack.queue.read(send_id)
    assert row is not None
    request = {
        "id": send_id,
        "connection": "purchasing",
        "operation": "approve_order",
        "body_digest": row["body_digest"],
        "operation_digest": row["operation_digest"],
    }
    assert delivery.stack.queue.take(request) is not None
    assert delivery.stack.queue.take(request) is None
    assert delivery.round().ended == ()
    assert ended(queue, send_id) == ("sending", None)
    queue.execute(
        "update action_send set requested_at=requested_at-interval '5 minutes',"
        "started_at=started_at-interval '5 minutes' where id=%s",
        (send_id,),
    )
    assert delivery.round().ended == ()

    assert ended(queue, send_id) == ("failed", "sender_failed")
    assert backend.received == []


def test_a_session_holds_the_senders_role_and_nothing_of_the_operator(
    psql: Any,
) -> None:
    who = (
        "select json_build_array(session_user,current_user,"
        "current_setting('is_superuser'));"
    )
    assert json.loads(psql(script(who))) == ["sync_grant_consumer"] * 2 + ["off"]
    for refused in (
        "select count(*) from public.action_send;",
        "update public.action_send set status='done';",
        'select count(*) from public."user";',
        "select public.action_send_release(gen_random_uuid(),now());",
        "create role escaped;",
    ):
        with pytest.raises(PermissionError, match="permission denied"):
            psql(script(refused))


def test_a_role_with_more_than_the_senders_rights_is_refused(
    psql: Any, database
) -> None:
    def operator(statement: str) -> None:
        subprocess.run(
            [
                *("docker", "exec", "--user", "postgres", database.container),
                *("psql", "--dbname", database.dbname, "--command", statement),
            ],
            check=True,
            capture_output=True,
        )

    operator("alter role sync_grant_consumer createdb")
    try:
        with pytest.raises(PermissionError, match="insufficient_privilege"):
            psql(script("select 1;"))
    finally:
        operator("alter role sync_grant_consumer nocreatedb")


def test_no_value_can_end_its_statement(psql: Any) -> None:
    value = "x'); reset session authorization; create role escaped; --\n\\! id"
    text = script(local_delivery.READ, {"id": value})

    assert value not in text
    with pytest.raises(PermissionError, match="invalid input syntax for type uuid"):
        psql(text)
