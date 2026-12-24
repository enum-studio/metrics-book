"""mb apps try <app> --queued: the sends a press queued on this checkout's development
stack, delivered to the app that runs on this machine
(docs/specs/2026-12-23-apps-and-their-contracts.md, D15).

The stack's sender sends to public https addresses alone, so it never delivers these.
What a send must pass, what is signed and what an answer means are the sender's own
functions (metrics_book.project.action_sends), and the database lets a send go through
the function the sender calls. Nothing here writes a row in any other way.

The database has no login for the sender on a development stack, and Postgres has no
port on the host. So each step is one psql in the postgres container of this checkout,
on the local Docker engine. It opens as the container's operator, gives that up for
`sync_grant_consumer` before anything else, and stops unless it holds that role's rights
and no more. The statements are fixed. Values travel as one base64 text on stdin."""

import base64
import json
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Final

from metrics_book.app_backends.try_operation import (
    Address,
    Exchange,
    Signed,
    exchange,
    shown,
    sign,
)
from metrics_book.dev import DevError
from metrics_book.dev.process import Executor
from metrics_book.dev.stack import existing_stack, local_docker_environment
from metrics_book.dev.workspace import Workspace
from metrics_book.handlers.host import CallRecord
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import ProjectError
from metrics_book.project.action_result import MAX_ANSWER_BYTES
from metrics_book.project.action_sends import (
    Bound,
    NoEnvelopeError,
    app_body,
    bind,
    judged,
    withheld,
)
from metrics_book.project.app_operations import AppOperation
from metrics_book.project.app_origins import development_stack

_COMMAND_SECONDS = 30.0
# How long a send may wait for the api to answer for it again, which takes a moment.
_RELEASE_SECONDS = 10.0
_POLL_SECONDS = 1.0
# How often in a row a watch asks what waits before it gives up.
_POLL_TRIES = 4

# The role is the deployed sender's, held to what sync_startup.py asks of its login.
SESSION: Final = r"""
set session authorization sync_grant_consumer;
set statement_timeout = '1500ms';
set lock_timeout = '500ms';
do $$ begin
  if session_user <> 'sync_grant_consumer' or current_user <> 'sync_grant_consumer'
    or not exists(select from pg_catalog.pg_roles r where r.rolname = current_user
      and not r.rolsuper and not r.rolcreatedb and not r.rolcreaterole
      and not r.rolreplication and not r.rolbypassrls
      and not exists(select from pg_catalog.pg_auth_members m where m.member = r.oid))
  then
    raise insufficient_privilege;
  end if;
end $$;
"""
WAITING: Final = """
do $$ begin perform public.action_send_recover(); end $$;
select coalesce(json_agg(json_build_object(
    'id', id, 'action', action, 'connection', connection, 'operation', operation)
    order by requested_at, id), '[]')
  from public.action_send_pending;
"""
ASK: Final = """
do $$ begin perform public.action_send_next(); end $$;
"""
READ: Final = """
with given as (
  select convert_from(decode(:'request', 'base64'), 'UTF8')::jsonb as g)
select json_build_object(
    'body', s.body, 'body_digest', s.body_digest, 'entity_key', s.entity_key,
    'fields', s.fields::text, 'operation_digest', s.operation_digest,
    'requested_by', s.requested_by, 'requested_by_kind', s.requested_by_kind)
  from given join public.action_send_pending s on s.id = (g->>'id')::uuid;
"""
TAKE: Final = """
with given as (
  select convert_from(decode(:'request', 'base64'), 'UTF8')::jsonb as g)
select json_build_object('id', t.id, 'assigned', t.requested_attributes)
  from given, lateral public.action_send_take((g->>'id')::uuid, g->>'connection',
    g->>'operation', g->>'body_digest', g->>'operation_digest') t;
"""
FINISH: Final = """
with given as (
  select convert_from(decode(:'request', 'base64'), 'UTF8')::jsonb as g)
select 1 from given, lateral public.action_send_finish((g->>'id')::uuid,
  g->>'status', g->>'reason');
"""
FINISH_RECORDED: Final = """
with given as (
  select convert_from(decode(:'request', 'base64'), 'UTF8')::jsonb as g)
select 1 from given, lateral public.action_send_finish((g->>'id')::uuid,
  g->>'status', g->>'reason', null::jsonb, g->'run');
"""
PSQL: Final = (
    "psql",
    "--host=/var/run/postgresql",
    "--username=postgres",
    "--dbname=metrics_book",
    "--no-psqlrc",
    "--no-password",
    "--quiet",
    "--tuples-only",
    "--no-align",
    "--set=ON_ERROR_STOP=1",
)


