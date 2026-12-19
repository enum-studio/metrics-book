from typing import Annotated

import typer

from metrics_book.commands.access import answer
from metrics_book.output import codes
from metrics_book.output.result import refusing
from metrics_book.remote.client import remote_client
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.results import remote_result

app = typer.Typer(
    invoke_without_command=True, help="Read your notifications and mark them read."
)


@app.callback()
@refusing("inbox", (codes.USAGE, *codes.REMOTE_CODES))
def inbox(
    ctx: typer.Context,
    unread: Annotated[
        bool, typer.Option(help="Show only unread notifications.")
    ] = False,
    cursor: Annotated[
        str | None, typer.Option(help="Read the next page from next_cursor.")
    ] = None,
    rule: Annotated[
        str | None, typer.Option(help="Show only this rule's, by its name.")
    ] = None,
    period: Annotated[
        str | None,
        typer.Option(help="Show only the period that starts on YYYY-MM-DD."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List your inbox, 50 notifications at a time.

    The answer groups the rows of this page per alert and period under
    `messages`: each has the rule, the period, the ids of its rows and how many
    are unread. An alert whose metric or severity changed within the period has
    one message for each. A row of kind `delivery` tells an admin that an alert
    did not reach its Slack channel: the alert, the channel, a `reason` and a
    `message` in words, never a number. `uncertain` says that it may have arrived.

    An entry of `messages` has `undelivered` when your own newest email or Slack
    message of that alert did not arrive: per channel the `reason`, a `message` in
    words and `uncertain`, for one that nobody knows arrived or not.

    Examples: mb inbox --unread --json
    mb inbox --rule net_sales_down --period 2026-11-01 --json
    """
    if ctx.invoked_subcommand is not None:
        return
    query = {"unread": "true" if unread else "false"}
    for name, value in (("cursor", cursor), ("rule", rule), ("period", period)):
        if value is not None:
            query[name] = value
    reply = remote_client(url).call("list_notifications", parameters=query)
    answer(
        "inbox",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )


@app.command("read")
@refusing("inbox read", (codes.USAGE, *codes.REMOTE_CODES))
def mark_read(id: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Mark one of your notifications read with your own sign-in.

    Example: mb inbox read 00000000-0000-4000-8000-000000000001 --json
    """
    reply = remote_client(url).call("read_notification", path_parameters={"id": id})
    answer(
        "inbox read",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )


@app.command("read-all")
@refusing("inbox read-all", (codes.USAGE, *codes.REMOTE_CODES))
def mark_all_read(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Mark all your unread notifications read in one audited request.

    Example: mb inbox read-all --json
    """
    reply = remote_client(url).call("read_notifications")
    answer(
        "inbox read-all",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )
