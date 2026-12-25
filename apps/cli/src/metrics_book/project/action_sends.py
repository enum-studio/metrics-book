"""How one queued send of an action is held to the project's files, what an app is sent,
and what its answer means.

The isolated sender and `mb apps try --queued` both decide through these functions, so
a press ends the same way on a developer's machine as on a deployed stack. Nothing here
opens a socket or a database."""

import hashlib
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from metrics_book.handlers.host import is_refusal
from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import (
    ActionCallRefusedError,
    DeclaredAction,
    load_declared_action,
)
from metrics_book.project.app_operations import BODY_BYTES, AppOperation
from metrics_book.project.apps import bare_origin
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    Verdict,
    connection_origins_in_use,
)
from metrics_book.project.connection_origins import bound_digest

# What the id of a guest of an open demo begins with (apps/api/src/auth/app-token.ts).
GUEST_PREFIX: Final = "guest:"

# Each way one exchange can end, and the reason the database keeps for it.
FAILURES: Final[Mapping[str, str | None]] = {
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


@dataclass(frozen=True)
class Bound:
    """What the project's files say of a queued send."""

    # None where the action's file is gone or cannot be read.
    declared: DeclaredAction | None
    # The one operation it calls. None for a handler, and where it is not declared.
    operation: ConnectionOperation | None
    # What the files bind the send to: the operation, or the handler.
    digest: str | None
    # False where the action may not call what the send names.
    allowed: bool


def bind(
    root: Path,
    action: str,
    connection: str,
    operation: str,
    environ: Mapping[str, str] | None = None,
) -> Bound:
    """`environ` stands in for the process's own, for an app's address."""
    declared: DeclaredAction | None = None
    descriptor: ConnectionOperation | None = None
    digest: str | None = None
    allowed = True
    try:
        declared = load_declared_action(root, action)
        if declared.handler is None:
            descriptor = declared.operation(connection, operation, environ)
            digest = descriptor.digest
        else:
            allowed = (connection, operation) == (
                declared.connections[0],
                declared.handler.name,
            )
            digest = declared.digest
        # An app's send is bound to its app alone.
        if declared.app is None and digest is not None:
            digest = bound_digest(
                digest,
                declared.connections,
                connection_origins_in_use(root, declared.connection_environ),
            )
    except ActionCallRefusedError:
        allowed = False
    except (ValueError, OSError, ProjectError):
        digest = None
    return Bound(declared, descriptor, digest, allowed)


def withheld(
    bound: Bound,
    *,
    operation_digest: object,
    entity_key: str | None,
    body: bytes,
    body_digest: str,
) -> str | None:
    """Why a send that was taken is not sent, or None where it may go."""
    if not bound.allowed:
        return "request_refused"
    if (
        bound.declared is None
        or bound.digest is None
        or bound.digest != operation_digest
    ):
        return "connection_changed"
    if bound.declared.from_nothing == bool(entity_key):
        # A row where the action takes none, or none where it needs one.
        return "request_refused"
    if hashlib.sha256(body).hexdigest() != body_digest or len(body) > BODY_BYTES:
        return "request_refused"
    return None


class NoEnvelopeError(Exception):
    """An app is not sent this. Nothing left."""


def app_body(
    operation: AppOperation,
    environ: Mapping[str, str],
    *,
    send_id: str,
    kind: str,
    person: str,
    assigned: object,
    key: str | None,
    fields: str,
) -> bytes:
    """What an app is sent in place of the stored body, which the database made and
    `withheld` checked. The asker's assigned values are those that the take just held
    the person to. `environ` says where the stack is, as PUBLIC_BASE_URL."""
    # Only a person runs one, or a guest of an open demo, and only on an object with a
    # key. The database takes an anonymous send from a guest alone.
    guest = kind == "anonymous" and person.startswith(GUEST_PREFIX)
    if not (kind == "person" or guest) or not key:
        raise NoEnvelopeError
    stack = bare_origin(environ["PUBLIC_BASE_URL"])
    if stack is None:
        raise ValueError("action_public_base_url")
    body = operation.envelope(
        stack=stack,
        send_id=send_id,
        person=person,
        assigned=assigned if isinstance(assigned, dict) and not guest else {},
        key=key,
        fields=fields,
        guest=guest,
    )
    if len(body) > BODY_BYTES:
        raise NoEnvelopeError
    return body


def judged(
    operation: ConnectionOperation,
    *,
    reason: str,
    status: int | None,
    began: bool,
    answer: bytes | None,
    reads_only: bool,
) -> tuple[str | None, Verdict]:
    """The reason the database keeps, None for done, and what a 2xx says of itself.
    `sender_failed` is how it is written that nobody can tell."""
    kept = FAILURES[reason]
    if kept is not None and began and not reads_only:
        # The service had the request, and only a refusal says that it did
        # nothing. After a 408, a 5xx, a redirect or an answer that is lost, too
        # large or not readable, a repeat could write twice. The action says
        # whether it only reads. A GET does not: an update may call one.
        kept = "destination_refused" if is_refusal(status) else "sender_failed"
    said: Verdict = "taken"
    if kept is None:
        said = operation.verdict(answer)
    if said == "refused":
        # A refusal inside a 2xx, where the connection says it would stand.
        kept = "destination_refused"
    elif said == "unclear":
        kept = "answer_refused" if reads_only else "sender_failed"
    return kept, said
