"""Declared operations retain the sender's real TLS and one-use grant controls."""

import asyncio
import base64
import hashlib
import hmac
import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote
from uuid import UUID, uuid4

import psycopg
import pytest
import yaml
from runner_support import write_project
from sync_sender_security_test import (
    TOKEN,
    Handler,
    Receiver,
    dial,
    https,
    transport,
)

from metrics_book.project import load_project
from metrics_book.project.connection_operations import load_connection_operation
from metrics_book.project.notification_operations import NOTIFICATION_OPERATIONS
from metrics_book_runner import action_lane, sync_sender
from metrics_book_runner.action_lane import deliver_pending, next_pending
from metrics_book_runner.context import action_environment, notification_environment
from metrics_book_runner.identity import sync_credentials
from metrics_book_runner.lane_environment import lane_environment
from metrics_book_runner.records import Connection

__all__ = ["dial", "https", "transport"]


def declare_action(root: Path, **changes: object) -> None:
    """The action every send here is queued for, as the lane reads it."""
    action = {
        "label": "Create task",
        "entity": "fixture.entity",
        "fields": [{"name": "note", "type": "text", "max": 100}],
        "target": {"connection": "crm", "operation": "create_task"},
        "roles": ["admin"],
        **changes,
    }
    (root / "actions").mkdir(exist_ok=True)
    (root / "actions/create_task.yml").write_text(
        yaml.safe_dump({k: v for k, v in action.items() if v is not None})
    )


def operation_project(root: Path, method: str = "POST") -> Path:
    root = write_project(root)
    (root / "connections").mkdir(exist_ok=True)
    (root / "connections/crm.yml").write_text(
        yaml.safe_dump(
            {
                "kind": "http",
                "origin": "https://public.test",
                "secret_names": ["CONNECTION__CRM__TOKEN"],
                "allow": [
                    {
                        "operation": "create_task",
                        "method": method,
                        "path": "/tasks/{note}",
                    }
                ],
            }
        )
    )
    declare_action(root)
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.append(
        {
            "name": "CONNECTION__CRM__TOKEN",
            "used_by": ["jobs"],
            "description": "Synthetic action fixture",
            "required": True,
            "rotate_days": 90,
        }
    )
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    return root


def sender(root: Path) -> sync_sender.SyncSender:
    operation = load_connection_operation(root, "crm", "create_task")
    return sync_sender.SyncSender(operation, operation.origin)


def send(root: Path, body: bytes = b"{}") -> sync_sender.SendResult:
    return asyncio.run(
        sender(root).send("entity", body, TOKEN, fields={"note": "a/b?é"})
    )


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH"])
def test_allowed_operation_uses_exact_method_and_encoded_path(
    tmp_path: Path, transport: Receiver, monkeypatch: pytest.MonkeyPatch, method: str
) -> None:
    monkeypatch.setattr(Handler, "do_POST", Handler.do_PUT, raising=False)
    root = operation_project(tmp_path / "project", method)
    assert send(root).reason == "ok"
    assert transport.requests[0][:2] == (method, "/tasks/a%2Fb%3F%C3%A9")


@pytest.mark.parametrize("address", ["127.0.0.1", "10.0.0.1", "64:ff9b::a00:1"])
def test_connection_refuses_private_dns(
    tmp_path: Path, transport: Receiver, monkeypatch: pytest.MonkeyPatch, address: str
) -> None:
    root = operation_project(tmp_path / "project", "PUT")

    async def resolve(host: str) -> list[str]:
        return [address]

    monkeypatch.setattr(sync_sender, "_resolve", resolve)
    assert send(root).reason == "address"
    assert transport.requests == []


