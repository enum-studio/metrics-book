"""What `mb` asks a person for, until they answer it in their own browser."""

from time import monotonic, sleep

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import ApiClient

NOT_APPROVED = {
    "declined": "It was declined in the browser, so nothing was changed.",
    "expired": "Nobody answered it in time, so nothing was changed.",
    "gone": "The sign-in that asked for it was ended, so nothing was changed.",
}
# How long an approved send is followed, as `mb actions status --wait` does.
SEND_SECONDS = 60
# A wait lasts up to a day, so a network that is away for a while does not end it.
MOST_FAILURES = 20
PASSING = {codes.REMOTE_NETWORK, codes.REMOTE_UNAVAILABLE}


def asked(data: JsonValue) -> JsonObject | None:
    """The request, where the api asked the person instead of changing something."""
    if not isinstance(data, dict) or data.get("status") != "waiting":
        return None
    request = data.get("request")
    return request if isinstance(request, dict) else None


def answered(
    client: ApiClient, request: JsonObject, *, wait: bool, again: str
) -> JsonObject:
    """How the request stands once the person answered it, or now without `wait`.

    The link goes to stderr first, so whoever runs this can pass it on while it waits.
    `again` says how to come back to it. One that was not approved is a refusal."""
    typer.echo(
        "Nothing has changed yet. Approve or decline it in your own browser, "
        f"until {request['expires_at']}:\n{request['link']}",
        err=True,
    )
    if wait:
        typer.echo(
            "Waiting for the answer. Ctrl-C stops the wait and leaves the request "
            f"open. {again}",
            err=True,
        )
    try:
        return _followed(client, request, wait=wait)
    except RefusalError as error:
        error.details["request"] = {**request, **_state(error)}
        raise
    except KeyboardInterrupt:
        typer.echo(f"The request is still open. {again}", err=True)
        raise typer.Exit(130) from None


def _state(error: RefusalError) -> JsonObject:
    [first, *_] = error.refusals
    ended = first.code == codes.ACTIONS_NOT_APPROVED
    return {"state": str(first.value)} if ended else {}


def _followed(client: ApiClient, request: JsonObject, *, wait: bool) -> JsonObject:
    delay = 2.0
    failures = 0
    approved: float | None = None
    while True:
        try:
            found = client.call(
                "get_request", path_parameters={"id": str(request["id"])}
            ).data
        except RefusalError as error:
            failures += 1
            passes = any(each.code in PASSING for each in error.refusals)
            if not wait or not passes or failures > MOST_FAILURES:
                raise
        else:
            failures = 0
            assert isinstance(found, dict)
            state = str(found["state"])
            if state in NOT_APPROVED:
                raise refuse(
                    codes.ACTIONS_NOT_APPROVED,
                    NOT_APPROVED[state],
                    field="request",
                    value=state,
                    suggestion=(
                        "Ask for it again only when the person says so."
                        if state == "declined"
                        else "Run the command again to ask anew, without --press-id."
                    ),
                )
            stands: JsonObject = {**request, **found}
            if not wait:
                return stands
            if state == "approved":
                approved = approved or monotonic()
                moving = found.get("sent") in {"pending", "sending"}
                if not moving or monotonic() - approved >= SEND_SECONDS:
                    return stands
                delay = min(delay, 2.0)
        sleep(delay)
        delay = min(delay * 1.5, 30.0)


SENT = {
    "pending": "It is not sent yet: see `mb actions sent`.",
    "sending": "It is being sent: see `mb actions sent`.",
    "waiting": "Its handler looks again by itself: see `mb actions sent`.",
    "done": "It is done.",
    "failed": "It failed at the service: `mb actions sent` says why.",
    "unknown": "It may have gone through: check the service before doing it again.",
}


def stands_text(request: JsonObject) -> str:
    """One line on a request that was approved, or that still waits."""
    if request["state"] == "waiting":
        return "It still waits for the answer. Nothing has changed."
    return f"Approved. {SENT.get(str(request.get('sent')), '')}".rstrip()
