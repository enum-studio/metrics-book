"""Start a run of the whole chain, and read the newest one
(docs/specs/2026-12-18-run-now.md)."""

import shlex
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime
from typing import Annotated
from uuid import UUID

import typer

from metrics_book.ops.jobs import job_details, retry_delay
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.authentication import credential_source, write_credential
from metrics_book.remote.client import ApiClient
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.display import cell
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption

CHAIN_CODES = (
    *codes.REMOTE_CODES,
    *codes.SHARED,
    codes.ACCESS_PERSON_REQUIRED,
    codes.OPS_CHAIN_PENDING,
    codes.OPS_CONFIRMATION_REQUIRED,
    codes.OPS_WRITE_REQUIRED,
    codes.OPS_WRITE_UNCERTAIN,
    codes.OPS_PENDING,
    codes.OPS_REQUEST_FAILED,
)
POLL_SECONDS = 10.0
OPEN = frozenset({"requested", "running", "stopped"})
WHAT = "Loads every source, rebuilds the models and publishes the reports."
MONITORING = (
    "The run planned for {time} will not start, so the missed-schedule alert may "
    "still fire although the data is fresh."
)


def register(app: typer.Typer) -> None:
    app.command("refresh")(refresh)
    app.command("refresh-status")(refresh_status)


@contextmanager
def _named(origin: str) -> Iterator[None]:
    """A refusal's own `request_id` is the HTTP request's, never the run's."""
    try:
        yield
    except RefusalError as error:
        job_details(error.details, origin)
        raise


def _read(client: ApiClient, request_id: str | None = None) -> JsonObject:
    parameters = {} if request_id is None else {"id": request_id}
    data = client.call("ops_chain", parameters=parameters).data
    assert isinstance(data, dict)
    return data


def _part(data: JsonObject, name: str) -> JsonObject:
    part = data[name]
    return part if isinstance(part, dict) else {}


def _confirmations(start: JsonObject) -> dict[str, str]:
    """What a start needs confirmed now, under the names of the API's body."""
    return {
        name: value
        for name in ("replaces", "rollback_run")
        if isinstance(value := start[name], str)
    }


def _command(confirm: dict[str, str], origin: str) -> str:
    options = {
        "replaces": "--confirm-replaces",
        "rollback_run": "--confirm-rollback",
    }
    given = [part for name in confirm for part in (options[name], confirm[name])]
    return shlex.join(["mb", "ops", "refresh", *given, "--url", origin, "--json"])


def _same(name: str, given: str | None, now: str | None) -> bool:
    if given is None or now is None or name == "rollback_run":
        return given == now
    try:
        return datetime.fromisoformat(given) == datetime.fromisoformat(now)
    except (TypeError, ValueError):
        return False


def _unconfirmed(
    given: dict[str, str], needed: dict[str, str], origin: str
) -> RefusalError | None:
    rules = {
        "replaces": "The run planned for {value} will not start: this run takes "
        "its place.",
        "rollback_run": "A rollback to run {value} is served: this run publishes "
        "over it.",
    }
    command = _command(needed, origin)
    refusals = [
        Refusal(
            codes.OPS_CONFIRMATION_REQUIRED,
            f"confirm.{name}",
            needed.get(name),
            rules[name].format(value=needed[name])
            if name in needed
            else "What was confirmed no longer applies.",
            f"Decide, then run {command}",
        )
        for name in rules
        if not _same(name, given.get(name), needed.get(name))
    ]
    return RefusalError(refusals, details={"origin": origin}) if refusals else None


def _busy(status: JsonObject, origin: str) -> RefusalError | None:
    """A start the api would refuse, before anyone confirms or approves anything."""
    request = _part(status, "request")
    if request.get("state") not in OPEN:
        return None
    inspect = f"mb ops refresh-status --id {request['id']} --url {origin} --json"
    return refuse(
        codes.OPS_CHAIN_PENDING,
        "One run is pending or running at a time, and none waits behind it. "
        + _going(request),
        field="request_id",
        value=str(request["id"]),
        suggestion=f"Its runner stopped, and it is closed in a minute or two. "
        f"Read {inspect}, then start again."
        if request["state"] == "stopped"
        else f"Follow it with {inspect}. Start another only if the data needs it.",
    )


def _going(request: JsonObject) -> str:
    return (
        f"Run {cell(request['id'])} is {cell(request['state'])}, "
        f"asked for at {cell(request['requested_at'])}."
    )


def _blocked(start: JsonObject) -> str | None:
    """Why the api would refuse any start now; an older api does not say."""
    blocked = start.get("blocked")
    if not isinstance(blocked, dict):
        return None
    return f"{cell(blocked['message'])} {cell(blocked['suggestion'])}"


