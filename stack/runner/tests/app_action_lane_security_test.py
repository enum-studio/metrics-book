"""What the send process gives an app: one signed request for what the database just let
go, and nothing at all where any part of it has changed."""

import base64
import hashlib
import hmac
import io
import json
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import psycopg
import pytest
import yaml
from action_lane_security_test import stand_by
from runner_support import write_project
from sync_sender_security_test import (
    Handler,
    Receiver,
    dial,
    https,
    transport,
)

from metrics_book.project import load_project
from metrics_book.project.app_operations import load_app_operation
from metrics_book_runner import (
    action_lane,
    context,
    descendants,
    identity,
    sync_worker,
)
from metrics_book_runner.action_lane import deliver_pending
from metrics_book_runner.context import action_environment
from metrics_book_runner.identity import sync_credentials
from metrics_book_runner.lane_environment import lane_environment
from metrics_book_runner.records import Connection

__all__ = ["dial", "https", "transport"]

KEY = "CONNECTION__PURCHASING__SIGNING_KEY"
SECRET = "whsec_" + base64.b64encode(b"k" * 32).decode()
STACK = "https://metrics.example.com"
ORIGIN = "https://public.test"
PERSON = "app_action_fixture"
ATTRIBUTES = '{"markets":["DK","SE"],"region":["north"],"seniority":3}'
APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": ORIGIN,
    "permissions": {
        "edit_orders": {"label": "Edit orders", "roles": ["admin"], "writes": True},
        "close_books": {"label": "Close books", "roles": ["admin"], "writes": True},
    },
    "attributes": ["markets", "regions", "seniority"],
    "screens": {
        "orders": {"label": "Orders", "path": "/orders", "permission": "edit_orders"}
    },
    "operations": {
        "approve_order": {
            "path": "/metrics-book/operations/approve_order",
            "object": "purchase_order",
            "permission": "edit_orders",
        }
    },
}


def write(root: Path, path: str, document: object) -> None:
    (root / path).parent.mkdir(exist_ok=True)
    (root / path).write_text(yaml.safe_dump(document))


def secret(name: str) -> dict[str, object]:
    return {
        "name": name,
        "used_by": ["jobs"],
        "description": "Synthetic action fixture",
        "required": True,
        "rotate_days": 90,
    }


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    made = write_project(tmp_path / "project")
    write(made, "apps/purchasing.yml", APP)
    target = {"app": "purchasing", "operation": "approve_order"}
    write(made, "actions/approve_order.yml", {"label": "Approve", "target": target})
    entries = yaml.safe_load((made / "secrets.yml").read_text())
    write(made, "secrets.yml", [*entries, secret(KEY)])
    monkeypatch.setenv("PUBLIC_BASE_URL", f"{STACK}/")
    monkeypatch.delenv("APP_ORIGINS", raising=False)
    monkeypatch.setattr(Handler, "do_POST", Handler.do_PUT, raising=False)
    return made


@pytest.fixture
def queue(database) -> Iterator[Connection]:
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        connection.execute(
            'insert into "user"(id,name,email,provider,email_verified_at_sign_in) '
            "values (%s,'Fixture','app_action@example.com','oidc',true) "
            "on conflict (id) do nothing",
            (PERSON,),
        )
        stand_by(connection)
        connection.execute(
            "delete from access_assignment where accepted_user_id=%s", (PERSON,)
        )
        connection.execute(
            "insert into access_assignment"
            "(email,provider,roles,attributes,created_by,accepted_user_id,accepted_at) "
            "values('app_action@example.com','oidc','{admin,viewer}',"
            "%s::jsonb,'fixture',%s,now())",
            (ATTRIBUTES, PERSON),
        )
        yield connection


def live_key(connection: Connection) -> str:
    connection.execute(
        "insert into service_account(name,api_keys_allowed) values(%s,true) "
        "on conflict (name) do update set api_keys_allowed=true",
        (PERSON,),
    )
    connection.execute(
        "insert into service_account_api_key"
        "(account,slot,key_digest,created_by,expires_at) "
        "values(%s,1,md5(%s)||md5(%s),'fixture',now()+interval '1 day') "
        "on conflict do nothing",
        (PERSON, PERSON, PERSON),
    )
    row = connection.execute(
        "select 'api_key:'||id from service_account_api_key "
        "where account=%s and revoked_at is null",
        (PERSON,),
    ).fetchone()
    assert row is not None
    return str(row[0])


