"""A handler that waits is woken once, under a new release, with what it left.

As in handler_lane_security_test.py the handler runs in its real process and the send is
a real row. What the api asks before a release: action-release_security_test.ts.
"""

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from action_lane_security_test import enqueue, pause, stand_by
from handler_lane_security_test import CREDENTIALS, HANDLER, answers, crm
from sync_sender_security_test import (
    Receiver,
    dial,
    https,
    transport,
)

from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_tests import handler_process
from metrics_book_runner import sync_sender
from metrics_book_runner.action_lane import deliver_pending, next_pending
from metrics_book_runner.records import Connection

__all__ = ["dial", "https", "transport"]

WAITS = {"pause_seconds": 5, "wakes": 3, "total_seconds": 600}
STEPS = ["Ask for the label", "Wait for the label", "Fetch the label"]
# Asks once, looks until it is ready, and ends.
LABEL = """
if not action.state:
    action.step("Ask for the label")
    call("create", path={"list": 1}, json={"for": action.chain_id})
    action.step("Wait for the label")
    return action.again(after=5, state={"job": "j1", "looks": 0})
action.step("Wait for the label")
looks = action.state["looks"] + 1
if call("find").json["status"] == "running":
    return action.again(after=60, state={**action.state, "looks": looks})
action.step("Fetch the label")
call("find", query={"job": action.state["job"], "looks": looks})
return action.done()
"""
MADE = (201, b"{}")
RUNNING = (200, b'{"status":"running"}')
READY = (200, b'{"status":"ready"}')


@pytest.fixture
def connection(database) -> Iterator[Connection]:
    with psycopg.connect(database.url("migrator"), autocommit=True) as opened:
        yield opened


def queued(connection: Connection, root: Path) -> str:
    declared = load_declared_action(root, HANDLER)
    send_id = enqueue(connection, declared.digest)
    if declared.steps:
        connection.execute(
            "select public.action_send_steps_keep(%s,%s)",
            (send_id, list(declared.steps)),
        )
    return send_id


def one(connection: Connection, query: str, send_id: str) -> tuple[Any, ...]:
    row = connection.execute(query, (send_id,)).fetchone()  # type: ignore[arg-type]
    assert row is not None
    return row


def stands(connection: Connection, send_id: str) -> tuple[Any, ...]:
    return one(
        connection, "select status,reason,waits from action_send where id=%s", send_id
    )


def run(connection: Connection, root: Path, send_id: str) -> bool:
    with handler_process() as channel:
        return deliver_pending(connection, root, send_id, CREDENTIALS, channel=channel)


def later(connection: Connection, send_id: str, seconds: float) -> None:
    """As if so much time had passed for this send."""
    connection.execute(
        "update action_send set requested_at=requested_at-d,started_at=started_at-d,"
        "woken_at=woken_at-d,wakes_at=wakes_at-d,waits_until=waits_until-d "
        "from (select make_interval(secs=>%s) as d) as gone where id=%s",
        (seconds, send_id),
    )


def release(connection: Connection, send_id: str) -> bool:
    """The api's yes to what the sender asks for now."""
    held = one(
        connection,
        "select public.action_send_release(id,release_wanted_at) "
        "from action_send where id=%s",
        send_id,
    )
    return held[0] is True


def woken(connection: Connection, send_id: str, seconds: float = 61) -> None:
    later(connection, send_id, seconds)
    connection.execute("select public.action_send_next()")
    assert release(connection, send_id)
    assert next_pending(connection) == (send_id, "crm")


def left_behind(connection: Connection) -> list[tuple[Any, ...]]:
    return connection.execute("select * from action_send_wait").fetchall()


def test_a_run_waits_and_the_next_one_goes_on(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE, RUNNING, READY, READY)
    ids: list[str] = []
    real = sync_sender.SyncSender.send

    async def noted(self: Any, *given: Any, **more: Any) -> Any:
        ids.append(more["send_id"])
        return await real(self, *given, **more)

    monkeypatch.setattr(sync_sender.SyncSender, "send", noted)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("waiting", None, 1)
    # It is no work for the lane until it is due, and nothing can take it.
    assert next_pending(connection) is None
    assert not run(connection, root, send_id)
    woken(connection, send_id)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("waiting", None, 2)
    woken(connection, send_id)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("done", None, 2)
    # Every call has an id of its own, over all runs: a service that knows a request by
    # it would take the second run's first call for the first run's, sent again.
    assert ids == [f"{send_id}-{number}" for number in (1, 2, 3, 4)]
    assert [sent[1] for sent in transport.requests][-1] == "/tasks?job=j1&looks=2"
    assert json.loads(transport.requests[0][3]) == {"for": send_id}
    kept = one(
        connection, "select run from action_send_result where send_id=%s", send_id
    )[0]
    assert (kept["status"], len(kept["calls"])) == ("done", 4)
    # The step it waited in went on: it finished once, not at each look.
    assert one(
        connection,
        "select step_counts,step_now,step_before from action_send where id=%s",
        send_id,
    ) == ([1, 1, 1], 3, 2)
    assert left_behind(connection) == []


def test_two_workers_take_one_wake_once(
    tmp_path: Path,
    connection: Connection,
    database,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    woken(connection, send_id)
    digest = load_declared_action(root, HANDLER).digest
    take = (
        "select id from public.action_send_take(%s,'crm',"
        "(select operation from action_send where id=%s),"
        "(select body_digest from action_send where id=%s),%s)"
    )
    given = (send_id, send_id, send_id, digest)
    with (
        psycopg.connect(database.url("migrator")) as first,
        psycopg.connect(
            database.url("migrator"), options="-c lock_timeout=200ms"
        ) as second,
    ):
        assert first.execute(take, given).fetchone() != (None,)
        # The first holds the row, so the second waits, and then finds it gone.
        with pytest.raises(psycopg.errors.LockNotAvailable):
            second.execute(take, given)
        second.rollback()
        first.commit()
        assert second.execute(take, given).fetchone() == (None,)
    assert next_pending(connection) is None


@pytest.mark.parametrize("read", [False, True])
def test_a_run_lost_after_its_wake_is_unknown_and_never_runs_again(
    read: bool,
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE, RUNNING)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    woken(connection, send_id)

    async def killed(self: Any, *given: Any, **more: Any) -> Any:
        raise SystemExit(9)

    if read:
        # In the first call of the run that was woken.
        monkeypatch.setattr(sync_sender.SyncSender, "send", killed)
    else:
        # Between the take and what the last run left.
        monkeypatch.setattr("metrics_book_runner.action_lane._left", killed_at_once)
    with pytest.raises(SystemExit):
        run(connection, root, send_id)
    assert stands(connection, send_id)[0] == "sending"
    # A sender that still lives cannot be given the state a second time.
    given = "select * from public.action_send_wake(%s)"
    assert len(connection.execute(given, (send_id,)).fetchall()) == (0 if read else 1)
    assert connection.execute(given, (send_id,)).fetchall() == []
    # What a run may take is counted from its wake, and not from the first run.
    later(connection, send_id, 50)
    connection.execute("select public.action_send_recover()")
    assert stands(connection, send_id)[0] == "sending"
    later(connection, send_id, 11)
    connection.execute("select public.action_send_recover()")
    assert stands(connection, send_id) == ("failed", "sender_failed", 1)
    assert next_pending(connection) is None
    assert not run(connection, root, send_id)
    assert len(transport.requests) == 1
    assert left_behind(connection) == []


def killed_at_once(*_: Any) -> Any:
    raise SystemExit(9)


def test_a_wake_leaves_only_on_a_release_of_its_own(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE, READY, READY)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    later(connection, send_id, 6)
    connection.execute("select public.action_send_next()")
    assert stands(connection, send_id)[0] == "pending"
    # Nobody has said yes: whatever says that none is needed, its grant is spent.
    assert not run(connection, root, send_id)
    connection.execute(
        "update action_send set needs_release=false where id=%s", (send_id,)
    )
    assert not run(connection, root, send_id)
    connection.execute(
        "update action_send set needs_release=true where id=%s", (send_id,)
    )
    # An answer to another request than the one that stands gives nothing.
    assert one(
        connection,
        "select public.action_send_release(%s,clock_timestamp())",
        send_id,
    ) == (False,)
    assert release(connection, send_id)
    # A release lasts thirty seconds. One that ran out ends nothing and is asked anew.
    connection.execute(
        "update action_send set released_until=clock_timestamp() where id=%s",
        (send_id,),
    )
    assert not run(connection, root, send_id)
    assert stands(connection, send_id)[0] == "pending"
    connection.execute("select public.action_send_next()")
    assert release(connection, send_id)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("done", None, 1)


ASKS_ON = """
call("{operation}"{path})
return action.again(after=5, state={{"again": True}})
"""
WRITES = ASKS_ON.format(operation="create", path=', path={"list": 1}, json={}')
LOOKS = ASKS_ON.format(operation="find", path="")


@pytest.mark.parametrize(
    ("body", "ends", "wrote"),
    [
        (WRITES, ("failed", "wait_over"), True),
        (LOOKS, ("failed", "wait_over"), False),
    ],
)
def test_it_is_woken_so_often_and_no_more(
    body: str,
    ends: tuple[str, str],
    wrote: bool,
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, body, waits={**WAITS, "wakes": 2})
    answers(monkeypatch, *[(200, b"{}")] * 3)
    send_id = queued(connection, root)
    for _ in range(2):
        assert run(connection, root, send_id)
        assert stands(connection, send_id)[0] == "waiting"
        assert one(
            connection, "select wrote from action_send where id=%s", send_id
        ) == (wrote,)
        woken(connection, send_id, 6)
    assert run(connection, root, send_id)
    # Where it wrote, nobody may read it as one that did nothing.
    assert stands(connection, send_id) == (*ends, 2)
    assert one(
        connection,
        "select run->>'cause' from action_send_result where send_id=%s",
        send_id,
    ) == ("wait_over",)


@pytest.mark.parametrize(
    ("limits", "used", "cause", "requests"),
    [
        ({"calls": 2}, None, "call_limit", 2),
        # What the runs before it took of the time is not given back.
        (
            {"timeout_seconds": 30, "call_seconds": 5},
            "ran_ms=26000",
            "handler_timeout",
            1,
        ),
    ],
)
def test_the_limits_count_over_every_run(
    limits: dict[str, int],
    used: str | None,
    cause: str,
    requests: int,
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS, limits=limits)
    answers(monkeypatch, MADE, READY, READY)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    assert one(
        connection, "select calls from action_send_wait where send_id=%s", send_id
    ) == (1,)
    if used is not None:
        connection.execute(f"update action_send_wait set {used}")  # type: ignore[arg-type]
    woken(connection, send_id, 6)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "sender_failed", 1)
    assert one(
        connection,
        "select run->>'cause' from action_send_result where send_id=%s",
        send_id,
    ) == (cause,)
    assert len(transport.requests) == requests


