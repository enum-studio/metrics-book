"""Consume one API-authorized connection action in the isolated sender child."""

import asyncio
import json
import os
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import psycopg

from metrics_book.handlers.host import (
    FIRST_RUN,
    CallRecord,
    Earlier,
    HandlerEnding,
    Waiting,
    continued,
)
from metrics_book.handlers.protocol import Channel
from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import ActionWaits
from metrics_book.project.action_result import (
    ResultTooLargeError,
    read_result,
)
from metrics_book.project.action_sends import (
    NoEnvelopeError,
    app_body,
    bind,
    judged,
    withheld,
)
from metrics_book.project.app_operations import AppOperation
from metrics_book.project.syncs import public_origin
from metrics_book_runner.credential_forms import answer_forms
from metrics_book_runner.handler_lane import deliver_handler
from metrics_book_runner.records import Connection
from metrics_book_runner.sync_sender import SyncSender

# The reasons that alone do not prove that nothing was written: an earlier version gave
# each after a write as well. So the send keeps the call it made beside them, or none,
# and without that record the api says that nobody can tell.
_RECORDED = (
    "destination_refused",
    "destination_unavailable",
    "request_refused",
    "response_too_large",
)
# sync_worker.run_action kills this process so long after starting it, or so long
# after the time an action with a handler may take.
_CHILD_SECONDS = 15
# Kept back for what the clock below misses, starting Python and loading this
# module, and for writing down the outcome.
_MARGIN_SECONDS = 3
# How long one turn gives the api to answer for an older send, before a younger one
# leaves. A release lasts 30 seconds and a turn can take minutes, so without this the
# older one would find each release run out.
_ANSWER_SECONDS = 3.0
# The request to the child: two variables of at most 8 KiB each, and little else.
_REQUEST_BYTES = 32_768
# Where this stack, its apps and its connections are. None is a secret. A send to an
# app is given them all, the first two being in what it signs; any other send is given
# CONNECTION_ORIGINS alone, where this deployment sets it.
DEPLOYMENT = ("PUBLIC_BASE_URL", "APP_ORIGINS", "CONNECTION_ORIGINS")


def next_pending(connection: Connection) -> tuple[str, str] | None:
    # A killed container cannot run its child's finally block. Finalize old
    # consumed grants before polling; recovery never makes them sendable again.
    connection.execute("select public.action_send_recover()")
    # Not from action_send_pending: a send may first need the api to ask again, and
    # this asks the api for that. action_send_take holds it to the answer.
    until = time.monotonic() + _ANSWER_SECONDS
    while True:
        row = connection.execute(
            # This sender knows of a send that goes on from another (action_send_take).
            "select id,connection,waits from public.action_send_next(true)"
        ).fetchone()
        if row is None or row[2] is not True or time.monotonic() >= until:
            break
        time.sleep(0.1)
    return (str(row[0]), str(row[1])) if row and row[0] is not None else None


def deliver_pending(
    connection: Connection,
    root: Path,
    send_id: str,
    credentials: Mapping[str, str],
    *,
    deadline: float | None = None,
    channel: Channel | None = None,
) -> bool:
    """`channel` is the pipe to the handler's process, for an action that has one."""
    if not connection.autocommit:
        raise ValueError("action_requires_autocommit")
    row = connection.execute(
        "select connection,operation,body_digest,body,entity_key,fields,"
        "operation_digest,action,requested_by,"
        "person,requested_by_kind,fields::text "
        "from public.action_send_pending where id=%s",
        (send_id,),
    ).fetchone()
    if row is None:
        return False
    name, operation, digest, body, entity_key, fields, *rest = row
    operation_digest, action, requested_by, person, kind, fields_text = rest
    if not all(
        isinstance(value, str)
        for value in (name, operation, digest, body, action, requested_by, fields_text)
    ):
        raise ValueError("action_send_row")
    # NULL is how the api says that the person started from no row.
    if entity_key is not None and not isinstance(entity_key, str):
        raise ValueError("action_send_row")
    if not isinstance(fields, dict):
        raise ValueError("action_send_fields")
    bound = bind(root, action, name, operation)
    declared, descriptor = bound.declared, bound.operation
    if declared is not None and declared.handler is not None:
        # The take asks only of the send's own connection. The others stand in the
        # action's file, so one of them that is paused ends the send here, before
        # its grant is spent.
        held = connection.execute(
            "select public.action_send_pause(%s,%s)",
            (send_id, list(declared.connections)),
        ).fetchone()
        if held is not None and held[0] is True:
            return False
    taken = connection.execute(
        "select id,requested_attributes,waits,chain_id "
        "from public.action_send_take(%s,%s,%s,%s,%s,true)",
        (
            send_id,
            name,
            operation,
            digest,
            operation_digest,
        ),
    ).fetchone()
    if taken is None or taken[0] is None:
        return False
    woken, first = bool(taken[2]), taken[3]
    # Runs before this one have left what they did, in this send or in the one that a
    # person continued.
    goes_on = woken or first is not None
    reason: str | None = "sender_failed"
    result: dict[str, list[dict[str, Any]]] | None = None
    ending: HandlerEnding | None = None
    made: list[CallRecord] = []
    try:
        raw = body.encode("utf-8")
        held_back = withheld(
            bound,
            operation_digest=operation_digest,
            entity_key=entity_key,
            body=raw,
            body_digest=digest,
        )
        if held_back is not None or declared is None:
            reason = held_back or "connection_changed"
        elif descriptor is None:
            if channel is None:
                raise RuntimeError("action_handler_process")
            _same_steps(connection, send_id, declared.steps)
            left = _left(connection, send_id, woken) if goes_on else _Left()
            ending = deliver_handler(
                channel,
                declared,
                send_id=send_id,
                action={
                    "id": send_id,
                    "entity_key": entity_key,
                    "fields": fields,
                    "row": _leaving_row(connection, send_id, declared.from_row),
                    "person": _person(requested_by, person),
                    "state": left.state,
                    "chain_id": str(first or send_id),
                },
                credentials=credentials,
                stepped=_step_keeper(connection, send_id, left.step),
                waited=lambda asked, ran_ms: _keep_wait(
                    connection, send_id, declared.waits, asked, ran_ms
                ),
                earlier=left.earlier,
                ran_ms=left.ran_ms,
            )
        else:
            if isinstance(descriptor, AppOperation):
                # The app of a development stack, at an address no server may reach.
                if not public_origin(descriptor.origin):
                    raise NoEnvelopeError
                raw = app_body(
                    descriptor,
                    os.environ,
                    send_id=send_id,
                    kind=kind,
                    person=requested_by,
                    assigned=taken[1],
                    key=entity_key,
                    fields=fields_text,
                )
            secrets = {name: credentials[name] for name in descriptor.secret_names}
            if not all(secrets.values()):
                raise ValueError("action_credential_missing")
            answers: list[tuple[bytes, tuple[str, ...]]] = []
            sent = asyncio.run(
                SyncSender(descriptor, descriptor.origin).send(
                    entity_key or "",
                    # An action without a handler gets and deletes by path alone.
                    b"" if descriptor.method in ("GET", "DELETE") else raw,
                    "",
                    # Last, so no typed field replaces the key that was authorised.
                    fields={**fields, "entity_key": entity_key},
                    secrets=secrets,
                    send_id=send_id,
                    deadline=deadline,
                    answered=lambda *answer: answers.append(answer),
                )
            )
            reason, said = judged(
                descriptor,
                reason=sent.reason,
                status=sent.status,
                began=sent.began,
                answer=answers[0][0] if answers else None,
                reads_only=declared.reads_only,
            )
            if reason is None and declared.result:
                # The service did what it was asked. Nothing below undoes that, so no
                # failure here may read as one from before the call.
                try:
                    [(answer, carried)] = answers
                    result = read_result(
                        declared.result[0],
                        answer,
                        [form for value in carried for form in answer_forms(value)],
                    )
                except ResultTooLargeError:
                    reason = (
                        "response_too_large" if declared.reads_only else "sender_failed"
                    )
                except Exception:
                    # A read changed nothing, so its answer alone was wrong.
                    reason = (
                        "answer_refused" if declared.reads_only else "sender_failed"
                    )
            made.append(
                CallRecord(
                    f"{name}.{operation}",
                    sent.status,
                    sent.elapsed_ms,
                    not descriptor.reads,
                    sent.began,
                    refused=said == "refused",
                )
            )
    except NoEnvelopeError:
        reason = "request_refused"
    except (ValueError, KeyError, ProjectError):
        reason = "connection_changed"
    except Exception:
        # Neither driver errors nor reflected peer data are safe run evidence.
        reason = "sender_failed"
    if ending is not None and ending.status == "waiting":
        # Written down already, with what it left, and nothing has ended.
        return True
    if ending is not None and ending.kept is not None:
        connection.execute(
            "select public.action_send_finish_kept(%s,%s,%s,%s::jsonb)",
            (
                send_id,
                ending.kept.state,
                ending.kept.wrote,
                json.dumps(run_record(ending), ensure_ascii=False),
            ),
        )
    elif ending is not None:
        connection.execute(
            "select public.action_send_finish(%s,%s,%s,%s::jsonb,%s::jsonb)",
            (
                send_id,
                "done" if ending.status == "done" else "failed",
                ending.reason,
                None
                if ending.result is None
                else json.dumps(ending.result, ensure_ascii=False),
                json.dumps(run_record(ending), ensure_ascii=False),
            ),
        )
    elif reason in _RECORDED and not goes_on:
        # Without a status of its own it is no handler's run, so nobody is shown one.
        connection.execute(
            "select public.action_send_finish(%s,'failed',%s,null::jsonb,%s::jsonb)",
            (send_id, reason, json.dumps({"calls": [vars(call) for call in made]})),
        )
    elif result is None:
        connection.execute(
            "select public.action_send_finish(%s,%s,%s)",
            (send_id, "done" if reason is None else "failed", reason),
        )
    else:
        connection.execute(
            "select public.action_send_finish(%s,'done',null,%s::jsonb)",
            (send_id, json.dumps(result, ensure_ascii=False)),
        )
    return True