def enqueue(
    connection: Connection,
    root: Path,
    *,
    fields: dict[str, object] | None = None,
    key: str | None = "PO-1042",
    kind: str = "person",
    digest: str | None = None,
) -> str:
    operation = load_app_operation(root, "purchasing", "approve_order")
    fields = fields or {}
    # A service account's send leaves only while the key it was asked with is live.
    credential = live_key(connection) if kind == "service_account" else None
    row = connection.execute(
        "select public.action_send_enqueue(%s,%s,%s,%s,%s::jsonb,%s,%s,%s,%s,%s,%s,"
        "%s,%s,%s::jsonb,%s,%s,%s,%s::text[],now(),%s::jsonb,%s,"
        "%s,%s::integer,%s,%s::jsonb)",
        (
            "approve_order",
            "purchasing",
            "approve_order",
            key,
            json.dumps(fields),
            kind,
            PERSON,
            ["admin"],
            "api",
            None,
            None,
            uuid4(),
            None,
            json.dumps([{"name": n, "type": "text", "max": 10000} for n in fields]),
            digest or operation.digest,
            None,
            None,
            [],
            ATTRIBUTES,
            credential,
            uuid4(),
            None,
            False,
            None,
        ),
    ).fetchone()
    assert row is not None
    return str(row[0])


def ended(connection: Connection, send_id: str) -> tuple[object, ...] | None:
    return connection.execute(
        "select status,reason from action_send where id=%s", (send_id,)
    ).fetchone()


def test_the_app_gets_the_contracts_claims_signed_and_no_address(
    root: Path, queue: Connection, transport: Receiver
) -> None:
    send_id = enqueue(queue, root, fields={"comment": "Æ, soon"})
    assert deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert ended(queue, send_id) == ("done", None)
    [(method, path, headers, body)] = transport.requests
    assert (method, path) == ("POST", "/metrics-book/operations/approve_order")
    assert json.loads(body) == {
        "contract": "trial-1",
        "stack": STACK,
        "origin": ORIGIN,
        "operation": "approve_order",
        "permission": "edit_orders",
        "id": send_id,
        # Not the number, not `region`, which the file does not list, and not
        # `regions`, which the person has none of.
        "person": {"id": PERSON, "attributes": {"markets": ["DK", "SE"]}},
        "key": "PO-1042",
        "fields": {"comment": "Æ, soon"},
    }
    assert b"app_action@example.com" not in body
    given = {name.lower(): value for name, value in headers.items()}
    assert given["webhook-id"] == send_id
    assert given["content-type"] == "application/json"
    signed = f"{send_id}.{given['webhook-timestamp']}.".encode() + body
    mac = hmac.new(b"k" * 32, signed, hashlib.sha256).digest()
    assert given["webhook-signature"] == "v1," + base64.b64encode(mac).decode()
    assert SECRET not in str(headers)
    # It was taken, so it leaves once.
    assert not deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert len(transport.requests) == 1


GUEST = "8f14e45f-ceea-467f-a0e6-4d0b8d2f5a11"


@pytest.fixture
def guest_send(queue: Connection, root: Path) -> Iterator[str]:
    """A send of a guest of an open demo, queued as the api queues it."""
    digest = load_app_operation(root, "purchasing", "approve_order").digest
    binding = f"approve_order/purchasing/approve_order/{digest}"

    def clear() -> None:
        queue.execute(
            "delete from action_send_grant g using action_send s "
            "where s.id=g.send_id and s.requested_by_kind='anonymous'"
        )
        queue.execute("delete from action_send where requested_by_kind='anonymous'")
        queue.execute("delete from delivery_configuration")

    clear()
    queue.execute(
        "insert into delivery_configuration"
        "(project_name,digest,action_bindings,channels,guest_actions) "
        "values('guest_lane',repeat('d',64),%s,'{}',%s)",
        ([binding], [binding]),
    )
    row = queue.execute(
        "select public.action_send_enqueue_guest(%s,repeat('a',64),'{viewer}',%s,now(),"
        "%s,'approve_order','purchasing','approve_order',%s,'PO-1042','{}','[]')",
        (GUEST, uuid4(), uuid4(), digest),
    ).fetchone()
    assert row is not None
    yield str(row[0])
    clear()


def test_the_app_is_told_of_a_guest_and_of_nothing_more(
    root: Path, queue: Connection, transport: Receiver, guest_send: str
) -> None:
    assert deliver_pending(queue, root, guest_send, {KEY: SECRET})
    assert ended(queue, guest_send) == ("done", None)
    [(_, _, headers, body)] = transport.requests
    assert json.loads(body)["person"] == {
        "id": f"guest:{GUEST}",
        "name": "Guest",
        "guest": True,
        "attributes": {},
    }
    # The digest of the address stays where it is counted.
    assert b"a" * 64 not in body
    assert "a" * 64 not in str(headers)