def _sets_off(answer: JsonObject) -> str:
    return (
        f"Checks {cell(answer['alert_rules'])} alert rules, which can send alerts, and "
        f"starts {cell(answer['syncs'])} syncs, which send rows to outside systems."
    )


def _uncertain(error: RefusalError, origin: str) -> RefusalError | None:
    """The refusal of a start that may have landed, or None for a definite one."""
    status = error.details.get("http_status")
    if not (
        (isinstance(status, int) and (status >= 500 or 200 <= status < 300))
        or error.details.get("request_may_have_reached_server") is True
    ):
        return None
    known = error.details.get("job_request_id")
    uncertain = refuse(
        codes.OPS_WRITE_UNCERTAIN,
        "The run may have been asked for; it was not sent again.",
        field="request_id",
        value=known if isinstance(known, str) else None,
        suggestion="Read mb ops refresh-status "
        + (f"--id {known} " if isinstance(known, str) else "")
        + f"--url {origin} --json before starting another.",
    )
    uncertain.details.update(error.details)
    return uncertain


def _start(client: ApiClient, confirm: dict[str, str]) -> JsonObject:
    if credential_source(client.origin) in {"api_key", "key_pair"}:
        raise refuse(
            codes.ACCESS_PERSON_REQUIRED,
            "Starting a run requires a person's explicit write grant.",
            field="credential",
            suggestion="Unset service credentials and sign in as a person.",
        )
    login = f"mb login --scopes ops:write --url {client.origin}"
    if write_credential(client.origin) is None:
        raise refuse(
            codes.OPS_WRITE_REQUIRED,
            "Starting a run needs a person's one-hour ops:write grant; "
            "each start spends one.",
            field="scope",
            suggestion=f"Run {login}, then {_command(confirm, client.origin)}",
        )
    body: JsonObject = {"confirm": dict(confirm)} if confirm else {}
    try:
        data = client.call("ops_start_chain", body=body).data
    except RefusalError as error:
        if uncertain := _uncertain(error, client.origin):
            raise uncertain from None
        again = {
            "confirmation_required": "Something changed since the status was read. "
            f"Read mb ops refresh-status --url {client.origin} --json, decide again.",
            "ops_scope_required": f"Run {login}, then retry this definite refusal.",
        }.get(str(error.details.get("api_error")))
        if again is not None:
            error.refusals[:] = [
                replace(item, suggestion=again) for item in error.refusals
            ]
        raise
    assert isinstance(data, dict)
    return data


def _inspect(origin: str, request_id: str) -> str:
    return (
        f"Read mb ops refresh-status --id {request_id} --url {origin} --json. "
        "Do not start another."
    )


def _follow(client: ApiClient, request_id: str, seconds: int) -> JsonObject:
    """The request once it ended, or a refusal that names how to go on."""
    deadline = time.monotonic() + seconds
    delay = POLL_SECONDS
    while (left := deadline - time.monotonic()) > 0:
        time.sleep(min(delay, left))
        delay = POLL_SECONDS
        try:
            request = _part(_read(client, request_id), "request")
        except RefusalError as error:
            # A lost connection or a restarting api says nothing about the run.
            if (
                error.details.get("http_status") in {429, 502, 503, 504}
                or "request_may_have_reached_server" in error.details
            ):
                delay = max(delay, retry_delay(error.details.get("retry_after")))
                continue
            error.refusals[:] = [
                replace(item, suggestion=_inspect(client.origin, request_id))
                for item in error.refusals
            ]
            raise
        if request["state"] == "passed":
            return request
        # One that stopped may have ended in between, and is closed in a minute.
        if request["state"] in {"failed", "skipped"}:
            failed = refuse(
                codes.OPS_REQUEST_FAILED,
                f"The run ended as {request['state']}.",
                field="request_id",
                value=request_id,
                suggestion="Read the run on Data sources, or mb source list --json, "
                "and correct its failure before starting another.",
            )
            failed.details.update(data={"request": request})
            raise failed
    raise refuse(
        codes.OPS_PENDING,
        "The run has not ended within --wait.",
        field="request_id",
        value=request_id,
        suggestion=_inspect(client.origin, request_id),
    )