def test_a_write_with_no_answer_ends_it_before_it_can_wait(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(
        tmp_path,
        """
        try:
            call("create", path={"list": 1}, json={})
        except BaseException:
            pass
        return action.again(after=5, state={"job": None})
        """,
        waits=WAITS,
    )
    answers(monkeypatch, None)
    send_id = queued(connection, root)
    run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "sender_failed", 0)
    assert left_behind(connection) == []


def test_a_stack_that_was_down_wakes_late_and_ends_after_the_whole_time(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LOOKS, waits=WAITS)
    answers(monkeypatch, RUNNING, RUNNING, RUNNING)
    late, over, waits = (queued(connection, root) for _ in range(3))
    for send_id in (late, over):
        assert run(connection, root, send_id)
    woken(connection, late, 500)
    assert run(connection, root, late)
    # The time its action gives the whole of it has passed.
    later(connection, over, 601)
    assert next_pending(connection) == (waits, "crm")
    assert stands(connection, over) == ("failed", "wait_over", 1)
    assert not run(connection, root, over)
    assert [str(row[0]) for row in left_behind(connection)] == [late]


def test_a_wake_queues_from_the_moment_it_was_due(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LOOKS, waits=WAITS)
    answers(monkeypatch, RUNNING)
    old = queued(connection, root)
    assert run(connection, root, old)
    later(connection, old, 30)
    before, after = queued(connection, root), queued(connection, root)
    # Asked for long before both, and due between them.
    connection.execute(
        "update action_send set requested_at=clock_timestamp()-interval '60 seconds' "
        "where id=%s",
        (before,),
    )
    connection.execute("select public.action_send_next()")
    assert release(connection, old)
    order = []
    for _ in range(3):
        found = next_pending(connection)
        assert found is not None
        order.append(found[0])
        connection.execute(
            "update action_send set status='failed',reason='grant_expired',"
            "finished_at=clock_timestamp() where id=%s",
            (found[0],),
        )
    assert order == [before, old, after]


@pytest.mark.parametrize("wrote", [True, False])
@pytest.mark.parametrize("ends", ["paused", "access_changed", "connection_changed"])
def test_what_changed_while_it_waited_ends_it(
    ends: str,
    wrote: bool,
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, WRITES if wrote else LOOKS, waits=WAITS)
    answers(monkeypatch, (200, b"{}"))
    send_id = queued(connection, root)
    connection.execute(
        "insert into action_total(action,total,amount,one_person,requested_by_kind,"
        "requested_by,press_id,reserved_at,expires_at,settled_at,send_id) values "
        "('create_task','made',7,true,'person','action_fixture',gen_random_uuid(),"
        "clock_timestamp(),clock_timestamp()+interval '1 hour',clock_timestamp(),%s)",
        (send_id,),
    )

    def held() -> int:
        row = connection.execute(
            "select public.action_total_used('create_task','made','','person',"
            "'action_fixture',true,86400)"
        ).fetchone()
        assert row is not None
        return int(row[0])

    assert run(connection, root, send_id)
    # What the press holds stays held while it waits.
    assert held() == 7
    if ends == "connection_changed":
        later(connection, send_id, 6)
        connection.execute("select public.action_send_next()")
        assert one(
            connection,
            "select public.action_send_release_changed(id,release_wanted_at) "
            "from action_send where id=%s",
            send_id,
        ) == (True,)
    else:
        # After the api's yes, so what stops it is the take.
        woken(connection, send_id, 6)
        if ends == "paused":
            pause(connection, "crm")
        else:
            stand_by(connection)
            connection.execute(
                "delete from access_assignment where accepted_user_id='action_fixture'"
            )
        assert not run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", ends, 1)
    assert one(
        connection, "select paused_name from action_send where id=%s", send_id
    ) == ("crm" if ends == "paused" else None,)
    # Only what surely did nothing is given back.
    assert held() == (7 if wrote else 0)
    assert left_behind(connection) == []
    assert len(transport.requests) == 1
    # What it did stays with it, for the api to say.
    [call] = one(
        connection, "select run from action_send_result where send_id=%s", send_id
    )[0]["calls"]
    assert call["write"] is wrote


@pytest.mark.parametrize("change", ["handler", "waits", "connection"])
def test_state_of_other_code_reaches_no_run(
    change: str,
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LOOKS, waits=WAITS)
    answers(monkeypatch, RUNNING)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    woken(connection, send_id, 6)
    if change == "handler":
        file = root / f"handlers/{HANDLER}.py"
        file.write_text(file.read_text() + "# Deployed since.\n")
    elif change == "waits":
        file = root / f"actions/{HANDLER}.yml"
        text = file.read_text()
        assert "wakes: 3" in text
        file.write_text(text.replace("wakes: 3", "wakes: 4"))
    else:
        file = root / "connections/crm.yml"
        file.write_text(file.read_text().replace("public.test", "other.test"))
    run(connection, root, send_id)
    assert len(transport.requests) == 1
    assert stands(connection, send_id)[0] in ("pending", "failed")


def test_other_step_words_end_a_wake_and_keep_what_was_done(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    woken(connection, send_id, 6)
    file = root / f"actions/{HANDLER}.yml"
    file.write_text(file.read_text().replace("Wait for the label", "Look for it"))
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "connection_changed", 1)
    record = one(
        connection, "select run from action_send_result where send_id=%s", send_id
    )[0]
    assert [call["status"] for call in record["calls"]] == [201]


def test_a_wake_without_what_was_left_is_never_a_first_run(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """As after a restore: a backup has the send and not its state."""
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    connection.execute("delete from action_send_wait")
    woken(connection, send_id, 6)
    assert not run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "sender_failed", 1)
    assert len(transport.requests) == 1