def test_a_guests_send_ends_unsent_once_the_deploy_takes_no_guests(
    root: Path, queue: Connection, transport: Receiver, guest_send: str
) -> None:
    queue.execute("update delivery_configuration set guest_actions='{}'")
    assert not deliver_pending(queue, root, guest_send, {KEY: SECRET})
    assert ended(queue, guest_send) == ("failed", "access_changed")
    assert transport.requests == []


def test_a_send_to_a_paused_app_ends_unsent_and_the_next_one_leaves(
    root: Path, queue: Connection, transport: Receiver
) -> None:
    waiting = enqueue(queue, root)
    queue.execute("insert into paused(name,paused_by) values ('purchasing','operator')")
    try:
        assert not deliver_pending(queue, root, waiting, {KEY: SECRET})
        assert transport.requests == []
        assert queue.execute(
            "select s.status,s.reason,g.consumed_at from action_send s "
            "join action_send_grant g on g.send_id=s.id where s.id=%s",
            (waiting,),
        ).fetchone() == ("failed", "paused", None)
        queue.execute("delete from paused")
        following = enqueue(queue, root)
        assert deliver_pending(queue, root, following, {KEY: SECRET})
        assert len(transport.requests) == 1
    finally:
        queue.execute("delete from paused")


@pytest.mark.parametrize(
    "change",
    [
        "roles='{viewer}'",
        """attributes='{"markets":["DK"],"region":["north"],"seniority":3}'""",
        """attributes='{"markets":["DK","SE"],"region":["north"],"seniority":2}'""",
    ],
)
def test_a_role_or_a_value_taken_away_after_the_click_sends_nothing(
    root: Path, queue: Connection, transport: Receiver, change: str
) -> None:
    send_id = enqueue(queue, root)
    queue.execute(
        f"update access_assignment set {change},revision=revision+1 "
        "where accepted_user_id=%s",
        (PERSON,),
    )
    assert not deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert ended(queue, send_id) == ("failed", "access_changed")
    assert transport.requests == []


@pytest.mark.parametrize(
    "change",
    [
        {"origin": "https://other.example.com"},
        {"attributes": ["markets"]},
        {
            "operations": {
                "approve_order": {
                    **APP["operations"]["approve_order"],
                    "permission": "close_books",
                }
            }
        },
        {
            "operations": {
                "approve_order": {
                    **APP["operations"]["approve_order"],
                    "path": "/elsewhere",
                }
            }
        },
        {"operations": {}},
    ],
)
def test_another_declaration_after_the_click_sends_nothing(
    root: Path, queue: Connection, transport: Receiver, change: dict[str, Any]
) -> None:
    send_id = enqueue(queue, root)
    write(root, "apps/purchasing.yml", {**APP, **change})
    assert deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert ended(queue, send_id) == ("failed", "connection_changed")
    assert transport.requests == []


@pytest.mark.parametrize("asked", [{"kind": "service_account"}, {"key": None}])
def test_only_a_person_and_only_with_a_key(
    root: Path, queue: Connection, transport: Receiver, asked: dict[str, Any]
) -> None:
    # The api queues neither. The send process does not rest on that.
    send_id = enqueue(queue, root, **asked)
    assert deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert ended(queue, send_id) == ("failed", "request_refused")
    assert transport.requests == []


def test_the_whole_envelope_is_held_to_the_senders_size(
    root: Path, queue: Connection, transport: Receiver
) -> None:
    # The stored body fits, and what the envelope adds does not.
    fields = {name: "x" * 8130 for name in ("a", "b", "c", "d")}
    send_id = enqueue(queue, root, fields=fields)
    assert deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert ended(queue, send_id) == ("failed", "request_refused")
    assert transport.requests == []