def _leaving_row(
    connection: Connection, send_id: str, columns: tuple[str, ...]
) -> dict[str, Any]:
    """What the api read of the row at the press and the person confirmed. A send whose
    values are not those of the action's own columns is not sent."""
    if not columns:
        return {}
    row = connection.execute(
        "select public.action_send_row_read(%s)", (send_id,)
    ).fetchone()
    given = row[0] if row else None
    if not isinstance(given, dict) or given.keys() != set(columns):
        raise ValueError("action_send_row_columns")
    return given


def _same_steps(connection: Connection, send_id: str, steps: tuple[str, ...]) -> None:
    """A step is kept by its place in the file. A send queued with other words than the
    deployed file has is not sent, or a place would stand for another word. That holds
    also where the file has dropped its steps since."""
    row = connection.execute(
        "select public.action_send_steps_read(%s)", (send_id,)
    ).fetchone()
    if row is None or (row[0] or []) != list(steps):
        raise ValueError("action_send_steps")


def _step_keeper(
    connection: Connection, send_id: str, waited_in: int | None
) -> Callable[[int], None]:
    """Written down before the next call leaves, so it stands also where this process
    dies in that call. A send this sender no longer holds takes none, and it stops.

    `waited_in` is the step the run before this one waited in. Named first, it goes on:
    it has not finished, and counted once more it would read as if it had."""
    first = True

    def keep(step: int) -> None:
        nonlocal first
        goes_on, first = first and step == waited_in, False
        if goes_on:
            return
        row = connection.execute(
            "select public.action_send_step(%s,%s)", (send_id, step)
        ).fetchone()
        if row is None or row[0] is not True:
            raise RuntimeError("action_send_step")

    return keep


@dataclass(frozen=True)
class _Left:
    """What the run before this one left, for a send that was woken or that goes on from
    another."""

    state: Mapping[str, Any] = field(default_factory=dict, repr=False)
    earlier: Earlier = FIRST_RUN
    ran_ms: int = 0
    step: int | None = None


