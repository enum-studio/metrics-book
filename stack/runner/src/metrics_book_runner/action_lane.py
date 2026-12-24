"""Consume one API-authorized connection action in the isolated sender child."""

import asyncio
import hashlib
import json
import os
import sys
import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import psycopg

from metrics_book.handlers.host import CallRecord, HandlerEnding, is_refusal
from metrics_book.handlers.protocol import Channel
from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import (
    ActionCallRefusedError,
    DeclaredAction,
    load_declared_action,
)
from metrics_book.project.action_result import (
    ResultTooLargeError,
    read_result,
)
from metrics_book.project.app_operations import BODY_BYTES, AppOperation
from metrics_book.project.apps import bare_origin
from metrics_book.project.connection_operations import ConnectionOperation, Verdict
from metrics_book.project.syncs import public_origin
from metrics_book_runner.credential_forms import answer_forms
from metrics_book_runner.handler_lane import deliver_handler
from metrics_book_runner.records import Connection
from metrics_book_runner.sync_sender import SyncSender

_FAILURES: dict[str, str | None] = {
    "ok": None,
    "invalid": "request_refused",
    "address": "destination_refused",
    "network": "destination_unavailable",
    "timeout": "destination_unavailable",
    "too_large": "response_too_large",
    "redirect": "destination_refused",
    "http": "destination_refused",
    "callback": "sender_failed",
    "token_refused": "token_refused",
    "token_changes": "token_changes",
}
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
# The body of one send, as the database and the sender hold it.
_BODY_BYTES = BODY_BYTES
# Where this stack and its apps are. Neither is a secret, and only a send to an app is
# given them: they are in what it signs.
DEPLOYMENT = ("PUBLIC_BASE_URL", "APP_ORIGINS")


def next_pending(connection: Connection) -> tuple[str, str] | None:
    # A killed container cannot run its child's finally block. Finalize old
    # consumed grants before polling; recovery never makes them sendable again.
    connection.execute("select public.action_send_recover()")
    # Not from action_send_pending: a send may first need the api to ask again, and
    # this asks the api for that. action_send_take holds it to the answer.
    until = time.monotonic() + _ANSWER_SECONDS
    while True:
        row = connection.execute(
            "select id,connection,waits from public.action_send_next()"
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
    declared: DeclaredAction | None = None
    descriptor: ConnectionOperation | None = None
    # What the deployed files bind the send to: the operation, or the handler.
    bound: str | None = None
    allowed = True
    try:
        declared = load_declared_action(root, action)
        if declared.handler is None:
            descriptor = declared.operation(name, operation)
            bound = descriptor.digest
        else:
            allowed = (name, operation) == (
                declared.connections[0],
                declared.handler.name,
            )
            bound = declared.digest
    except ActionCallRefusedError:
        allowed = False
    except (ValueError, OSError, ProjectError):
        bound = None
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
        "select id,requested_attributes from public.action_send_take(%s,%s,%s,%s,%s)",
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
    reason: str | None = "sender_failed"
    result: dict[str, list[dict[str, Any]]] | None = None
    ending: HandlerEnding | None = None
    made: list[CallRecord] = []
    try:
        raw = body.encode("utf-8")
        if not allowed:
            reason = "request_refused"
        elif declared is None or bound is None or bound != operation_digest:
            reason = "connection_changed"
        elif declared.from_nothing == bool(entity_key):
            # A row where the action takes none, or none where it needs one.
            reason = "request_refused"
        elif hashlib.sha256(raw).hexdigest() != digest or len(raw) > _BODY_BYTES:
            reason = "request_refused"
        elif descriptor is None:
            if channel is None:
                raise RuntimeError("action_handler_process")
            ending = deliver_handler(
                channel,
                declared,
                send_id=send_id,
                action={
                    "id": send_id,
                    "entity_key": entity_key,
                    "fields": fields,
                    "person": _person(requested_by, person),
                },
                credentials=credentials,
            )
        else:
            if isinstance(descriptor, AppOperation):
                asker = (kind, requested_by, taken[1])
                raw = _envelope(descriptor, send_id, asker, entity_key, fields_text)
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
            reason = _FAILURES[sent.reason]
            if reason is not None and sent.began and not declared.reads_only:
                # The service had the request, and only a refusal says that it did
                # nothing. After a 408, a 5xx, a redirect or an answer that is lost, too
                # large or not readable, a repeat could write twice. The action says
                # whether it only reads. A GET does not: an update may call one.
                refused = is_refusal(sent.status)
                reason = "destination_refused" if refused else "sender_failed"
            said: Verdict = "taken"
            if reason is None:
                said = descriptor.verdict(answers[0][0] if answers else None)
            if said == "refused":
                # A refusal inside a 2xx, where the connection says it would stand.
                reason = "destination_refused"
            elif said == "unclear":
                reason = "answer_refused" if declared.reads_only else "sender_failed"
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
    except _NoEnvelopeError:
        reason = "request_refused"
    except (ValueError, KeyError, ProjectError):
        reason = "connection_changed"
    except Exception:
        # Neither driver errors nor reflected peer data are safe run evidence.
        reason = "sender_failed"
    if ending is not None:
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
    elif reason in _RECORDED:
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


class _NoEnvelopeError(Exception):
    """An app is not sent this. Nothing left."""


def _envelope(
    operation: AppOperation,
    send_id: str,
    asker: tuple[str, str, object],
    key: str | None,
    fields: str,
) -> bytes:
    """What an app is sent in place of the stored body, which the database made and
    `deliver_pending` checked. The asker's assigned values are those that the take just
    held the person to."""
    kind, person, assigned = asker
    # Only a person runs one, and only on an object with a key.
    if kind != "person" or not key:
        raise _NoEnvelopeError
    # The app of a development stack, at an address that no server may reach.
    if not public_origin(operation.origin):
        raise _NoEnvelopeError
    stack = bare_origin(os.environ["PUBLIC_BASE_URL"])
    if stack is None:
        raise ValueError("action_public_base_url")
    body = operation.envelope(
        stack=stack,
        send_id=send_id,
        person=person,
        assigned=assigned if isinstance(assigned, dict) else {},
        key=key,
        fields=fields,
    )
    if len(body) > _BODY_BYTES:
        raise _NoEnvelopeError
    return body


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
        raw = sys.stdin.buffer.read(16385)
        if len(raw) > 16384:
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