@pytest.mark.parametrize("mode,expected", [("redirect", "redirect"), ("echo", "ok")])
def test_connection_never_exposes_peer_text(
    tmp_path: Path, transport: Receiver, mode: str, expected: str
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    transport.mode = mode
    result = send(root)
    assert result.reason == expected
    assert TOKEN not in repr(result)
    assert len(transport.requests) == 1


def test_connection_body_cap_precedes_dial(tmp_path: Path, transport: Receiver) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    assert send(root, b"x" * 32769).reason == "too_large"
    assert transport.requests == []


@pytest.mark.parametrize(
    "field,value",
    [("method", "DELETE"), ("path", "/other"), ("origin", "https://other.test")],
)
def test_descriptor_cannot_override_deployed_operation(
    tmp_path: Path, field: str, value: str
) -> None:
    root = operation_project(tmp_path / "project")
    descriptor = load_connection_operation(root, "crm", "create_task")
    forged = replace(descriptor, **{field: value})
    with pytest.raises(ValueError, match="configuration refused"):
        sync_sender.SyncSender(forged, forged.origin)


@pytest.mark.parametrize("value", ["", ".", "..", None, ["other"], {"bad": "value"}])
def test_placeholder_cannot_be_missing_or_a_dot_segment(
    tmp_path: Path, value: object
) -> None:
    root = operation_project(tmp_path / "project")
    descriptor = load_connection_operation(root, "crm", "create_task")
    with pytest.raises(ValueError, match="connection_path_field"):
        descriptor.target({"note": value})


@pytest.mark.parametrize(
    "path,value",
    [
        ("/tasks/{note}", "x/../../oauth/token"),
        ("/tasks/{note}", "../oauth/token"),
        ("/tasks/{note}", "x/.."),
        ("/tasks/{note}", "x/./y"),
        ("/tasks/{note}", "x\\..\\y"),
        ("/tasks/{note}", "x/..\\y"),
        # The declared dot stands alone once the field starts with a slash.
        ("/oauth/.{note}", "/token"),
        ("/oauth/{note}./token", "x/"),
    ],
)
def test_a_field_cannot_walk_to_another_path(
    tmp_path: Path, transport: Receiver, path: str, value: str
) -> None:
    root = operation_project(tmp_path / "project")
    redeclare(
        root, allow=[{"operation": "create_task", "method": "POST", "path": path}]
    )
    descriptor = load_connection_operation(root, "crm", "create_task")
    with pytest.raises(ValueError, match="connection_path_field"):
        descriptor.target({"note": value})
    result = asyncio.run(
        sync_sender.SyncSender(descriptor, descriptor.origin).send(
            "k", b"{}", TOKEN, fields={"note": value}
        )
    )
    assert (result.reason, transport.requests) == ("invalid", [])


def test_a_field_with_a_slash_or_dots_in_a_name_still_sends(tmp_path: Path) -> None:
    root = operation_project(tmp_path / "project")
    descriptor = load_connection_operation(root, "crm", "create_task")
    for value in ("a/b", "report.v1..2", ".hidden", "a\\b"):
        assert descriptor.target({"note": value}).endswith(quote(value, safe=""))


def test_connection_credential_only_reaches_its_action(tmp_path: Path) -> None:
    root = operation_project(tmp_path / "project")
    project = load_project(root)
    source = {
        "CONNECTION__CRM__TOKEN": TOKEN,
        "CONNECTION__OTHER__TOKEN": "synthetic_other",
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
        "SYNC_RESULT_WRITER_DATABASE_URL": "synthetic_results",
        "DATABASE_URL": "synthetic_jobs",
        "REPORT_PREVIEW_PRIVATE_JWK": "synthetic_preview",
        "DESTINATION__OTHER__TOKEN": "synthetic_destination",
    }
    action = action_environment(project, "crm", source)
    assert action == {
        "CONNECTION__CRM__TOKEN": TOKEN,
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
    }
    assert sync_credentials(action, action=True) == action
    with pytest.raises(ValueError, match="sync_credential_names"):
        sync_credentials(action)
    # The sync lane's worker may not be handed one either.
    with pytest.raises(ValueError, match="sync_credential_names"):
        sync_credentials(action, worker=True)
    for lane in ("build", "sync", "feeds", "observer", "scheduler"):
        assert not any(
            name.startswith("CONNECTION__")
            for name in lane_environment(lane, project, source)
        )
    # All of what the lane's worker holds: no other login, and no sync's secret.
    worker = lane_environment("actions", project, source)
    assert worker == {**action, "MB_LANE": "actions"}
    assert sync_credentials(worker, worker=True, action=True) == action
    for name in source.keys() - action.keys() - {"CONNECTION__OTHER__TOKEN"}:
        with pytest.raises(ValueError, match="action_credential_names"):
            sync_credentials({**worker, name: "synthetic"}, worker=True, action=True)
    with pytest.raises(ValueError, match="action_credential_names"):
        sync_credentials({**action, "DATABASE_URL": "synthetic_jobs"}, action=True)


def enqueue(
    connection: Connection,
    digest: str,
    fields: dict[str, str] | None = None,
    entity_key: str | None = "entity",
) -> str:
    fields = fields or {"note": "hello"}
    # A send leaves only for a person who still holds the roles it was queued with.
    connection.execute(
        'insert into "user"(id,name,email,provider,email_verified_at_sign_in) '
        "values ('action_fixture','Fixture','action_fixture@example.com','oidc',true) "
        "on conflict (id) do nothing"
    )
    connection.execute(
        "insert into access_assignment"
        "(email,provider,roles,created_by,accepted_user_id,accepted_at) "
        "select u.email,u.provider,'{admin}','fixture',u.id,now() from \"user\" u "
        "where u.id='action_fixture' and not exists("
        "select from access_assignment a where a.accepted_user_id=u.id)"
    )
    row = connection.execute(
        "select public.action_send_enqueue("
        "%s,%s,%s,%s,%s::jsonb,%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s,%s,%s,%s,now(),"
        "'{}'::jsonb,null)",
        (
            "create_task",
            "crm",
            "create_task",
            entity_key,
            json.dumps(fields),
            "person",
            "action_fixture",
            ["admin"],
            "api",
            None,
            None,
            uuid4(),
            "fixture",
            json.dumps([{"name": n, "type": "text", "max": 100} for n in fields]),
            digest,
            "fixture.entity",
            "fixture.entity_id",
            ["fixture"],
        ),
    ).fetchone()
    assert row is not None
    return str(row[0])


def test_consumed_grant_cannot_send_again(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest)
        credentials = {descriptor.secret_name: TOKEN}
        assert deliver_pending(connection, root, send_id, credentials)
        assert not deliver_pending(connection, root, send_id, credentials)
        assert len(transport.requests) == 1
        assert json.loads(transport.requests[0][3]) == {
            "action": "create_task",
            "entity_key": "entity",
            "fields": {"note": "hello"},
        }
        assert connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone() == ("done", None)


def test_a_send_that_was_not_released_never_leaves_and_holds_up_no_other(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    credentials = {descriptor.secret_name: TOKEN}
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        held = enqueue(connection, descriptor.digest)
        connection.execute(
            "update action_send set needs_release=true where id=%s", (held,)
        )
        asked: list[str] = []
        connection.add_notify_handler(lambda heard: asked.append(heard.payload))
        connection.execute("listen action_release")
        assert next_pending(connection) is None
        # The sender told the api which send it waits for.
        connection.execute("select 1")
        assert asked == [held]
        # Handed the send all the same, it takes and sends nothing.
        assert not deliver_pending(connection, root, held, credentials)
        assert transport.requests == []
        free = enqueue(connection, descriptor.digest)
        assert next_pending(connection) == (free, "crm")
        assert deliver_pending(connection, root, free, credentials)
        assert connection.execute(
            "select status,reason from action_send where id=%s", (held,)
        ).fetchone() == ("pending", None)
        connection.execute(
            "select public.action_send_release(id,release_wanted_at) "
            "from action_send where id=%s",
            (held,),
        )
        assert next_pending(connection) == (held, "crm")
        assert deliver_pending(connection, root, held, credentials)
        assert len(transport.requests) == 2
        # An api that never answers does not keep one waiting for good.
        late = enqueue(connection, descriptor.digest)
        connection.execute(
            "update action_send set needs_release=true where id=%s", (late,)
        )
        connection.execute(
            "update action_send_grant set issued_at=now()-interval '11 minutes',"
            "expires_at=now()-interval '1 minute' where send_id=%s",
            (late,),
        )
        assert next_pending(connection) is None
        assert connection.execute(
            "select status,reason from action_send where id=%s", (late,)
        ).fetchone() == ("failed", "grant_expired")
        assert len(transport.requests) == 2


def test_a_younger_send_waits_a_moment_for_an_older_ones_release(
    tmp_path: Path, database, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    with (
        psycopg.connect(database.url("migrator"), autocommit=True) as connection,
        psycopg.connect(database.url("migrator"), autocommit=True) as api,
    ):
        held = enqueue(connection, descriptor.digest)
        connection.execute(
            "update action_send set needs_release=true where id=%s", (held,)
        )
        free = enqueue(connection, descriptor.digest)
        clock = SimpleNamespace(now=0.0, slept=0)

        def sleep(seconds: float) -> None:
            clock.now += seconds
            clock.slept += 1

        def answering(seconds: float) -> None:
            sleep(seconds)
            api.execute(
                "select public.action_send_release(id,release_wanted_at) "
                "from action_send where id=%s",
                (held,),
            )

        # The module's own clock, so psycopg keeps the real one.
        timer = SimpleNamespace(monotonic=lambda: clock.now, sleep=answering)
        monkeypatch.setattr(action_lane, "time", timer)
        # The api answers within the turn, so the older one keeps its place.
        assert next_pending(connection) == (held, "crm")
        assert clock.slept == 1
        # It answers nothing: the younger one leaves after a few seconds at most.
        connection.execute(
            "update action_send set released_until=null where id=%s", (held,)
        )
        timer.sleep = sleep
        clock.now, clock.slept = 0.0, 0
        assert next_pending(connection) == (free, "crm")
        assert 0 < clock.now <= 3.2
        # And a turn that finds the same question unanswered waits for it no more.
        connection.execute(
            "update action_send set release_wanted_at=now()-interval '4 seconds' "
            "where id=%s",
            (held,),
        )
        clock.now, clock.slept = 0.0, 0
        assert next_pending(connection) == (free, "crm")
        assert clock.slept == 0


def test_a_send_of_a_suspended_person_ends_and_the_next_one_leaves(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    credentials = {descriptor.secret_name: TOKEN}
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        stand_by(connection)
        waiting = enqueue(connection, descriptor.digest)
        connection.execute(
            "update \"user\" set banned=true,ban_reason='Test suspension' "
            "where id='action_fixture'"
        )
        deliver_pending(connection, root, waiting, credentials)
        assert transport.requests == []
        assert connection.execute(
            "select status,reason from action_send where id=%s", (waiting,)
        ).fetchone() == ("failed", "access_changed")
        assert next_pending(connection) is None
        connection.execute(
            "update \"user\" set banned=false,ban_reason=null where id='action_fixture'"
        )
        following = enqueue(connection, descriptor.digest)
        assert deliver_pending(connection, root, following, credentials)
        assert len(transport.requests) == 1


def stand_by(connection: Connection) -> None:
    """Another admin, since the database always keeps one who can sign in."""
    connection.execute(
        'insert into "user"(id,name,email,provider,email_verified_at_sign_in) '
        "values ('stands_by','By','stands_by@example.com','oidc',true) "
        "on conflict (id) do nothing"
    )
    connection.execute(
        "insert into access_assignment"
        "(email,provider,roles,created_by,accepted_user_id,accepted_at) "
        "select 'stands_by@example.com','oidc','{admin}','fixture','stands_by',now() "
        "where not exists("
        "select from access_assignment where accepted_user_id='stands_by')"
    )


def pause(connection: Connection, name: str) -> None:
    connection.execute(
        "insert into paused(name,paused_by) values (%s,'operator')", (name,)
    )


def test_a_send_to_a_paused_connection_ends_unsent_and_the_next_one_leaves(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    credentials = {descriptor.secret_name: TOKEN}
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        waiting = enqueue(connection, descriptor.digest)
        # Another name holds nothing back.
        pause(connection, "other")
        pause(connection, "crm")
        try:
            assert not deliver_pending(connection, root, waiting, credentials)
            assert transport.requests == []
            assert connection.execute(
                "select s.status,s.reason,g.consumed_at from action_send s "
                "join action_send_grant g on g.send_id=s.id where s.id=%s",
                (waiting,),
            ).fetchone() == ("failed", "paused", None)
            assert next_pending(connection) is None
            connection.execute("delete from paused where name='crm'")
            following = enqueue(connection, descriptor.digest)
            assert deliver_pending(connection, root, following, credentials)
            assert len(transport.requests) == 1
        finally:
            connection.execute("delete from paused")


@pytest.mark.parametrize("change", ["origin", "removed"])
def test_changed_connection_fails_closed_without_starving_queue(
    tmp_path: Path, database, transport: Receiver, change: str
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        changed_id = enqueue(connection, descriptor.digest)
        following_id = enqueue(connection, descriptor.digest)
        path = root / "connections/crm.yml"
        original = path.read_text()
        if change == "removed":
            path.unlink()
        else:
            document = yaml.safe_load(original)
            document["origin"] = "https://other.test"
            path.write_text(yaml.safe_dump(document))
        assert deliver_pending(
            connection, root, changed_id, {descriptor.secret_name: TOKEN}
        )
        assert transport.requests == []
        assert connection.execute(
            "select status,reason from action_send where id=%s", (changed_id,)
        ).fetchone() == ("failed", "connection_changed")
        assert next_pending(connection) == (following_id, "crm")
        path.write_text(original)
        assert deliver_pending(
            connection, root, following_id, {descriptor.secret_name: TOKEN}
        )
        assert len(transport.requests) == 1


def test_action_requires_commit_before_send(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    with (
        psycopg.connect(database.url("migrator")) as connection,
        pytest.raises(ValueError, match="action_requires_autocommit"),
    ):
        deliver_pending(connection, root, str(uuid4()), {})
    assert transport.requests == []


def test_scan_fails_abandoned_sends_without_reissuing_consumed_grants(
    tmp_path: Path, database
) -> None:
    root = operation_project(tmp_path / "project", "PUT")
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        abandoned = enqueue(connection, descriptor.digest)
        active = enqueue(connection, descriptor.digest)
        pending = enqueue(connection, descriptor.digest)
        for send_id in (abandoned, active):
            assert connection.execute(
                "select (public.action_send_take(%s,'crm','create_task',"
                "(select body_digest from action_send_pending where id=%s),%s)).id",
                (send_id, send_id, descriptor.digest),
            ).fetchone() == (UUID(send_id),)
        connection.execute(
            "update action_send set "
            "requested_at=clock_timestamp()-interval '2 minutes',"
            "started_at=clock_timestamp()-interval '90 seconds' where id=%s",
            (abandoned,),
        )
        assert next_pending(connection) == (pending, "crm")
        assert connection.execute(
            "select status,reason from action_send where id=%s", (abandoned,)
        ).fetchone() == ("failed", "sender_failed")
        assert connection.execute(
            "select status,reason from action_send where id=%s", (active,)
        ).fetchone() == ("sending", None)
        assert connection.execute(
            "select consumed_at is not null from action_send_grant where send_id=%s",
            (abandoned,),
        ).fetchone() == (True,)
        assert not deliver_pending(connection, root, abandoned, {})
        assert next_pending(connection) == (pending, "crm")


@pytest.mark.parametrize(
    "field,value",
    [
        ("origin", "https://other.test"),
        ("method", "DELETE"),
        ("path", "/other"),
        ("auth_header", "X-Other"),
        ("content_type", "text/plain"),
    ],
)
def test_fixed_notification_operation_cannot_be_overridden(
    field: str, value: str
) -> None:
    descriptor = replace(NOTIFICATION_OPERATIONS[0], **{field: value})
    with pytest.raises(ValueError, match="configuration refused"):
        sync_sender.SyncSender(descriptor, descriptor.origin)


def test_notification_sender_requires_delivery_key_before_network() -> None:
    descriptor = NOTIFICATION_OPERATIONS[0]
    result = asyncio.run(
        sync_sender.SyncSender(descriptor, descriptor.origin).send("", b"{}", TOKEN)
    )
    assert result.reason == "invalid"


def test_notification_credentials_are_exclusive_to_notification_child(
    tmp_path: Path,
) -> None:
    root = operation_project(tmp_path / "project")
    stack = yaml.safe_load((root / "stack.yml").read_text())
    stack["notifications"] = {"email": True, "email_from": "notify@example.com"}
    (root / "stack.yml").write_text(yaml.safe_dump(stack))
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.append(
        {
            "name": "NOTIFY__EMAIL__API_KEY",
            "used_by": ["jobs"],
            "description": "Synthetic notify fixture",
            "required": True,
            "rotate_days": 90,
        }
    )
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    project = load_project(root)
    source = {
        "NOTIFY__EMAIL__API_KEY": "synthetic_email",
        "NOTIFY__SLACK__TOKEN": "synthetic_slack",
        "CONNECTION__CRM__TOKEN": TOKEN,
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
        "DATABASE_URL": "synthetic_jobs",
        "REPORT_PREVIEW_PRIVATE_JWK": "synthetic_preview",
    }
    child = notification_environment(project, source)
    assert child == {
        "NOTIFY__EMAIL__API_KEY": "synthetic_email",
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
    }
    assert sync_credentials(child, notification=True) == child
    for options in ({}, {"action": True}):
        with pytest.raises(ValueError):
            sync_credentials(child, **options)
    with pytest.raises(ValueError, match="notification_credential_names"):
        sync_credentials({**child, "CONNECTION__CRM__TOKEN": TOKEN}, notification=True)
    assert "NOTIFY__EMAIL__API_KEY" not in action_environment(project, "crm", source)
    for lane in ("build", "actions", "feeds", "observer", "scheduler"):
        assert not any(
            name.startswith("NOTIFY__")
            for name in lane_environment(lane, project, source)
        )
    supervisor = lane_environment("sync", project, source)
    assert supervisor["NOTIFY__EMAIL__API_KEY"] == "synthetic_email"
    assert "NOTIFY__SLACK__TOKEN" not in supervisor


def redeclare(root: Path, **changes: object) -> None:
    path = root / "connections/crm.yml"
    document = yaml.safe_load(path.read_text())
    document.update(changes)
    path.write_text(yaml.safe_dump(document))
    declared = yaml.safe_load((root / "secrets.yml").read_text())
    known = {entry["name"] for entry in declared}
    for name in document["secret_names"]:
        if name not in known:
            declared.append({**declared[-1], "name": name})
    (root / "secrets.yml").write_text(yaml.safe_dump(declared))


def delivered(database, root: Path, credentials: dict[str, str]) -> tuple[str, str]:
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, descriptor.digest)
        assert deliver_pending(connection, root, send_id, credentials)
        row = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
    assert row is not None
    return row


def test_secret_url_sends_to_its_path_on_the_declared_origin(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Handler, "do_POST", Handler.do_PUT, raising=False)
    root = operation_project(tmp_path / "project")
    name = "CONNECTION__CRM__URL"
    redeclare(
        root,
        secret_names=[name],
        auth={"url": name},
        allow=[{"operation": "create_task", "method": "POST"}],
    )
    assert delivered(
        database, root, {name: "https://public.test/hooks/T0/abc?sig=x%2Fy"}
    ) == ("done", None)
    method, target, headers, _ = transport.requests[0]
    assert (method, target) == ("POST", "/hooks/T0/abc?sig=x%2Fy")
    assert headers["Host"] == "public.test"
    assert "Authorization" not in headers


def test_secret_url_for_another_host_sends_nothing(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = operation_project(tmp_path / "project")
    name = "CONNECTION__CRM__URL"
    redeclare(
        root,
        secret_names=[name],
        auth={"url": name},
        allow=[{"operation": "create_task", "method": "POST"}],
    )
    assert delivered(database, root, {name: "https://other.test/hooks/abc"}) == (
        "failed",
        "request_refused",
    )
    assert transport.requests == []


def test_delete_sends_the_key_in_the_path_and_no_body(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    def do_delete(handler: Handler) -> None:
        handler.server.requests.append(
            (handler.command, handler.path, dict(handler.headers), b"")
        )
        handler.send_response(204)
        handler.end_headers()

    monkeypatch.setattr(Handler, "do_DELETE", do_delete, raising=False)
    root = operation_project(tmp_path / "project")
    redeclare(
        root,
        allow=[
            {
                "operation": "create_task",
                "method": "DELETE",
                "path": "/tasks/{entity_key}",
            }
        ],
    )
    assert delivered(database, root, {"CONNECTION__CRM__TOKEN": TOKEN}) == (
        "done",
        None,
    )
    method, target, headers, _ = transport.requests[0]
    assert (method, target) == ("DELETE", "/tasks/entity")
    assert headers["Authorization"] == "Bearer " + TOKEN
    assert "Content-Length" not in headers and "Content-Type" not in headers


def test_named_secrets_reach_their_headers_and_only_their_child(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Handler, "do_POST", Handler.do_PUT, raising=False)
    root = operation_project(tmp_path / "project")
    redeclare(
        root,
        secret_names=["CONNECTION__CRM__TOKEN", "CONNECTION__CRM__APP_KEY"],
        auth={
            "headers": [
                {"name": "X-Token", "secret": "CONNECTION__CRM__TOKEN"},
                {"name": "X-App-Key", "secret": "CONNECTION__CRM__APP_KEY"},
            ]
        },
    )
    source = {
        "CONNECTION__CRM__TOKEN": TOKEN,
        "CONNECTION__CRM__APP_KEY": "synthetic_app",
        "CONNECTION__OTHER__TOKEN": "synthetic_other",
        "SYNC_GRANT_DATABASE_URL": "synthetic_grant",
    }
    child = action_environment(load_project(root), "crm", source)
    assert set(child) == set(source) - {"CONNECTION__OTHER__TOKEN"}
    assert sync_credentials(child, action=True) == child
    assert delivered(database, root, child) == ("done", None)
    headers = transport.requests[0][2]
    assert (headers["X-Token"], headers["X-App-Key"]) == (TOKEN, "synthetic_app")


def test_a_typed_field_never_replaces_the_authorised_row_key(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Handler, "do_POST", Handler.do_PUT, raising=False)
    root = operation_project(tmp_path / "project")
    redeclare(
        root,
        allow=[
            {
                "operation": "create_task",
                "method": "POST",
                "path": "/tasks/{entity_key}",
            }
        ],
    )
    descriptor = load_connection_operation(root, "crm", "create_task")
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        # enqueue authorises "entity"; a field of the same name must not win.
        send_id = enqueue(
            connection,
            descriptor.digest,
            fields={"entity_key": "another-row"},
        )
        assert deliver_pending(
            connection, root, send_id, {"CONNECTION__CRM__TOKEN": TOKEN}
        )
    assert transport.requests[0][1] == "/tasks/entity"


def test_the_signature_covers_the_bytes_the_destination_receives(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Handler, "do_POST", Handler.do_PUT, raising=False)
    root = operation_project(tmp_path / "project")
    name = "CONNECTION__CRM__SIGNING_KEY"
    redeclare(
        root,
        secret_names=[name],
        auth={"sign": {"scheme": "standard_webhooks", "secret": name}},
    )
    key = b"k" * 32
    assert delivered(
        database, root, {name: "whsec_" + base64.b64encode(key).decode()}
    ) == ("done", None)
    _, _, headers, body = transport.requests[0]
    signed = f"{headers['webhook-id']}.{headers['webhook-timestamp']}.".encode()
    expected = hmac.new(key, signed + body, hashlib.sha256).digest()
    assert headers["webhook-signature"] == "v1," + base64.b64encode(expected).decode()
