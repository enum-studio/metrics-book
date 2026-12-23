from typing import Annotated

import typer

from metrics_book.commands.access import answer
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import refusing
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import remote_client
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import remote_result

app = typer.Typer(
    help="Choose delivery channels for each alert, quiet hours and daily digest."
)


@app.command("settings")
@refusing("notifications settings", codes.REMOTE_CODES)
def settings(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read your alert rules, channel overrides and delivery schedule.

    Requires your own person sign-in; service accounts are refused.
    Example: mb notifications settings --json
    """
    reply = remote_client(url).call("get_notification_settings")
    answer(
        "notifications settings",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )


@app.command("set")
@refusing("notifications set", (codes.USAGE, *codes.REMOTE_CODES))
def set_settings(
    channel: Annotated[
        list[str] | None,
        typer.Option(
            "--channel",
            help="Replace channels; repeat inbox, email or slack. Use none to clear.",
        ),
    ] = None,
    rule: Annotated[
        list[str] | None,
        typer.Option(
            "--rule",
            help=(
                "Repeat RULE=inbox,email, RULE=none or RULE=default. RULE is an alert"
                " name, question:asked, question:answered, question:verified, or"
                " work:APP/WORK for the work of an app."
            ),
        ),
    ] = None,
    quiet: Annotated[
        str | None, typer.Option(help="Quiet hours as 22:00-07:00, or off.")
    ] = None,
    timezone: Annotated[
        str | None, typer.Option(help="IANA time zone, such as Europe/Copenhagen.")
    ] = None,
    digest: Annotated[str | None, typer.Option(help="off or daily.")] = None,
    digest_hour: Annotated[
        int | None, typer.Option(help="Daily digest hour in your time zone, 0 to 23.")
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Change your own settings. Unspecified fields keep their current values.

    Disabled channels and invalid quiet hours or time zones are refused.
    Question events are rules too: question:asked (a question is sent to you),
    question:answered (a question you asked or own is answered) and
    question:verified (your question or answer is verified). Without a choice
    each follows your default channels. So does work that waits for you in an
    app, as work:purchasing/order_to_approve: `mb notifications settings` lists
    the ones you have. The work itself stays listed whatever you choose.
    --dry-run reads current settings and shows before and after without saving.

    Example: mb notifications set --rule sales_drop=email,slack --quiet 22:00-07:00
    """
    client = remote_client(url)
    current = client.call("get_notification_settings")
    if not isinstance(current.data, dict):
        raise ValueError("Notification settings response must be an object")
    body: JsonObject = {
        key: current.data[key]
        for key in (
            "timezone",
            "quiet_start",
            "quiet_end",
            "digest",
            "digest_hour",
        )
    }
    patches: dict[str, JsonValue] = {}
    for entry in rule or []:
        name, separator, selection = entry.partition("=")
        channels = selection.split(",")
        valid_channels = len(set(channels)) == len(channels) and set(channels) <= {
            "inbox",
            "email",
            "slack",
        }
        valid_selection = selection in {"default", "none"} or valid_channels
        if not name or not separator or name in patches or not valid_selection:
            raise refuse(
                codes.USAGE,
                "Invalid or repeated alert rule selection.",
                field="rule",
                value=entry,
                suggestion=(
                    "Use --rule RULE=email,slack, RULE=none or RULE=default. RULE is an"
                    " alert name, question:asked, question:answered,"
                    " question:verified or work:APP/WORK."
                ),
                exit_code=2,
            )
        if selection == "default":
            patches[name] = None
        elif selection == "none":
            patches[name] = []
        else:
            patches[name] = list(channels)
    if patches:
        body["rule_channels"] = patches
    if channel is not None:
        body["channels"] = [] if channel == ["none"] else list(channel)
    if quiet is not None:
        times = quiet.split("-")
        if quiet != "off" and len(times) != 2:
            raise refuse(
                codes.USAGE,
                "Quiet hours need two times separated by a hyphen.",
                field="quiet",
                value=quiet,
                suggestion="Use --quiet 22:00-07:00 or --quiet off.",
                exit_code=2,
            )
        body["quiet_start"], body["quiet_end"] = (
            (None, None) if quiet == "off" else times
        )
    for key, value in (
        ("timezone", timezone),
        ("digest", digest),
        ("digest_hour", digest_hour),
    ):
        if value is not None:
            body[key] = value
    if dry_run:
        saved = current.data.get("rule_channels")
        after_rules = dict(saved) if isinstance(saved, dict) else {}
        for name, selected in patches.items():
            if selected is None:
                after_rules.pop(name, None)
            else:
                after_rules[name] = selected
        answer(
            "notifications set",
            remote_result(
                {
                    "before": current.data,
                    "after": {**current.data, **body, "rule_channels": after_rules},
                    "dry_run": True,
                },
                status_code=200,
                request_id=current.request_id,
            ),
            json_output,
        )
        return
    reply = client.call("set_notification_settings", body=body)
    answer(
        "notifications set",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )
