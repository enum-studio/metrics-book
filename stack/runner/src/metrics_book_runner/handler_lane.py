"""Make the calls a handler asks for, in the sender, which holds the secrets.

The handler runs as another user behind a pipe (`identity.start_handler`). It learns a
status and a text, with every credential of the run taken out. This process learns
nothing it obeys: each call goes through the deployed files again, right before it.
"""

import asyncio
import time
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Any

from metrics_book.handlers.host import (
    FIRST_RUN,
    CallUnansweredError,
    Earlier,
    HandlerCall,
    HandlerEnding,
    Reason,
    Reply,
    Waiting,
    run_handler,
)
from metrics_book.handlers.protocol import Channel
from metrics_book.project.action_kinds import DeclaredAction
from metrics_book.project.action_result import MAX_HANDLER_ANSWER_BYTES, read_values
from metrics_book.secrets.redact import written_redactor
from metrics_book_runner.answer_text import without_credentials
from metrics_book_runner.credential_forms import answer_forms
from metrics_book_runner.sync_sender import SyncSender

# A service's answer to one call, as JSON or text.
ANSWER_BYTES = MAX_HANDLER_ANSWER_BYTES

_REASONS: dict[str, Reason] = {
    "invalid": "request_refused",
    "address": "destination_refused",
    "network": "destination_unavailable",
    "timeout": "destination_unavailable",
    "too_large": "response_too_large",
    "redirect": "destination_refused",
    "token_refused": "token_refused",
    "token_changes": "token_changes",
}


class _Known:
    """Every credential the run has sent, in each form an answer may hold it."""

    def __init__(self) -> None:
        self._values: set[str] = set()
        self.forms: list[str] = []

    def add(self, values: tuple[str, ...]) -> None:
        for value in values:
            if value not in self._values:
                self._values.add(value)
                self.forms += answer_forms(value)


def deliver_handler(
    channel: Channel,
    declared: DeclaredAction,
    *,
    send_id: str,
    action: Mapping[str, Any],
    credentials: Mapping[str, str],
    stepped: Callable[[int], object],
    waited: Callable[[Waiting, int], bool],
    earlier: Earlier = FIRST_RUN,
    ran_ms: int = 0,
) -> HandlerEnding:
    """Raises KeyError or ValueError before anything is sent, where a connection's
    secret is missing: a run must not find that out between two calls. `stepped` keeps
    each step the handler names, before its next call is made. `waited` keeps what it
    leaves for its next run, with how long all of them have worked. `earlier` and
    `ran_ms` are what the runs before this one used of the action's limits."""
    started = time.monotonic()
    deadline = started + declared.limits.timeout_seconds - ran_ms / 1000
    operations = [declared.operation(*pair) for pair in declared.uses]
    secrets = {
        each.connection: {name: credentials[name] for name in each.secret_names}
        for each in operations
    }
    if not all(value for held in secrets.values() for value in held.values()):
        raise ValueError("action_credential_missing")
    known = _Known()
    for held in secrets.values():
        known.add(tuple(held.values()))
    tokens: dict[str, str] = {}
    # Goes on counting over every run, so no two calls of a send share an id.
    made = earlier.spent

    def once(call: HandlerCall, until: float) -> Reply:
        nonlocal made
        made += 1
        answers: list[tuple[bytes, tuple[str, ...]]] = []
        sent = asyncio.run(
            SyncSender(call.operation, call.operation.origin).send(
                "",
                call.body,
                "",
                fields=call.path,
                secrets=secrets[call.operation.connection],
                # Its own for each call: a service that knows a request by this id
                # would take a second one for the first, sent again.
                send_id=f"{send_id}-{made}",
                deadline=until,
                answered=lambda *answer: answers.append(answer),
                query=call.query,
                content_type=call.content_type,
                send_seconds=declared.limits.call_seconds,
                request_bytes=declared.limits.request_bytes,
                response_bytes=ANSWER_BYTES,
                any_status=True,
                tokens=tokens,
            )
        )
        if sent.reason != "ok" or sent.status is None:
            raise CallUnansweredError(
                _REASONS.get(sent.reason, "sender_failed"), began=sent.began
            )
        [(body, carried)] = answers
        known.add(carried)
        return Reply(
            sent.status, without_credentials(body, written_redactor(known.forms))
        )

    def send(call: HandlerCall, until: float) -> Reply:
        connection = call.operation.connection
        held = connection in tokens
        reply = once(call, until)
        if reply.status == 401:
            tokens.pop(connection, None)
        # A token kept from an earlier call may have run out. Only a call that reads
        # is made again, and only within the action's calls; for one that writes, the
        # handler decides.
        if (
            reply.status == 401
            and held
            and call.operation.reads
            and made < declared.limits.calls
        ):
            return replace(once(call, until), attempts=2)
        return reply

    def clean(text: str) -> str:
        # The forms grow as the run goes, so they are read when the words are.
        return written_redactor(known.forms)(text)

    def again(asked: Waiting) -> bool:
        now_ms = ran_ms + round((time.monotonic() - started) * 1000)
        return waited(asked, min(now_ms, declared.limits.timeout_seconds * 1000))

    return run_handler(
        channel,
        declared,
        action,
        send=send,
        finish=lambda values: read_values(
            declared.result,
            values,
            {each.origin for each in operations},
            known.forms,
        ),
        deadline=deadline,
        clean=clean,
        stepped=stepped,
        earlier=earlier,
        waited=again,
    )
