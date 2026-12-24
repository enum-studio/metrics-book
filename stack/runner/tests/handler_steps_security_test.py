"""Which step a handler is on is written down before its next call, by its place alone.

As in handler_lane_security_test.py the handler runs in its real process and the send is
a real row. What a person is shown of it is the api's (action-sends_security_test.ts).
"""

from pathlib import Path
from typing import Any

import psycopg
import pytest
from action_lane_security_test import enqueue
from handler_lane_security_test import CREDENTIALS, HANDLER, answers, crm
from sync_sender_security_test import (
    Handler,
    Receiver,
    dial,
    https,
    transport,
)

from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_tests import handler_process
from metrics_book_runner import sync_sender
from metrics_book_runner.action_lane import deliver_pending
from metrics_book_runner.records import Connection

__all__ = ["dial", "https", "transport"]

STEPS = ["Create the product", "Add the pictures", "Publish"]
LOOP = """
action.step("Create the product")
call("create", path={"list": 1}, json={})
for number in range(3):
    action.step("Add the pictures")
    call("create", path={"list": 1}, json={"picture": number})
action.step("Publish")
return action.done()
"""
type Kept = tuple[list[str] | None, list[int] | None, int | None, int | None]


def steps_of(connection: Connection, send_id: str) -> Kept:
    row = connection.execute(
        "select step_names,step_counts,step_now,step_before from action_send "
        "where id=%s",
        (send_id,),
    ).fetchone()
    assert row is not None
    return row


def queued(connection: Connection, root: Path, words: list[str] | None = STEPS) -> str:
    """A send as the api queues it, with the words of the file it read."""
    send_id = enqueue(connection, load_declared_action(root, HANDLER).digest)
    if words is not None:
        connection.execute(
            "select public.action_send_steps_keep(%s,%s)", (send_id, words)
        )
    return send_id


def deliver(connection: Connection, root: Path, send_id: str) -> tuple[Any, ...]:
    with handler_process() as channel:
        assert deliver_pending(connection, root, send_id, CREDENTIALS, channel=channel)
    row = connection.execute(
        "select s.status,s.reason,r.run->>'cause' from action_send s "
        "left join action_send_result r on r.send_id=s.id where s.id=%s",
        (send_id,),
    ).fetchone()
    assert row is not None
    return row


def test_each_step_is_kept_before_the_next_call_leaves(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(tmp_path, LOOP, steps=STEPS)
    answers(monkeypatch, *[(201, b"{}")] * 4)
    with (
        psycopg.connect(database.url("migrator"), autocommit=True) as connection,
        psycopg.connect(database.url("migrator"), autocommit=True) as other,
    ):
        send_id = queued(connection, root)
        seen: list[Kept] = []
        respond = Handler.do_POST  # type: ignore[attr-defined]

        def look(self: Handler) -> None:
            # Another connection, so only what is committed is seen.
            seen.append(steps_of(other, send_id))
            respond(self)

        monkeypatch.setattr(Handler, "do_POST", look)
        assert deliver(connection, root, send_id) == ("done", None, None)
        assert seen == [
            (STEPS, [1, 0, 0], 1, None),
            (STEPS, [1, 1, 0], 2, 1),
            (STEPS, [1, 2, 0], 2, 2),
            (STEPS, [1, 3, 0], 2, 2),
        ]
        assert steps_of(connection, send_id) == (STEPS, [1, 3, 1], 3, 2)


def test_a_sender_that_dies_leaves_the_steps_as_they_were(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(tmp_path, LOOP, steps=STEPS)
    answers(monkeypatch, (201, b"{}"), (201, b"{}"))
    real = sync_sender.SyncSender.send

    async def killed(self: Any, *given: Any, **more: Any) -> Any:
        sent = await real(self, *given, **more)
        if len(transport.requests) == 2:
            raise SystemExit(9)
        return sent

    monkeypatch.setattr(sync_sender.SyncSender, "send", killed)
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = queued(connection, root)
        with handler_process() as channel, pytest.raises(SystemExit):
            deliver_pending(connection, root, send_id, CREDENTIALS, channel=channel)
        stood = (STEPS, [1, 1, 0], 2, 1)
        assert steps_of(connection, send_id) == stood
        # As the worker, or the recovery, ends the send of a child it lost.
        connection.execute(
            "select public.action_send_finish(%s,'failed','sender_failed')", (send_id,)
        )
        assert steps_of(connection, send_id) == stood


def test_a_step_that_cannot_be_kept_stops_the_run_before_its_next_call(
    tmp_path: Path, database, transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = crm(tmp_path, LOOP, steps=STEPS)
    answers(monkeypatch, (201, b"{}"), (201, b"{}"))
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = queued(connection, root)
        # Somebody else ended the send while its first call was out.
        respond = Handler.do_POST  # type: ignore[attr-defined]

        def end(self: Handler) -> None:
            with psycopg.connect(database.url("migrator"), autocommit=True) as other:
                other.execute(
                    "select public.action_send_finish(%s,'failed','sender_failed')",
                    (send_id,),
                )
            respond(self)

        monkeypatch.setattr(Handler, "do_POST", end)
        with handler_process() as channel, pytest.raises(psycopg.Error):
            deliver_pending(connection, root, send_id, CREDENTIALS, channel=channel)
        assert len(transport.requests) == 1
        assert steps_of(connection, send_id) == (STEPS, [1, 0, 0], 1, None)


@pytest.mark.parametrize(
    "said",
    [
        {"type": "step", "step": 0},
        {"type": "step", "step": 4},
        {"type": "step", "step": True},
        {"type": "step", "step": "Paid by the service"},
        {"type": "step", "step": 1, "name": "Paid by the service"},
        {"type": "step", "step": 1, "send_id": "another"},
    ],
)
def test_nothing_but_a_place_in_the_file_is_kept(
    said: dict[str, Any], tmp_path: Path, database, transport: Receiver
) -> None:
    # Past `action.step`, straight into the pipe.
    root = crm(
        tmp_path,
        f"""
        import json
        os = json.decoder.scanner.re.enum.sys.modules["os"]
        raw = json.dumps({said!r}).encode()
        os.write(1, len(raw).to_bytes(4, "big") + raw)
        call("create", path={{"list": 1}}, json={{}})
        return action.done()
        """,
        steps=STEPS,
    )
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = queued(connection, root)
        assert deliver(connection, root, send_id) == (
            "failed",
            "handler_failed",
            "handler_protocol",
        )
        assert steps_of(connection, send_id) == (STEPS, [0, 0, 0], None, None)
    assert transport.requests == []


def test_a_step_the_file_lacks_fails_the_run(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = crm(
        tmp_path,
        """
        action.step("Create the product")
        action.step("Sold by " + action.fields["note"])
        call("create", path={"list": 1}, json={})
        return action.done()
        """,
        steps=STEPS,
    )
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = queued(connection, root)
        assert deliver(connection, root, send_id) == (
            "failed",
            "handler_failed",
            "handler_error",
        )
        assert steps_of(connection, send_id) == (STEPS, [1, 0, 0], 1, None)
    assert transport.requests == []


@pytest.mark.parametrize("words", [None, STEPS[::-1], STEPS[:2]])
def test_a_send_queued_with_other_words_is_not_sent(
    words: list[str] | None, tmp_path: Path, database, transport: Receiver
) -> None:
    root = crm(tmp_path, LOOP, steps=STEPS)
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = queued(connection, root, words)
        assert deliver(connection, root, send_id)[:2] == (
            "failed",
            "connection_changed",
        )
        # Its own words stand, whatever the file says now.
        assert steps_of(connection, send_id)[0] == words
    assert transport.requests == []


def test_a_send_queued_with_words_the_file_has_dropped_is_not_sent(
    tmp_path: Path, database, transport: Receiver
) -> None:
    root = crm(
        tmp_path,
        """
        call("create", path={"list": 1}, json={})
        return action.done()
        """,
    )
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = queued(connection, root)
        assert deliver(connection, root, send_id)[:2] == (
            "failed",
            "connection_changed",
        )
        assert steps_of(connection, send_id)[0] == STEPS
    assert transport.requests == []


def test_only_the_sender_writes_a_step_and_only_of_a_send_it_holds(
    tmp_path: Path, database
) -> None:
    """Which roles may call each function is in grants_security_test.ts, as a whole."""
    root = crm(tmp_path, LOOP, steps=STEPS)
    step = "select public.action_send_step(%s,%s)"
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        waiting, held = queued(connection, root), queued(connection, root)
        connection.execute(
            "update action_send set status='sending',started_at=clock_timestamp() "
            "where id=%s",
            (held,),
        )
        for role in ("api_rw", "jobs_rw", "backup_reader"):
            with psycopg.connect(database.url(role), autocommit=True) as other:
                for query, given in (
                    (step, (held, 1)),
                    ("select public.action_send_steps_read(%s)", (held,)),
                    ("update action_send set step_now=1 where id=%s", (held,)),
                ):
                    with pytest.raises(psycopg.errors.InsufficientPrivilege):
                        other.execute(query, given)
        # One that waits, a place outside the file and a send that is not there.
        nobody = "00000000-0000-4000-8000-000000000000"
        for given in ((waiting, 1), (held, 0), (held, 4), (nobody, 1)):
            assert connection.execute(step, given).fetchone() in ((None,), None)
        assert connection.execute(step, (held, 2)).fetchone() == (True,)
        assert steps_of(connection, waiting) == (STEPS, [0, 0, 0], None, None)
        assert steps_of(connection, held) == (STEPS, [0, 1, 0], 2, None)
        # The database holds the bound too, whatever a sender does.
        connection.execute(
            "update action_send set step_counts='{0,1000,0}' where id=%s", (held,)
        )
        assert connection.execute(step, (held, 1)).fetchone() in ((None,), None)
        connection.execute(
            "update action_send set status='done',finished_at=clock_timestamp() "
            "where id=%s",
            (held,),
        )
        assert connection.execute(step, (held, 1)).fetchone() in ((None,), None)
        # A send that was taken keeps its words.
        connection.execute(
            "select public.action_send_steps_keep(%s,%s)", (held, ["Other"])
        )
        assert steps_of(connection, held)[0] == STEPS