def test_an_app_on_a_developers_machine_is_never_dialled(
    root: Path,
    queue: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PUBLIC_BASE_URL", "http://localhost:3000")
    monkeypatch.setenv("APP_ORIGINS", "purchasing=http://purchasing.localhost:4000")
    send_id = enqueue(queue, root)
    assert deliver_pending(queue, root, send_id, {KEY: SECRET})
    assert ended(queue, send_id) == ("failed", "request_refused")
    assert transport.requests == []


@pytest.mark.parametrize("key", ["", "not_a_signing_key"])
def test_without_a_key_that_signs_nothing_leaves(
    root: Path, queue: Connection, transport: Receiver, key: str
) -> None:
    send_id = enqueue(queue, root)
    assert deliver_pending(queue, root, send_id, {KEY: key})
    status = ended(queue, send_id)
    assert status is not None and status[0] == "failed"
    assert transport.requests == []


def test_the_child_holds_its_own_signing_key_and_no_other(root: Path) -> None:
    payroll = {**APP, "label": "Payroll", "origin": "https://payroll.example.com"}
    write(root, "apps/payroll.yml", payroll)
    target = {"app": "payroll", "operation": "approve_order"}
    write(root, "actions/approve_pay.yml", {"label": "Approve", "target": target})
    other = "CONNECTION__PAYROLL__SIGNING_KEY"
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    write(root, "secrets.yml", [*entries, secret(other)])
    project = load_project(root)
    source = {
        KEY: SECRET,
        other: "synthetic_other",
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
        "DATABASE_URL": "synthetic_jobs",
        "PUBLIC_BASE_URL": STACK,
        "APP_ORIGINS": "purchasing=https://staging.example.com",
        "CONNECTION_ORIGINS": "crm=https://crm.staging.example.com",
    }
    child = action_environment(project, "purchasing", source)
    assert child == {KEY: SECRET, "SYNC_GRANT_DATABASE_URL": "synthetic_grant"}
    assert sync_credentials(child, action=True) == child
    worker = lane_environment("actions", project, source)
    assert worker.keys() == source.keys() - {"DATABASE_URL"} | {"MB_LANE"}
    for lane in ("build", "sync", "feeds", "observer", "scheduler"):
        assert not {KEY, other} & lane_environment(lane, project, source).keys()


@pytest.mark.parametrize("moved", ["", "crm=https://crm.staging.example.com"])
@pytest.mark.parametrize("name", ["purchasing", "crm"])
def test_only_a_send_to_an_app_is_told_where_this_stack_is(
    root: Path, monkeypatch: pytest.MonkeyPatch, name: str, moved: str
) -> None:
    told: list[dict[str, Any]] = []

    class Queue:
        def __enter__(self) -> "Queue":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def execute(self, *_: object) -> object:
            return SimpleNamespace(fetchone=lambda: ("approve_order",))

    class Child:
        returncode = 0

        def communicate(self, given: bytes, timeout: float) -> None:
            told.append(json.loads(given))

    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", "synthetic")
    monkeypatch.setenv("APP_ORIGINS", "purchasing=https://staging.example.com")
    monkeypatch.setenv("CONNECTION_ORIGINS", moved)
    monkeypatch.setattr(psycopg, "connect", lambda *_, **__: Queue())
    monkeypatch.setattr(action_lane, "next_pending", lambda _: ("send-1", name))
    monkeypatch.setattr(context, "action_environment", lambda *_: {})
    monkeypatch.setattr(identity, "start_sync", lambda **_: Child())
    monkeypatch.setattr(
        descendants,
        "stop_other_processes",
        lambda **_: SimpleNamespace(quiescent=True),
    )
    assert sync_worker.run_action(SimpleNamespace(root=root))
    deployment = {
        "PUBLIC_BASE_URL": f"{STACK}/",
        "APP_ORIGINS": "purchasing=https://staging.example.com",
        "CONNECTION_ORIGINS": moved,
    }
    connections = {"deployment": {"CONNECTION_ORIGINS": moved}} if moved else {}
    [request] = told
    assert request == {
        "root": str(root),
        "send_id": "send-1",
        **({"deployment": deployment} if name == "purchasing" else connections),
    }


@pytest.mark.parametrize(
    "deployment", [{"DATABASE_URL": "x"}, {"APP_ORIGINS": 1}, ["APP_ORIGINS"]]
)
def test_the_send_process_takes_no_other_name(
    monkeypatch: pytest.MonkeyPatch, deployment: object
) -> None:
    opened: list[object] = []
    given = {"root": "/", "send_id": "s", "deployment": deployment}
    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", "synthetic")
    monkeypatch.setattr(psycopg, "connect", lambda *each, **_: opened.append(each))
    monkeypatch.setattr(
        action_lane.sys,
        "stdin",
        SimpleNamespace(buffer=io.BytesIO(json.dumps(given).encode())),
    )
    with pytest.raises(SystemExit):
        action_lane.main()
    assert opened == []
