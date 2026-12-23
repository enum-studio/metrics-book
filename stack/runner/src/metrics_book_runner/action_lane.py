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

from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import (
    ActionCallRefusedError,
    DeclaredAction,
    load_declared_action,
)
from metrics_book.project.connection_operations import ConnectionOperation
from metrics_book_runner.action_result import (
    ResultRefusedError,
    ResultTooLargeError,
    read_result,
)
from metrics_book_runner.credential_forms import credential_forms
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
    # The database's list has no reason for a sign-in, so each takes the nearest.
    "token_refused": "destination_refused",
    "token_changes": "request_refused",
}
# sync_worker.run_action kills this process so long after starting it.
_CHILD_SECONDS = 15
# Kept back for what the clock below misses, starting Python and loading this
# module, and for writing down the outcome.
_MARGIN_SECONDS = 3


def next_pending(connection: Connection) -> tuple[str, str] | None:
    # A killed container cannot run its child's finally block. Finalize old
    # consumed grants before polling; recovery never makes them sendable again.
    connection.execute("select public.action_send_recover()")
    row = connection.execute(
        "select id,connection from public.action_send_pending "
        "order by requested_at,id limit 1"
    ).fetchone()
    return (str(row[0]), str(row[1])) if row is not None else None


def deliver_pending(
    connection: Connection,
    root: Path,
    send_id: str,
    credentials: Mapping[str, str],
    *,
    deadline: float | None = None,
) -> bool:
    if not connection.autocommit:
        raise ValueError("action_requires_autocommit")
    row = connection.execute(
        "select connection,operation,body_digest,body,entity_key,fields,"
        "operation_digest,action "
        "from public.action_send_pending where id=%s",
        (send_id,),
    ).fetchone()
    if row is None:
        return False
    name, operation, digest, body, entity_key, fields, operation_digest, action = row
    if not all(
        isinstance(value, str) for value in (name, operation, digest, body, action)
    ):
        raise ValueError("action_send_row")
    # NULL is how the api says that the person started from no row.
    if entity_key is not None and not isinstance(entity_key, str):
        raise ValueError("action_send_row")
    if not isinstance(fields, dict):
        raise ValueError("action_send_fields")
    declared: DeclaredAction | None = None
    descriptor: ConnectionOperation | None = None
    allowed = True
    try:
        declared = load_declared_action(root, action)
        descriptor = declared.operation(name, operation)
    except ActionCallRefusedError:
        allowed = False
    except (ValueError, ProjectError):
        descriptor = None
    taken = connection.execute(
        "select (public.action_send_take(%s,%s,%s,%s,%s)).id",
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
    try:
        raw = body.encode("utf-8")
        if not allowed:
            reason = "request_refused"
        elif (
            declared is None
            or descriptor is None
            or descriptor.digest != operation_digest
        ):
            reason = "connection_changed"
        elif declared.from_nothing == bool(entity_key):
            # A row where the action takes none, or none where it needs one.
            reason = "request_refused"
        elif hashlib.sha256(raw).hexdigest() != digest or len(raw) > 32768:
            reason = "request_refused"
        else:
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
            if (
                sent.began
                and sent.reason in ("network", "timeout", "invalid")
                and not declared.reads_only
            ):
                # The answer is lost or cannot be read, not the request: a repeat
                # could write twice. The action says whether it only reads. A GET
                # does not: an update may well call one.
                reason = "sender_failed"
            if reason is None and declared.result:
                [(answer, carried)] = answers
                try:
                    result = read_result(
                        declared.result[0],
                        answer,
                        [form for value in carried for form in credential_forms(value)],
                    )
                except ResultTooLargeError:
                    reason = "response_too_large"
                except ResultRefusedError:
                    reason = "sender_failed"
    except (ValueError, KeyError, ProjectError):
        reason = "connection_changed"
    except Exception:
        # Neither driver errors nor reflected peer data are safe run evidence.
        reason = "sender_failed"
    if result is None:
        connection.execute(
            "select public.action_send_finish(%s,%s,%s)",
            (send_id, "done" if reason is None else "failed", reason),
        )
    else:
        # The api hands over no action with a result before it can keep one. Until
        # then this has no function to call, and the send fails rather than lose it.
        connection.execute(
            "select public.action_send_finish(%s,'done',null,%s::jsonb)",
            (send_id, json.dumps(result, ensure_ascii=False)),
        )
    return True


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
        if not isinstance(request, dict) or set(request) != {"root", "send_id"}:
            raise ValueError("action_request_shape")
        if not all(isinstance(value, str) for value in request.values()):
            raise ValueError("action_request_shape")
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
            )
    except Exception:
        sys.stderr.write("action_send_failed\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