def test_a_worker_that_lost_its_child_ends_no_send_that_waits(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    answers(monkeypatch, MADE)
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    with pytest.raises(psycopg.errors.NoDataFound):
        connection.execute(
            "select public.action_send_finish(%s,'failed','sender_failed')", (send_id,)
        )
    assert stands(connection, send_id) == ("waiting", None, 1)


STATE = '{"token": "only-for-the-next-run"}'


def test_only_the_sender_keeps_and_reads_a_state_and_it_is_small_json(
    tmp_path: Path, connection: Connection, database
) -> None:
    root = crm(tmp_path, LABEL, steps=STEPS, waits=WAITS)
    send_id = queued(connection, root)
    wait = "select public.action_send_wait(%s,%s,%s,%s,%s,0,0,%s,%s::jsonb)"
    good = (send_id, 5, 600, 3, STATE, False, '{"calls":[]}')
    # Not one it holds.
    with pytest.raises(psycopg.errors.NoDataFound):
        connection.execute(wait, good)
    connection.execute(
        "update action_send set status='sending',started_at=clock_timestamp() "
        "where id=%s",
        (send_id,),
    )
    with pytest.raises(psycopg.errors.NoDataFound):
        connection.execute(wait, good)
    connection.execute("update action_send_grant set consumed_at=clock_timestamp()")
    for role in ("api_rw", "jobs_rw", "backup_reader"):
        with psycopg.connect(database.url(role), autocommit=True) as other:
            for query, given in (
                (wait, good),
                ("select * from public.action_send_wake(%s)", (send_id,)),
                ("select * from action_send_wait", None),
            ):
                with pytest.raises(psycopg.errors.InsufficientPrivilege):
                    other.execute(query, given)  # type: ignore[arg-type]
    for at, wrong in (
        (1, 4),
        (1, None),
        (1, 600),
        (2, 3601),
        (2, 4),
        (3, 0),
        (3, 61),
        (4, "[]"),
        (4, "not json"),
        (4, json.dumps({"x": "y" * 8192})),
        (5, None),
        (6, "[]"),
    ):
        given = (*good[:at], wrong, *good[at + 1 :])
        with pytest.raises(psycopg.errors.IntegrityError):
            connection.execute(wait, given)
    assert stands(connection, send_id) == ("sending", None, 0)
    # Too late for even a first wait: what the run may have written counts all the same.
    later(connection, send_id, 3600)
    assert connection.execute(wait, (*good[:5], True, good[6])).fetchone() == (None,)
    assert one(
        connection, "select status,waits,wrote from action_send where id=%s", send_id
    ) == ("sending", 0, True)
    later(connection, send_id, -3600)
    connection.execute("update action_send set wrote=false")
    connection.execute(wait, good)
    assert stands(connection, send_id) == ("waiting", None, 1)
    # Nothing outside its own table holds a word of it.
    for table in ("action_send", "action_send_result", "audit_event"):
        kept = connection.execute(f"select t::text from {table} t").fetchall()  # type: ignore[arg-type]
        assert "only-for-the-next-run" not in str(kept)


def test_the_state_is_in_no_log_line(
    tmp_path: Path,
    connection: Connection,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
) -> None:
    root = crm(
        tmp_path,
        """
        if not action.state:
            return action.again(after=5, state={"token": "only-for-the-next-run"})
        raise ValueError(action.state["token"])
        """,
        waits=WAITS,
    )
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    woken(connection, send_id, 6)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "handler_failed", 1)
    record = one(
        connection, "select run::text from action_send_result where send_id=%s", send_id
    )
    captured = capfd.readouterr()
    assert "only-for-the-next-run" not in f"{record}{captured.out}{captured.err}"


@pytest.mark.parametrize(
    "said",
    [
        {"after": 4, "state": {"job": 1}},
        {"after": True, "state": {"job": 1}},
        {"after": 600, "state": {"job": 1}},
        {"after": 601, "state": {"job": 1}},
        {"after": 5, "state": {}},
        {"after": 5, "state": []},
        {"after": 5, "state": {"x": "y" * 8192}},
        {"after": 5, "state": {"job": 1}, "send_id": "another"},
        {"after": 5},
    ],
)
def test_a_wait_the_file_does_not_allow_gets_through_no_pipe(
    said: dict[str, Any], tmp_path: Path, connection: Connection, transport: Receiver
) -> None:
    # Past `action.again`, straight into the pipe.
    root = crm(
        tmp_path,
        f"""
        import json
        os = json.decoder.scanner.re.enum.sys.modules["os"]
        raw = json.dumps({{"type": "again", **{said!r}}}).encode()
        os.write(1, len(raw).to_bytes(4, "big") + raw)
        return action.done()
        """,
        waits=WAITS,
    )
    send_id = queued(connection, root)
    assert run(connection, root, send_id)
    assert stands(connection, send_id) == ("failed", "handler_failed", 0)
    assert left_behind(connection) == []