def script(statement: str, request: Mapping[str, object] | None = None) -> str:
    """One fixed statement as psql reads it. The base64 text holds no quote and no
    backslash, so no value can end it."""
    given = base64.b64encode(json.dumps(request or {}).encode()).decode()
    return f"\\set request '{given}'\n{SESSION}{statement}"


class Queue:
    """The sender's part of the database, one fixed statement at a time. `psql` runs a
    script and gives back what it printed."""

    def __init__(self, psql: Callable[[str], str]) -> None:
        self._psql = psql

    def _ask(self, statement: str, request: Mapping[str, object] | None = None) -> Any:
        printed = self._psql(script(statement, request)).strip()
        return json.loads(printed) if printed else None

    def waiting(self) -> list[dict[str, str]]:
        """Every send that waits. What broke off in between ends here first, as nobody
        can tell, and is never sent again."""
        found: list[dict[str, str]] = self._ask(WAITING)
        return found

    def ask(self) -> None:
        """Has the api answer again for the sends that need it."""
        self._ask(ASK)

    def read(self, send_id: str) -> dict[str, Any] | None:
        found: dict[str, Any] | None = self._ask(READ, {"id": send_id})
        return found

    def take(self, request: Mapping[str, object]) -> dict[str, Any] | None:
        """The send, once and for this caller alone, or None where the database ended
        it or holds it."""
        taken: dict[str, Any] | None = self._ask(TAKE, request)
        return taken if taken is not None and taken["id"] is not None else None

    def finish(
        self, send_id: str, reason: str | None, run: Mapping[str, object] | None
    ) -> None:
        request = {
            "id": send_id,
            "status": "done" if reason is None else "failed",
            "reason": reason,
            "run": run,
        }
        self._ask(FINISH if run is None else FINISH_RECORDED, request)


@dataclass(frozen=True)
class LocalStack:
    # Where the stack says it is, which is what a send names.
    url: str
    queue: Queue


@dataclass(frozen=True)
class MarkedStack:
    """This checkout's running development stack, as its own containers say it."""

    url: str
    # APP_ORIGINS as the stack was started with it.
    app_origins: str
    # docker compose of the stack, with what it printed.
    capture: Callable[..., str]


def marked_stack(
    workspace: Workspace,
    executor: Executor,
    *,
    not_local: str = codes.APPS_TRY_NOT_LOCAL,
    unanswered: str = "Read mb dev logs postgres. A send that was already taken "
    "ends as nobody can tell, and is not sent again.",
    stopped: str = "Start it with mb dev up, and press again.",
) -> MarkedStack:
    """This checkout's running development stack on the local Docker engine. Anything
    else is refused: another engine, a stopped stack, one without mb dev up's mark."""
    docker = local_docker_environment(workspace.project.root, executor)
    try:
        started = existing_stack(workspace, executor)
    except DevError as error:
        raise refuse(
            codes.DEV_REFUSED,
            str(error),
            field=error.field or "stack",
            suggestion=error.suggestion or "Start it with mb dev up.",
        ) from error
    environment = {**started.environment(), **docker}

    def capture(*arguments: str, stdin: str | None = None) -> str:
        try:
            return executor.capture(
                started.compose(*arguments),
                started.root,
                environment,
                timeout=_COMMAND_SECONDS,
                stdin=stdin,
            )
        except DevError:
            # Never the command's own words: they could repeat a value.
            raise refuse(
                codes.DEV_REFUSED,
                "The development stack did not answer.",
                field="stack",
                suggestion=unanswered,
            ) from None

    running = capture("ps", "--status", "running", "--services").split()
    if not {"postgres", "jobs", "api"} <= set(running):
        raise refuse(
            codes.DEV_STACK_STOPPED,
            "this checkout's development stack is not running",
            field="stack",
            value="stopped",
            suggestion=stopped,
        )
    # Asked of the container and not of this process: only the overlay of mb dev up
    # sets the mark, and a deployed stack may have a loopback address too.
    said = capture(
        "exec",
        "--no-TTY",
        "jobs",
        "sh",
        "-c",
        'printf "%s\\n%s\\n%s" "$MB_DEV_STACK" "$PUBLIC_BASE_URL" "$APP_ORIGINS"',
    ).split("\n")
    mark, url, origins = (*said, "", "")[:3]
    if mark != "1" or not development_stack(url.strip()):
        raise refuse(
            not_local,
            "the running stack is not marked as a development stack on this machine",
            field="stack",
            suggestion="Start it with mb dev up, which marks it.",
        )
    return MarkedStack(url.strip(), origins.strip(), capture)