def _left(connection: Connection, send_id: str, woken: bool) -> _Left:
    """Given once: the database deletes it as it is read. Without it the run does not
    begin, since what was done before could be done again."""
    row = connection.execute(
        "select state,calls,ran_ms,wrote,run,step_now,steps_named "
        "from public.action_send_wake(%s)",
        (send_id,),
    ).fetchone()
    if row is None or not isinstance(row[4], dict):
        raise RuntimeError("action_send_wake")
    state, spent, ran_ms, wrote, run, step, named = row
    calls = tuple(CallRecord(**call) for call in run["calls"])
    if not woken:
        return _Left(json.loads(state), continued(calls, wrote))
    return _Left(json.loads(state), Earlier(calls, spent, wrote, named), ran_ms, step)


def _keep_wait(
    connection: Connection,
    send_id: str,
    waits: ActionWaits | None,
    asked: Waiting,
    ran_ms: int,
) -> bool:
    """Whether it is written down that the send waits. The database says no where the
    action's file allows no more, and then the send is still this sender's to end."""
    if waits is None:
        raise RuntimeError("action_send_waits")
    so_far = HandlerEnding("waiting", calls=asked.calls)
    row = connection.execute(
        "select public.action_send_wait(%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb)",
        (
            send_id,
            asked.after,
            waits.total_seconds,
            waits.wakes,
            asked.state,
            asked.spent,
            ran_ms,
            asked.wrote,
            json.dumps(run_record(so_far), ensure_ascii=False),
        ),
    ).fetchone()
    return row is not None and row[0] is not None


def _person(requested_by: str, person: object) -> dict[str, Any]:
    """Who asked, for the handler. Without the api's own word it is the id alone."""
    known = person if isinstance(person, dict) else {}
    email, roles = known.get("email"), known.get("roles")
    return {
        "id": requested_by,
        "email": email if isinstance(email, str) else None,
        "roles": [role for role in roles if isinstance(role, str)]
        if isinstance(roles, list)
        else [],
    }


def run_record(ending: HandlerEnding) -> dict[str, Any]:
    """How a handler's run ended, for the person and whoever wrote it. It holds no
    address, body or answer, and no text of an error, which could hold a value."""
    return {
        "status": ending.status,
        "cause": ending.cause,
        "message": ending.message,
        "error": ending.error,
        "calls": [vars(call) for call in ending.calls],
    }


def main() -> None:
    deadline = time.monotonic() + _CHILD_SECONDS - _MARGIN_SECONDS
    credentials = {
        name: os.environ.pop(name)
        for name in tuple(os.environ)
        if name == "SYNC_GRANT_DATABASE_URL" or name.startswith("CONNECTION__")
    }
    try:
        raw = sys.stdin.buffer.read(_REQUEST_BYTES + 1)
        if len(raw) > _REQUEST_BYTES:
            raise ValueError("action_request_bound")
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("action_request_shape")
        # The two ends of the pipe to the handler, which the worker started.
        pipe = request.pop("handler", None)
        # Here and not in the credential pipe, which carries secrets alone.
        deployment = request.pop("deployment", {})
        if not isinstance(deployment, dict) or not all(
            name in DEPLOYMENT and isinstance(value, str)
            for name, value in deployment.items()
        ):
            raise ValueError("action_request_shape")
        os.environ.update(deployment)
        if set(request) != {"root", "send_id"} or not all(
            isinstance(value, str) for value in request.values()
        ):
            raise ValueError("action_request_shape")
        channel = None if pipe is None else Channel(*map(int, pipe))
        with psycopg.connect(
            credentials["SYNC_GRANT_DATABASE_URL"],
            autocommit=True,
            connect_timeout=2,
            options="-c statement_timeout=1500ms -c lock_timeout=500ms",
        ) as connection:
            deliver_pending(
                connection,
                Path(request["root"]),
                request["send_id"],
                credentials,
                deadline=deadline,
                **({} if channel is None else {"channel": channel}),
            )
    except Exception:
        sys.stderr.write("action_send_failed\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
