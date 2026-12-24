"""A person continues a send that stopped: its handler goes on with what it kept, once.

As in handler_waits_security_test.py the handler runs in its real process and the send
is a real row. Who may continue, and when: action-continue_security_test.ts of the api.
"""

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from handler_lane_security_test import CREDENTIALS, answers, crm
from handler_waits_security_test import later as passed
from handler_waits_security_test import (
    left_behind,
    one,
    queued,
    release,
    run,
    stands,
)
from sync_sender_security_test import Receiver, dial, https, transport

from metrics_book_runner.action_lane import deliver_pending, next_pending
from metrics_book_runner.records import Connection

__all__ = ["dial", "https", "transport"]

STEPS = ["Create the product", "Add the pictures", "Publish"]
# Creates once, and may stop at the pictures.
LAUNCH = """
product = action.state.get("product")
if product is None:
    action.step("Create the product")
    product = call("create", path={"list": 1}, json={"for": action.chain_id}).json["id"]
action.step("Add the pictures")
added = call("create", path={"list": 2}, json={"product": product, "send": action.id})
if not added.ok:
    return action.fail(
        "The pictures were refused", resume=True, state={"product": product}
    )
action.step("Publish")
call("create", path={"list": 3}, json={"product": product})
return action.done()
"""
MADE = (201, b'{"id":"p1"}')
REFUSED = (422, b"{}")
OK = (200, b"{}")


@pytest.fixture
def connection(database) -> Iterator[Connection]:
    with psycopg.connect(database.url("migrator"), autocommit=True) as opened:
        yield opened


def continued(connection: Connection, root: Path, first: str) -> str:
    """As the api queues it: a send of its own, that goes on from the first."""
    with connection.transaction():
        send_id = queued(connection, root)
        connection.execute(
            "select public.action_send_continue(%s,%s)", (send_id, first)
        )
    return send_id


def may_continue(connection: Connection, send_id: str) -> bool:
    query = "select continue_until is not null from action_send where id=%s"
    return one(connection, query, send_id)[0] is True


def test_the_next_run_goes_on_from_where_the_first_stopped(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LAUNCH, steps=STEPS, limits={"calls": 2})
    answers(monkeypatch, MADE, REFUSED, REFUSED, OK, OK)
    first = queued(connection, root)
    assert run(connection, root, first)
    assert stands(connection, first) == ("failed", "destination_refused", 0)
    assert may_continue(connection, first)
    second = continued(connection, root, first)
    assert next_pending(connection) == (second, "crm")
    # Two calls at most for each run: a run that was allowed anew counts from zero.
    assert run(connection, root, second)
    assert may_continue(connection, second)
    third = continued(connection, root, second)
    assert run(connection, root, third)
    assert stands(connection, third) == ("done", None, 0)
    assert left_behind(connection) == []
    sent = [(path, json.loads(body)) for _, path, _, body in transport.requests]
    # The product is created once, under the id every run of the chain is told.
    assert sent == [
        ("/tasks/1", {"for": first}),
        ("/tasks/2", {"product": "p1", "send": first}),
        ("/tasks/2", {"product": "p1", "send": second}),
        ("/tasks/2", {"product": "p1", "send": third}),
        ("/tasks/3", {"product": "p1"}),
    ]
    query = "select step_counts from action_send where id=%s"
    assert one(connection, query, third) == ([1, 1, 1],)
    query = "select run from action_send_result where send_id=%s"
    record = one(connection, query, third)[0]
    # The calls of every run, so that what was done is said of the whole job.
    assert [each["status"] for each in record["calls"]] == [201, 422, 422, 200, 200]
    assert [each.get("expected") for each in record["calls"]][1:3] == [True, True]


@pytest.mark.parametrize("answer", [(500, b"{}"), (408, b"{}"), None])
def test_after_a_call_nobody_can_tell_of_nothing_is_kept(
    answer: tuple[int, bytes] | None,
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LAUNCH, steps=STEPS)
    answers(monkeypatch, MADE, answer)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "sender_failed", 0)
    assert not may_continue(connection, send_id)
    assert left_behind(connection) == []
    assert len(transport.requests) == 2