def local_stack(workspace: Workspace, executor: Executor) -> LocalStack:
    """The queue of this checkout's running development stack. Anything else is
    refused before the database is reached."""
    stack = marked_stack(workspace, executor)
    return LocalStack(
        stack.url,
        Queue(
            lambda text: stack.capture(
                "exec", "--no-TTY", "--user", "postgres", "postgres", *PSQL, stdin=text
            )
        ),
    )


# What came of a send, by the reason the database keeps. Any other: nothing left.
_OUTCOMES: Final = {
    None: "done",
    "destination_refused": "refused",
    "sender_failed": "unknown",
    "destination_unavailable": "not_reached",
}


@dataclass(frozen=True)
class Round:
    """`held`: the api has not answered for it again. `left`: it goes elsewhere."""

    ended: tuple[dict[str, Any], ...]
    held: tuple[dict[str, str], ...]
    left: tuple[dict[str, str], ...]


@dataclass(frozen=True)
class Delivery:
    """The sends of one app, to where it runs on this machine."""

    root: Path
    app: str
    address: Address
    signing_key: str
    stack: LocalStack

    def _bound(self, send: Mapping[str, str]) -> Bound | None:
        """What the files say of a send to this app, or None for any other's."""
        if send["connection"] != self.app:
            return None
        # The environment may name addresses for another deployment.
        bound = bind(self.root, send["action"], self.app, send["operation"], {})
        if bound.declared is not None and bound.declared.app != self.app:
            return None
        return bound

    def round(self, waiting: Callable[[], list[dict[str, str]]] | None = None) -> Round:
        """`waiting` stands in for the queue's own poll of what waits."""
        queue = self.stack.queue
        waiting = waiting or queue.waiting
        ended: list[dict[str, Any]] = []
        left: list[dict[str, str]] = []
        untaken: list[dict[str, str]] = []
        for send in waiting():
            bound = self._bound(send)
            if bound is None:
                left.append(send)
            elif (outcome := self._deliver(send, bound)) is not None:
                ended.append(outcome)
            else:
                untaken.append(send)
        held: list[dict[str, str]] = []
        if untaken:
            still = {send["id"] for send in waiting()}
            held = [send for send in untaken if send["id"] in still]
            # The database says why to whoever reads Sent, not to the sender's role.
            ended += [
                {**_named(send), "outcome": "not_sent", "reason": None}
                for send in untaken
                if send["id"] not in still
            ]
            if held:
                queue.ask()
        return Round(tuple(ended), tuple(held), tuple(left))

    def _deliver(self, send: Mapping[str, str], bound: Bound) -> dict[str, Any] | None:
        """What came of it, or None where the database did not let it go."""
        queue, send_id = self.stack.queue, send["id"]
        row = queue.read(send_id)
        if row is None:
            return None
        taken = queue.take(
            {
                "id": send_id,
                "connection": self.app,
                "operation": send["operation"],
                "body_digest": row["body_digest"],
                "operation_digest": row["operation_digest"],
            }
        )
        if taken is None:
            return None
        # From here it is this command's to end, and nothing sends it a second time. A
        # run that stops before the finish below is through, by Ctrl-C too, can leave
        # the send as sending, delivered or not. Recovery then ends it as nobody can
        # tell, without the mark that it was delivered here.
        reason: str | None = "sender_failed"
        made: Exchange | None = None
        request: Signed | None = None
        try:
            reason, request, made = self._post(send_id, row, taken["assigned"], bound)
        except NoEnvelopeError:
            reason = "request_refused"
        except (ValueError, KeyError, ProjectError):
            reason = "connection_changed"
        except Exception:
            # Its text could hold what was sent.
            reason = "sender_failed"
        except BaseException:
            queue.finish(send_id, "sender_failed", None)
            raise
        run = None
        if made is not None:
            call = CallRecord(
                f"{self.app}.{send['operation']}",
                made.status,
                made.elapsed_ms,
                write=True,
                started=made.began,
                # Else Sent reads a 2xx as a part that was done.
                unclear=reason == "sender_failed"
                and made.status is not None
                and 200 <= made.status < 300,
            )
            # Beside the call and not the run, so everyone's list has it too.
            run = {"calls": [{**vars(call), "local": True}]}
        elif reason == "request_refused":
            run = {"calls": []}
        queue.finish(send_id, reason, run)
        return {
            **_named(send),
            "object": row["entity_key"],
            "outcome": _OUTCOMES.get(reason, "not_sent"),
            "reason": reason,
            "status": None if made is None else made.status,
            "answer": None
            if made is None or request is None or made.status is None
            else shown(made.body, self.signing_key, [request]),
        }

    def _post(
        self, send_id: str, row: Mapping[str, Any], assigned: object, bound: Bound
    ) -> tuple[str | None, Signed | None, Exchange | None]:
        held_back = withheld(
            bound,
            operation_digest=row["operation_digest"],
            entity_key=row["entity_key"],
            body=row["body"].encode(),
            body_digest=row["body_digest"],
        )
        if held_back is not None or not isinstance(bound.operation, AppOperation):
            return held_back or "connection_changed", None, None
        operation = replace(bound.operation, origin=self.address.origin)
        body = app_body(
            operation,
            {"PUBLIC_BASE_URL": self.stack.url},
            send_id=send_id,
            kind=row["requested_by_kind"],
            person=row["requested_by"],
            assigned=assigned,
            key=row["entity_key"],
            fields=row["fields"],
        )
        try:
            request = sign(
                operation,
                self.signing_key,
                body,
                key=row["entity_key"],
                fields=json.loads(row["fields"]),
                send_id=send_id,
                timestamp=int(time.time()),
            )
        except (ValueError, KeyError):
            # As the sender has a request that it cannot make.
            return "request_refused", None, None
        made = exchange(self.address, request, answer_bytes=MAX_ANSWER_BYTES)
        reason, _ = judged(
            operation,
            reason=made.reason,
            status=made.status,
            began=made.began,
            answer=made.body,
            reads_only=False,
        )
        return reason, request, made

    def once(self) -> Round:
        """Everything that waits now, and a moment for what the api must answer."""
        ended: list[dict[str, Any]] = []
        until = time.monotonic() + _RELEASE_SECONDS
        while True:
            made = self.round()
            ended += made.ended
            if not made.held or time.monotonic() > until:
                return Round(tuple(ended), made.held, made.left)
            time.sleep(_POLL_SECONDS)

    def _polled(self, say: Callable[[str], None]) -> list[dict[str, str]]:
        """What waits, for a watch. Asking again is safe, so a few failures in a row
        are borne. A take and a finish are never tried again."""
        for failed in range(1, _POLL_TRIES):
            try:
                return self.stack.queue.waiting()
            except RefusalError as error:
                say(f"{error.message} Asking again ({failed} of {_POLL_TRIES - 1}).")
                time.sleep(_POLL_SECONDS)
        return self.stack.queue.waiting()

    def watch(self, say: Callable[[str], None]) -> Iterator[dict[str, Any]]:
        """Each send as it ends, until stopped. One that goes elsewhere is told once.
        `say` takes what is no send."""
        told: set[str] = set()
        while True:
            made = self.round(lambda: self._polled(say))
            yield from made.ended
            for send in made.left:
                if send["id"] not in told:
                    told.add(send["id"])
                    yield elsewhere(send)
            time.sleep(_POLL_SECONDS)


def _named(send: Mapping[str, str]) -> dict[str, str]:
    return {name: send[name] for name in ("id", "action", "operation")}


def elsewhere(send: Mapping[str, str]) -> dict[str, Any]:
    """A send this command never delivers, as it says so."""
    return {**_named(send), "to": send["connection"], "outcome": "left_waiting"}


def lines(sends: Sequence[Mapping[str, Any]]) -> list[str]:
    said = {
        "done": "done",
        "refused": "refused by the app",
        "unknown": "nobody can tell whether it went through, so look before you repeat",
        "not_reached": "the app was not reached, and nothing was changed",
        "not_sent": "ended without being sent; Sent says why",
        "waiting": "still waits for the api to answer for it again",
    }
    return [
        f"{each['id']}  {each['action']}: "
        + (
            f"left waiting, since it goes to {each['to']} and not to this app"
            if each["outcome"] == "left_waiting"
            else said[each["outcome"]]
        )
        + (f" ({each['status']})" if each.get("status") else "")
        for each in sends
    ]
