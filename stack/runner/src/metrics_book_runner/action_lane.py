"""Consume one API-authorized connection action in the isolated sender child."""

import asyncio
import hashlib
import json
import os
import sys
from collections.abc import Mapping
from pathlib import Path

import psycopg

from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import load_connection_operation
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
    connection: Connection, root: Path, send_id: str, credentials: Mapping[str, str]
) -> bool:
    if not connection.autocommit:
        raise ValueError("action_requires_autocommit")
    row = connection.execute(
        "select connection,operation,body_digest,body,entity_key,fields,"
        "operation_digest "
        "from public.action_send_pending where id=%s",
        (send_id,),
    ).fetchone()
    if row is None:
        return False
    name, operation, digest, body, entity_key, fields, operation_digest = row
    if not all(
        isinstance(value, str) for value in (name, operation, digest, body, entity_key)
    ):
        raise ValueError("action_send_row")
    if not isinstance(fields, dict):
        raise ValueError("action_send_fields")
    descriptor = None
    try:
        descriptor = load_connection_operation(root, name, operation)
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
    try:
        raw = body.encode("utf-8")
        if descriptor is None or descriptor.digest != operation_digest:
            reason = "connection_changed"
        elif hashlib.sha256(raw).hexdigest() != digest or len(raw) > 32768:
            reason = "request_refused"
        else:
            secrets = {name: credentials[name] for name in descriptor.secret_names}
            if not all(secrets.values()):
                raise ValueError("action_credential_missing")
            result = asyncio.run(
                SyncSender(descriptor, descriptor.origin).send(
                    entity_key,
                    # An action without a handler deletes by path alone.
                    b"" if descriptor.method == "DELETE" else raw,
                    "",
                    # Last, so no typed field replaces the key that was authorised.
                    fields={**fields, "entity_key": entity_key},
                    secrets=secrets,
                    send_id=send_id,
                )
            )
            reason = _FAILURES[result.reason]
    except (ValueError, KeyError, ProjectError):
        reason = "connection_changed"
    except Exception:
        # Neither driver errors nor reflected peer data are safe run evidence.
        reason = "sender_failed"
    connection.execute(
        "select public.action_send_finish(%s,%s,%s)",
        (send_id, "done" if reason is None else "failed", reason),
    )
    return True


def main() -> None:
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
                connection, Path(request["root"]), request["send_id"], credentials
            )
    except Exception:
        sys.stderr.write("action_send_failed\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