@refusing("ops refresh", CHAIN_CODES)
def refresh(
    confirm_replaces: Annotated[
        str | None,
        typer.Option(
            "--confirm-replaces",
            metavar="TIME",
            help="The planned run this one takes the place of.",
        ),
    ] = None,
    confirm_rollback: Annotated[
        UUID | None,
        typer.Option(
            "--confirm-rollback",
            metavar="RUN_ID",
            help="The run a served rollback went back to, to publish over.",
        ),
    ] = None,
    wait: Annotated[
        int,
        typer.Option(
            "--wait", min=0, max=14400, help="Seconds to follow the run, 0 to 14400."
        ),
    ] = 0,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
    url: UrlOption = None,
) -> None:
    """Start a run of the whole chain now: load, transform and publish.

    For a person whose role holds ops/run and ops/read, with the one-hour grant
    of mb login --scopes ops:write, which one start spends. An agent runs it only
    when a person tells it to. A run checks alert rules and starts the syncs that
    follow a publish; the answer counts both.

    It first reads what a start needs confirmed: a planned run it takes the place
    of, or a served rollback it publishes over. Each is refused with the exact
    command that confirms it, and spends no grant. One run is pending or running
    at a time. An uncertain start is never sent again: read mb ops refresh-status.
    The schedule does not change; it stays in git.

    Example: mb ops refresh --json
    """
    client = ApiClient(resolve_origin(url))
    origin = client.origin
    with _named(origin):
        given = {
            name: str(value)
            for name, value in (
                ("replaces", confirm_replaces),
                ("rollback_run", confirm_rollback),
            )
            if value is not None
        }
        status = _read(client)
        start = _part(status, "start")
        needed = _confirmations(start)
        if dry_run:
            going = _busy(status, origin) is not None
            reason = _going(_part(status, "request")) if going else _blocked(start)
            if (
                given
                and reason is None
                and (error := _unconfirmed(given, needed, origin))
            ):
                raise error
            command = _command(needed, origin) if reason is None else None
            body = {"confirm": needed} if needed else {}
            emit(
                "ops refresh",
                Result(
                    details={
                        "origin": origin,
                        "dry_run": True,
                        "authorization_checked": False,
                        "would_send": body,
                        "start": start,
                        "request": status["request"],
                        "start_command": command,
                    }
                ),
                json_output=json_output,
                text="\n".join(
                    [
                        WHAT,
                        _sets_off(start),
                        *(
                            f"Confirms {name}: {value}"
                            for name, value in _confirmations(start).items()
                        ),
                        f"Sends nothing now. {reason or f'To start it: {command}'}",
                    ]
                ),
            )
        if error := _busy(status, origin) or _unconfirmed(given, needed, origin):
            raise error
        started = _start(client, needed)
        request_id = started["request_id"]
        assert isinstance(request_id, str)
        replaces = started["replaces"]
        note = MONITORING.format(time=replaces) if isinstance(replaces, str) else None
        details: dict[str, object] = {"origin": origin, "data": started}
        if note:
            details["note"] = note
        lines = [f"Run requested: {cell(request_id)}.", _sets_off(started)]
        if note:
            lines.append(note)
        if wait:
            typer.echo("\n".join(lines), err=True)
            try:
                details["request"] = _follow(client, request_id, wait)
            except RefusalError as error:
                error.details.update(
                    {**details, **error.details, "job_request_id": request_id}
                )
                raise
            lines = [f"Run {cell(request_id)} passed."]
        else:
            lines.append(f"Follow it: mb ops refresh-status --id {request_id}")
        emit(
            "ops refresh",
            Result(details=details),
            json_output=json_output,
            text="\n".join(lines),
        )


@refusing("ops refresh-status", CHAIN_CODES)
def refresh_status(
    id: Annotated[
        UUID | None,
        typer.Option("--id", help="One request's id, to trace an uncertain start."),
    ] = None,
    json_output: JsonOption = False,
    url: UrlOption = None,
) -> None:
    """Read the newest run of the whole chain, and what a start would need now.

    Where a start would be refused, `start.blocked` says why and what to do.

    The state is requested, running, stopped (its runner died, and a new run can
    start shortly), passed, failed or skipped. Requires ops/read; starts nothing.

    Example: mb ops refresh-status --json
    """
    client = ApiClient(resolve_origin(url))
    with _named(client.origin):
        data = _read(client, None if id is None else str(id))
    request, start = _part(data, "request"), _part(data, "start")
    lines = (
        [
            f"Run {cell(request['id'])}: {cell(request['state'])}",
            f"Requested {cell(request['requested_at'])}, started "
            f"{cell(request['started_at'])}, finished {cell(request['finished_at'])}",
        ]
        if request
        else ["No run of the whole chain was asked for yet."]
    )
    if request.get("state") not in OPEN:
        command = _command(_confirmations(start), client.origin)
        lines += [
            _blocked(start) or f"To start one: {command}",
            _sets_off(start),
        ]
    emit(
        "ops refresh-status",
        Result(details={"origin": client.origin, "data": data}),
        json_output=json_output,
        text="\n".join(lines),
    )