def test_each_run_of_a_chain_may_name_as_many_steps_as_the_first(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(
        tmp_path,
        """
        for _ in range(600):
            action.step("Create the product")
        call("create", path={"list": 1}, json={})
        if action.state:
            return action.done()
        return action.fail("Stopped", resume=True, state={"runs": 1})
        """,
        steps=STEPS,
    )
    answers(monkeypatch, MADE, OK)
    first = queued(connection, root)
    assert run(connection, root, first)
    second = continued(connection, root, first)
    assert run(connection, root, second)
    assert stands(connection, second) == ("done", None, 0)
    # The one it stopped in is finished once the next run names it again.
    query = "select step_counts from action_send where id=%s"
    assert one(connection, query, second) == ([1199, 0, 0],)


def test_where_nothing_was_done_nothing_is_kept(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(
        tmp_path,
        """
        if not call("create", path={"list": 1}, json={}).ok:
            return action.fail("Refused", resume=True, state={"tried": 1})
        return action.done(**action.state)
        """,
    )
    answers(monkeypatch, REFUSED)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "destination_refused", 0)
    assert not may_continue(connection, send_id)
    assert left_behind(connection) == []


def test_a_run_that_is_lost_spends_what_was_kept(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LAUNCH, steps=STEPS)
    answers(monkeypatch, MADE, REFUSED)
    first = queued(connection, root)
    assert run(connection, root, first)
    second = continued(connection, root, first)

    def killed(*_: Any, **__: Any) -> Any:
        raise SystemExit(9)

    monkeypatch.setattr("metrics_book_runner.action_lane.deliver_handler", killed)
    with pytest.raises(SystemExit):
        run(connection, root, second)
    passed(connection, second, 61)
    connection.execute("select public.action_send_recover()")
    assert stands(connection, second) == ("failed", "sender_failed", 0)
    assert left_behind(connection) == []
    assert not may_continue(connection, second)
    assert len(transport.requests) == 2


def test_a_continued_run_without_what_was_kept_does_not_begin(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LAUNCH, steps=STEPS)
    answers(monkeypatch, MADE, REFUSED)
    first = queued(connection, root)
    assert run(connection, root, first)
    second = continued(connection, root, first)
    connection.execute("delete from action_send_wait")
    assert not run(connection, root, second)
    assert stands(connection, second) == ("failed", "sender_failed", 0)
    assert len(transport.requests) == 2


def test_a_continued_run_may_wait_and_its_wake_goes_on(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(
        tmp_path,
        """
        if not action.state:
            call("create", path={"list": 1}, json={})
            return action.fail("Stopped", resume=True, state={"looks": 0})
        if action.state["looks"] == 0:
            return action.again(after=5, state={"looks": 1})
        call("create", path={"list": 2}, json={"for": action.chain_id})
        return action.done()
        """,
        waits={"pause_seconds": 5, "wakes": 3, "total_seconds": 600},
    )
    answers(monkeypatch, MADE, OK)
    first = queued(connection, root)
    assert run(connection, root, first)
    second = continued(connection, root, first)
    assert run(connection, root, second)
    assert stands(connection, second) == ("waiting", None, 1)
    passed(connection, second, 6)
    connection.execute("select public.action_send_next(true)")
    assert release(connection, second)
    assert run(connection, root, second)
    assert stands(connection, second) == ("done", None, 1)
    assert json.loads(transport.requests[-1][3]) == {"for": first}


def test_a_sender_from_before_never_starts_the_handler_over(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LAUNCH, steps=STEPS)
    answers(monkeypatch, MADE, REFUSED)
    first = queued(connection, root)
    assert run(connection, root, first)
    second = continued(connection, root, first)
    # The two calls it makes.
    old = "select id from public.action_send_next()"
    assert connection.execute(old).fetchone() == (None,)
    taken = connection.execute(
        "select (public.action_send_take(id,connection,operation,body_digest,"
        "operation_digest)).id from public.action_send_pending where id=%s",
        (second,),
    ).fetchone()
    assert taken == (None,)
    assert stands(connection, second) == ("pending", None, 0)


def test_this_sender_takes_nothing_from_a_database_from_before(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
) -> None:
    root = crm(tmp_path, LAUNCH, steps=STEPS)
    send_id = queued(connection, root)
    with connection.transaction(force_rollback=True):
        connection.execute("drop function public.action_send_next(boolean)")
        connection.execute(
            "drop function public.action_send_take(uuid,text,text,text,text,boolean)"
        )
        with pytest.raises(psycopg.errors.UndefinedFunction), connection.transaction():
            next_pending(connection)
        with pytest.raises(psycopg.errors.UndefinedFunction), connection.transaction():
            deliver_pending(connection, root, send_id, CREDENTIALS)
    assert stands(connection, send_id) == ("pending", None, 0)
    assert transport.requests == []
