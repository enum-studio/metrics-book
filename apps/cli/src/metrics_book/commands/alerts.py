import math
import re
from typing import Annotated, NoReturn

import typer

from metrics_book.commands.access import answer
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.access import proposed
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import operation_path, validate_request
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import remote_result

TEAM_CODES = (*codes.REMOTE_CODES, *codes.TEAM_ALERT_CODES)

app = typer.Typer(
    help="List personal, team and project alerts. Create personal alerts; "
    "appointed team alert editors use set --team to change team alerts. "
    "Reset an alert to check it again now and tell its people again. "
    "Members can mute team alerts for themselves. Project alerts change in git."
)


@app.command("test")
@refusing("alerts test", (codes.USAGE, *codes.REMOTE_CODES))
def test_alert(
    rule: str,
    as_email: Annotated[
        str | None,
        typer.Option("--as", help="Show the preview for this recipient's email."),
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Evaluate now through the API as each recipient. Requires admin permission.

    --dry-run is required. Only audit rows are written. Withheld notifications
    omit the number, change and group values. The failures count reports refused
    evaluations, which cannot be treated as quiet rules. Channels says for each
    Slack channel the rule names whether it would get the alert, or why it gets
    nothing: dataset_closed, row_rule, policy_tag, too_many_groups or
    unavailable. It is empty with --as.

    Example: mb alerts test net_sales_down --dry-run --json
    """
    if not dry_run:
        raise refuse(
            codes.USAGE,
            "Alert tests require --dry-run.",
            field="dry_run",
            value=False,
            suggestion="Add --dry-run.",
            exit_code=2,
        )
    body: JsonObject = {"dry_run": True}
    if as_email is not None:
        body["as"] = as_email
    reply = remote_client(url).call(
        "test_alert", path_parameters={"rule": rule}, body=body
    )
    answer(
        "alerts test",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )


@app.command("recipients")
@refusing("alerts recipients", (codes.USAGE, *codes.REMOTE_CODES))
def list_recipients(
    cursor: Annotated[
        str | None, typer.Option(help="Continue from next_cursor.")
    ] = None,
    email: Annotated[
        str | None,
        typer.Option(help="Find one person by their whole email address."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List active people for shared alerts, by name.

    An admin gets email addresses instead. A person who signed in without a name
    has a null name: find their ID with --email and their whole address. The
    list is empty when nobody with access has that address.

    Example: mb alerts recipients --json
    One person: mb alerts recipients --email mia@example.com --json
    """
    if email is not None and cursor is not None:
        usage("email", "Give either --email or --cursor, not both.")
    client = remote_client(url)
    if email is not None:
        reply = client.call("find_alert_recipient", body={"email": email})
    else:
        reply = client.call(
            "list_alert_recipients", parameters={"cursor": cursor} if cursor else {}
        )
    answer(
        "alerts recipients",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )


@app.command("list")
@refusing("alerts list", TEAM_CODES)
def list_alerts(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List personal, team and project rules with edit and mute status.

    A project rule that names Slack channels has `slack_channels`: for each the
    `state` of its newest message (sent, waiting, limited, not_sent or
    not_confirmed), a `message` in words and `at`. `limited` was held back by the
    alert's own message limit. Without the number itself, so a quiet channel is
    never taken for a quiet metric.

    Example: mb alerts list --json
    """
    client = remote_client(url)
    reply = client.call("list_personal_alerts")
    settings = client.call("get_notification_settings")
    assert isinstance(reply.data, dict) and isinstance(settings.data, dict)
    alerts: list[JsonValue] = []
    for key, scope in (("alerts", "personal"), ("team_alerts", "team")):
        rows = reply.data[key]
        assert isinstance(rows, list)
        for row in rows:
            assert isinstance(row, dict)
            entry: JsonObject = dict(row)
            entry["scope"] = scope
            if scope == "personal":
                entry.update(team=None, can_edit=True, muted=False)
            alerts.append(entry)
    rules = settings.data["rules"]
    assert isinstance(rules, list)
    for rule in rules:
        assert isinstance(rule, dict)
        if rule.get("source") not in ("personal", "team"):
            alerts.append(
                {
                    **rule,
                    "scope": "project",
                    "team": None,
                    "can_edit": False,
                    "muted": False,
                }
            )
    result = remote_result(
        {"alerts": alerts, "teams": reply.data["teams"]},
        status_code=reply.status_code,
        request_id=reply.request_id,
    )
    groups: dict[str, list[str]] = {"Yours": []}
    for row in alerts:
        assert isinstance(row, dict)
        group = (
            team_heading(str(row["team"]))
            if row["scope"] == "team"
            else "From the project"
            if row["scope"] == "project"
            else "Yours"
        )
        groups.setdefault(group, []).append(alert_line(row))
    groups.setdefault("From the project", [])
    text = "\n\n".join("\n".join([title, *rows]) for title, rows in groups.items())
    emit("alerts list", result, json_output=json_output, text=text)


def team_heading(role: str) -> str:
    words = role.replace("_", " ").replace("-", " ")
    return f"{words[:1].upper()}{words[1:]} team"


def describe_condition(when: JsonValue) -> str:
    if not isinstance(when, dict):
        return ""
    if "outside" in when:
        return "outside expected range"
    if "above" in when:
        high = f" and at most {when['at_most']}" if "at_most" in when else ""
        return f"above {when['above']}{high}"
    if "below" in when:
        low = f" and at least {when['at_least']}" if "at_least" in when else ""
        return f"below {when['below']}{low}"
    if "change" in when:
        return f"change {when['change']} vs {when.get('against', 'prior_period')}"
    return ""


FILTER_HELP = (
    "Keep rows whose dimension is this value, as model.field=value. "
    "Repeat the flag for more; the same field repeated means is one of. "
    "A comma is part of the value, not a list. A value with no rows in a "
    "period never triggers the alert."
)
BY_HELP = (
    "Check each value of one dimension (model.field) on its own. A breakdown "
    "over 1000 values fails each check; filter it first."
)


def parse_filters(filters: list[str]) -> list[JsonValue]:
    """Group repeated --filter field=value into the API's [{field, values}]."""
    grouped: dict[str, list[JsonValue]] = {}
    for entry in filters:
        field, separator, value = entry.partition("=")
        field, value = field.strip(), value.strip()
        if not separator or not field or not value:
            usage(
                "filters",
                "Use --filter model.field=value, such as --filter orders.country=DK.",
            )
        values = grouped.setdefault(field, [])
        if value not in values:
            values.append(value)
    return [{"field": field, "values": values} for field, values in grouped.items()]


MAX_MESSAGES = re.compile(r"^([1-9][0-9]?|100)/(day|week|month)$")
MAX_MESSAGES_HELP = (
    "At most this many emails and this many Slack messages of the alert, per "
    "person and per calendar day, week or month, such as 3/week. none means no "
    "limit. The inbox always shows what was held back, unread."
)


def parse_max_messages(text: str) -> JsonObject | None:
    """`3/week` as the API's {count, per}; `none` is no limit."""
    given = text.strip().lower()
    if given == "none":
        return None
    found = MAX_MESSAGES.fullmatch(given)
    if found is None:
        raise refuse(
            codes.USAGE,
            "A limit on messages is N/day, N/week or N/month with N from 1 to 100, "
            "or none.",
            field="max_messages",
            value=text,
            suggestion="Use --max-messages 3/week, or --max-messages none.",
            exit_code=2,
        )
    return {"count": int(found[1]), "per": found[2]}


def describe_max_messages(limit: JsonValue) -> str:
    """The limit in words, such as `at most 3 messages a week`."""
    if not isinstance(limit, dict):
        return ""
    noun = "message" if limit.get("count") == 1 else "messages"
    return f"at most {limit.get('count')} {noun} a {limit.get('per')}"


def describe_filters(row: JsonObject) -> str:
    """The filters and breakdown in words, such as `orders.country in DK | SE`."""
    parts: list[str] = []
    filters = row.get("filters")
    if isinstance(filters, list):
        for entry in filters:
            if isinstance(entry, dict):
                values = entry.get("values")
                shown = (
                    " | ".join(str(value) for value in values)
                    if isinstance(values, list)
                    else ""
                )
                parts.append(f"{entry.get('field')} in {shown}")
    if isinstance(row.get("by"), str):
        parts.append(f"by {row['by']}")
    return "; ".join(parts)


SLACK_TROUBLE = {
    "limited": "held back by the message limit",
    "not_sent": "not delivered",
    "not_confirmed": "not confirmed",
}


def alert_line(row: JsonObject) -> str:
    """One readable line per alert; withheld rows name no metric or number."""
    if row.get("withheld") is True:
        return f"  {row.get('id') or row.get('name')}  {WITHHELD_TEXT}"
    parts = [
        str(row.get("id") or row.get("name")),
        str(row.get("label") or row.get("name")),
        str(row.get("metric")),
        describe_condition(row.get("when")),
        describe_filters(row),
        str(row.get("severity")),
        describe_max_messages(row.get("max_messages")),
    ]
    flags = [
        text
        for text, on in (
            ("paused", row.get("enabled") is False),
            ("muted by you", row.get("muted") is True),
            ("read only", row.get("can_edit") is False),
            ("checking now", row.get("checking") is True),
            (
                "last check failed, tried again by itself"
                if row.get("check_retries") is True
                else "last check failed",
                row.get("check_failed") is True,
            ),
        )
        if on
    ]
    channels = row.get("slack_channels")
    for channel in channels if isinstance(channels, list) else []:
        if isinstance(channel, dict) and channel["state"] in SLACK_TROUBLE:
            flags.append(
                f"Slack channel {channel['channel']} "
                f"{SLACK_TROUBLE[str(channel['state'])]}"
            )
    return "  " + "  ".join(part for part in (*parts, ", ".join(flags)) if part)


def personal_request(
    operation: str,
    *,
    url: str | None,
    dry_run: bool,
    parameters: dict[str, str] | None = None,
    body: JsonObject | None = None,
    query: dict[str, str] | None = None,
) -> Result:
    if dry_run:
        operation_path(operation, parameters)
        validate_request(operation, parameters=query, body=body)
        return proposed(
            {**(parameters or {}), **(query or {}), **(body or {})}, target=operation
        )
    reply = remote_client(url).call(
        operation, path_parameters=parameters, parameters=query, body=body
    )
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def range_problem(
    above: float | None,
    below: float | None,
    at_most: float | None,
    at_least: float | None,
) -> str | None:
    """What is wrong with a range, in a sentence that names the fix. above and
    below exclude their value; at_most and at_least include theirs. Bounds compare
    as floats, as the API reads them."""
    if any(
        value is not None and not math.isfinite(value)
        for value in (above, below, at_most, at_least)
    ):
        return "Use a finite number, which JSON can carry, for every bound."
    if above is not None and below is not None:
        return "Use --above with --at-most for a range, never --above with --below."
    if at_most is not None and above is None:
        return "--at-most needs --above: the range is above N and at most M."
    if at_least is not None and below is None:
        return "--at-least needs --below: the range is below N and at least M."
    if at_most is not None and above is not None and at_most <= above:
        return "--at-most must be greater than --above."
    if at_least is not None and below is not None and at_least >= below:
        return "--at-least must be less than --below."
    return None


def alert_condition(
    above: float | None,
    below: float | None,
    change: str | None,
    against: str | None,
    outside_expected: bool = False,
    at_most: float | None = None,
    at_least: float | None = None,
) -> JsonObject:
    problem = range_problem(above, below, at_most, at_least)
    if problem is not None:
        raise refuse(
            codes.USAGE,
            "Choose a sound range.",
            field="condition",
            value=None,
            suggestion=problem,
            exit_code=2,
        )
    if sum(item is not None for item in (above, below, change)) + int(
        outside_expected
    ) != 1 or (against is not None and change is None):
        raise refuse(
            codes.USAGE,
            "Choose one alert condition.",
            field="condition",
            value=None,
            suggestion=(
                "Choose --above, --below or --change, or --outside-expected on a team "
                "alert. Only --change takes --against."
            ),
            exit_code=2,
        )
    condition: JsonObject
    if above is not None:
        condition = {"above": above}
        if at_most is not None:
            condition["at_most"] = at_most
    elif below is not None:
        condition = {"below": below}
        if at_least is not None:
            condition["at_least"] = at_least
    elif outside_expected:
        condition = {"outside": "expected"}
    else:
        condition = {"change": change, "against": against or "prior_period"}
    return condition


@app.command("create")
@refusing("alerts create", (codes.USAGE, *codes.REMOTE_CODES))
def create_alert(
    metric: Annotated[str, typer.Argument(help="Qualified dataset.metric name.")],
    label: Annotated[str, typer.Option(help="Name shown in your notifications.")],
    above: Annotated[
        float | None, typer.Option(help="Trigger above this value.")
    ] = None,
    below: Annotated[
        float | None, typer.Option(help="Trigger below this value.")
    ] = None,
    at_most: Annotated[
        float | None,
        typer.Option(help="With --above: stop at this value, which is included."),
    ] = None,
    at_least: Annotated[
        float | None,
        typer.Option(help="With --below: stop at this value, which is included."),
    ] = None,
    change: Annotated[
        str | None, typer.Option(help="Signed percentage, such as -10%.")
    ] = None,
    against: Annotated[
        str | None, typer.Option(help="Compare with prior_period or prior_year.")
    ] = None,
    grain: Annotated[str, typer.Option(help="Use day, week or month.")] = "week",
    severity: Annotated[
        str, typer.Option(help="Use info, warning or critical.")
    ] = "warning",
    channel: Annotated[
        list[str] | None,
        typer.Option(
            "--channel",
            help="Repeat inbox, email or slack, or use none. Omit to inherit defaults.",
        ),
    ] = None,
    filter_: Annotated[
        list[str] | None, typer.Option("--filter", help=FILTER_HELP)
    ] = None,
    by: Annotated[str | None, typer.Option("--by", help=BY_HELP)] = None,
    max_messages: Annotated[
        str | None, typer.Option("--max-messages", help=MAX_MESSAGES_HELP)
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Activate an alert for yourself. --dry-run previews the request locally.

    Example: mb alerts create shop.sales --label "Sales drop" --change=-10% --json
    Part of a metric: --filter orders.country=DK --filter orders.country=SE
    (is one of), and --by orders.channel to check each channel on its own.
    Each field must be in the metric's split_by and readable by you unmasked.
    A range: --above 50 --at-most 100 (the top is included), or
    --below 50 --at-least 10.
    --max-messages 3/week sends at most 3 emails and 3 Slack messages a calendar
    week. The last one says so, and the inbox shows what was held back, unread. A
    daily digest still comes.
    """
    condition = alert_condition(
        above, below, change, against, at_most=at_most, at_least=at_least
    )
    body: JsonObject = {
        "label": label,
        "metric": metric,
        "when": condition,
        "grain": grain,
        "severity": severity,
    }
    if channel is not None:
        body["channels"] = [] if channel == ["none"] else list(channel)
    if filter_:
        body["filters"] = parse_filters(filter_)
    if by is not None:
        body["by"] = by.strip()
    if max_messages is not None:
        body["max_messages"] = parse_max_messages(max_messages)
    answer(
        "alerts create",
        personal_request("create_personal_alert", url=url, body=body, dry_run=dry_run),
        json_output,
    )


UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def preview_text(data: JsonValue) -> str:
    """The trend and the latest period's values in words; masked shows no number."""
    if not isinstance(data, dict):
        return ""
    rule = data.get("rule")
    rule = rule if isinstance(rule, dict) else {}
    title = rule.get("label") or rule.get("name") or rule.get("metric")
    lines = [f"{title}: {rule.get('metric')} {describe_condition(rule.get('when'))}"]
    if data.get("masked") is True:
        lines.append("The metric is masked for you: no values are shown.")
        return "\n".join(lines)
    found = data.get("periods")
    periods = found if isinstance(found, list) else []
    for period in periods:
        if not isinstance(period, dict):
            continue
        shown = (
            period["value"]
            if period.get("value") is not None
            else f"{period.get('over')} of {period.get('values')} over"
        )
        mark = "fires" if period.get("fired") else "quiet"
        lines.append(f"  {period.get('start')}  {shown}  {mark}")
    latest = data.get("latest")
    groups = latest.get("groups") if isinstance(latest, dict) else None
    if rule.get("by") and isinstance(groups, list):
        lines.append("Latest period:")
        for group in groups[:20]:
            if isinstance(group, dict):
                mark = "over" if group.get("triggered") else ""
                lines.append(f"  {group.get('by')}  {group.get('value')}  {mark}")
    lines.append(f"Would have fired in {data.get('fired_periods')} of {len(periods)}.")
    if isinstance(data.get("message"), str):
        count = latest.get("notification_items") if isinstance(latest, dict) else None
        if isinstance(count, int):
            noun = "notification" if count == 1 else "notifications"
            lines.append(f"Latest period would create {count} {noun} before delivery.")
        lines.extend(["Example notification", str(data["message"])])
    return "\n".join(lines)


@app.command("preview")
@refusing(
    "alerts preview",
    (codes.USAGE, codes.ALERTS_INVALID_PERIOD, *codes.REMOTE_CODES),
)
def preview_alert(
    target: Annotated[
        str | None,
        typer.Argument(
            help="A project rule's name, or the id of your personal alert or "
            "(with --team) a team alert. Omit it and give --metric for a draft."
        ),
    ] = None,
    team: Annotated[
        bool, typer.Option("--team", help="TARGET is a team alert's id.")
    ] = False,
    metric: Annotated[
        str | None,
        typer.Option(help="A draft's qualified dataset.metric, not saved."),
    ] = None,
    above: Annotated[
        float | None, typer.Option(help="Draft: trigger above this value.")
    ] = None,
    below: Annotated[
        float | None, typer.Option(help="Draft: trigger below this value.")
    ] = None,
    at_most: Annotated[
        float | None, typer.Option(help="Draft: with --above, stop at this value.")
    ] = None,
    at_least: Annotated[
        float | None, typer.Option(help="Draft: with --below, stop at this value.")
    ] = None,
    change: Annotated[
        str | None, typer.Option(help="Draft: signed percentage, such as -10%.")
    ] = None,
    against: Annotated[
        str | None, typer.Option(help="Draft: compare with prior_period or prior_year.")
    ] = None,
    grain: Annotated[
        str | None, typer.Option(help="Draft: day, week or month. Defaults to week.")
    ] = None,
    severity: Annotated[
        str | None,
        typer.Option(help="Draft: info, warning or critical. Defaults to warning."),
    ] = None,
    label: Annotated[
        str | None, typer.Option(help="Draft: the name its message would carry.")
    ] = None,
    filter_: Annotated[
        list[str] | None, typer.Option("--filter", help=FILTER_HELP)
    ] = None,
    by: Annotated[str | None, typer.Option("--by", help=BY_HELP)] = None,
    periods: Annotated[
        int,
        typer.Option(min=1, max=12, help="How many complete periods back, 1 to 12."),
    ] = 6,
    period: Annotated[
        str | None,
        typer.Option(
            help="The first day (YYYY-MM-DD) of the latest period to read, as an "
            "alert's notification names it. Defaults to the latest complete one."
        ),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show how an alert would have fired over its last periods, as you.

    Reads data: it runs the rule's own query for each period under your row
    rules and masking, is decided like any query and recorded in the audit
    log. Nothing is saved or sent. A masked metric shows no values, counts or
    firing; a rule you may not see, or one whose filter or breakdown field is
    masked for you, is not found.

    Example: mb alerts preview net_sales_down --json
    A draft: mb alerts preview --metric shop.net_sales --below 1000 --by orders.channel
    A saved alert: mb alerts preview <id> (personal) or mb alerts preview <id> --team
    What a notification saw: mb alerts preview net_sales_down --period 2026-11-02
    """
    body: JsonObject = {"periods": periods}
    if period is not None:
        body["period"] = period
    if metric is not None:
        if target is not None or team:
            usage(
                "target",
                "Give either a draft's --metric or a saved alert, not both.",
            )
        draft: JsonObject = {
            "metric": metric,
            "when": alert_condition(
                above, below, change, against, at_most=at_most, at_least=at_least
            ),
            "grain": grain if grain is not None else "week",
            "severity": severity if severity is not None else "warning",
        }
        if label is not None:
            draft["label"] = label
        if filter_:
            draft["filters"] = parse_filters(filter_)
        if by is not None:
            draft["by"] = by.strip()
        body["draft"] = draft
    elif target is None:
        usage(
            "target",
            "Name a rule or alert id, or describe a draft with --metric and a "
            "condition, such as --metric shop.net_sales --below 1000.",
        )
    elif filter_ or any(
        value is not None
        for value in (
            above,
            below,
            at_most,
            at_least,
            change,
            against,
            grain,
            severity,
            label,
            by,
        )
    ):
        usage(
            "target",
            "Use --metric without a saved target to preview draft settings.",
        )
    elif UUID.fullmatch(target):
        body["team" if team else "personal"] = target
    elif team:
        usage("target", "Give a team alert's id from mb alerts list --json.")
    else:
        body["rule"] = target
    reply = remote_client(url).call("preview_alert", body=body)
    emit(
        "alerts preview",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output=json_output,
        text=preview_text(reply.data),
    )


@app.command("remove")
@refusing("alerts remove", (codes.USAGE, *TEAM_CODES))
def remove_alert(
    alert_id: Annotated[str, typer.Argument(help="Alert ID from mb alerts list.")],
    team: Annotated[
        str | None, typer.Option(help="Team role; omit for personal.")
    ] = None,
    expect_revision: Annotated[
        str | None, typer.Option(help="Current team alert revision.")
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Remove a personal alert or a team's alert for everyone.

    Team removal needs --team and --expect-revision from alerts list.
    Example: mb alerts remove ALERT_ID --json
    """
    query: dict[str, str] | None = None
    parameters = {"id": alert_id}
    if team is not None:
        require_revision(expect_revision)
        parameters["role"] = team
        query = {"revision": str(expect_revision)}
    elif expect_revision is not None:
        usage("expect_revision", "Use --expect-revision only with --team.")
    answer(
        "alerts remove",
        personal_request(
            "delete_team_alert" if team is not None else "remove_personal_alert",
            url=url,
            parameters=parameters,
            query=query,
            dry_run=dry_run,
        ),
        json_output,
    )


RESET_CODES = (
    *codes.REMOTE_CODES,
    codes.ALERTS_NOT_TEAM_EDITOR,
    codes.ALERTS_STALE_REVISION,
    *codes.ALERT_RESET_CODES,
)


@app.command("reset")
@refusing("alerts reset", (codes.USAGE, *RESET_CODES))
def reset_alert(
    alert_id: Annotated[str, typer.Argument(help="Alert ID from mb alerts list.")],
    team: Annotated[
        str | None, typer.Option(help="Team role; omit for personal.")
    ] = None,
    dry_run: Annotated[
        bool,
        typer.Option(
            "--dry-run", help="Ask the API whether the reset works; change nothing."
        ),
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Start an alert over for its current period and check it again now.

    Everyone who gets the alert is told again if it still fires for the latest
    period. Inbox entries of the current period are removed, and messages not
    sent yet are dropped. Slack messages and emails already sent stay, and a new
    message is sent. Older periods, the definition and the team's history stay.
    Members who muted the alert keep their entries and are not told.

    A team reset needs --team and an alert editor. It messages the whole team:
    agents run it only when a person asks. Refused while the alert is paused, is
    being checked or has a message being sent, and within 10 minutes of its last
    reset. alerts list shows checking, check_failed and check_retries: a failed
    check that retries is tried again by itself within about 15 minutes. A
    project alert changes in git and cannot be reset.

    --dry-run calls the API, which makes every one of these checks and changes
    nothing: applied is false.
    Example: mb alerts reset ALERT_ID --json
    """
    parameters = {"id": alert_id}
    if team is not None:
        parameters["role"] = team
    reply = remote_client(url).call(
        "reset_team_alert" if team is not None else "reset_personal_alert",
        path_parameters=parameters,
        parameters={"dry_run": "true"} if dry_run else None,
    )
    answer(
        "alerts reset",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )


WITHHELD_TEXT = "An alert on a metric you can't see"


def usage(field: str, suggestion: str) -> NoReturn:
    raise refuse(
        codes.USAGE,
        "Invalid alert options.",
        field=field,
        suggestion=suggestion,
        exit_code=2,
    )


def require_revision(revision: str | None) -> None:
    if revision is None:
        usage("expect_revision", "Read mb alerts list and supply --expect-revision.")


@app.command("set")
@refusing("alerts set", (codes.USAGE, *TEAM_CODES))
def set_alert(
    metric: Annotated[
        str | None, typer.Argument(help="Qualified metric on create only.")
    ] = None,
    team: Annotated[
        str | None,
        typer.Option(help="Team role; required, except for a personal alert's limit."),
    ] = None,
    alert_id: Annotated[
        str | None,
        typer.Option("--id", help="Existing alert ID; a team's, or yours for a limit."),
    ] = None,
    expect_revision: Annotated[
        str | None, typer.Option(help="Current alert revision for a change.")
    ] = None,
    label: Annotated[
        str | None, typer.Option(help="Notification label; required on create.")
    ] = None,
    above: Annotated[
        float | None, typer.Option(help="Trigger above this value.")
    ] = None,
    below: Annotated[
        float | None, typer.Option(help="Trigger below this value.")
    ] = None,
    at_most: Annotated[
        float | None,
        typer.Option(
            help="With --above: stop at this value, which is included. "
            "A new condition replaces the old one, so repeat it to keep a range."
        ),
    ] = None,
    at_least: Annotated[
        float | None,
        typer.Option(
            help="With --below: stop at this value, which is included. "
            "A new condition replaces the old one, so repeat it to keep a range."
        ),
    ] = None,
    change: Annotated[
        str | None, typer.Option(help="Signed percentage, such as -10%.")
    ] = None,
    against: Annotated[
        str | None, typer.Option(help="prior_period or prior_year.")
    ] = None,
    grain: Annotated[
        str | None, typer.Option(help="day, week or month; week on create.")
    ] = None,
    severity: Annotated[
        str | None, typer.Option(help="info, warning or critical; warning on create.")
    ] = None,
    outside_expected: Annotated[
        bool,
        typer.Option(
            "--outside-expected", help="Trigger outside the metric's expected range."
        ),
    ] = False,
    pause: Annotated[
        bool, typer.Option(help="Pause an existing alert for everyone.")
    ] = False,
    resume: Annotated[
        bool, typer.Option(help="Resume an existing alert for everyone.")
    ] = False,
    filter_: Annotated[
        list[str] | None,
        typer.Option(
            "--filter",
            help=FILTER_HELP + " On a change, the filters you give replace all.",
        ),
    ] = None,
    no_filters: Annotated[
        bool, typer.Option("--no-filters", help="Remove every filter on a change.")
    ] = False,
    by: Annotated[str | None, typer.Option("--by", help=BY_HELP)] = None,
    no_by: Annotated[
        bool, typer.Option("--no-by", help="Remove the breakdown on a change.")
    ] = False,
    max_messages: Annotated[
        str | None, typer.Option("--max-messages", help=MAX_MESSAGES_HELP)
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Create or change a team alert, or limit your own. Dry-run is local.

    An appointed editor changes a team alert, with --id and --expect-revision. Pause
    and resume affect everyone.
    Example: mb alerts set shop.sales --team finance --label Sales --below 38 --json
    A range: --above 50 --at-most 100 (the top is included), or --below 50
    --at-least 10. Two severities of one metric are two alerts, never a second metric.
    A condition replaces the whole old one: changing --above on a range drops its
    far bound unless you repeat --at-most (or --at-least with --below).
    --filter model.field=value (repeat; a repeated field is one of) and --by
    model.field watch part of a metric or each value of one dimension.
    --max-messages 3/week limits each person's emails and Slack messages of this
    alert, each on its own, and applies at once. --max-messages none removes it.
    Your own alert takes the limit alone, without --team: what it sent counts, and
    nothing is checked or sent again. mb alerts set --id ID --max-messages 3/week --json
    """
    if team is None:
        others = (
            *(metric, expect_revision, label, above, below, at_most, at_least),
            *(change, against, grain, severity, filter_, by),
        )
        flags = (outside_expected, pause, resume, no_filters, no_by)
        if (
            alert_id is None
            or max_messages is None
            or any(flags)
            or any(value is not None for value in others)
        ):
            usage(
                "team",
                "Supply --team ROLE, or use mb alerts create for a personal alert. "
                "An existing one takes --id ID with --max-messages 3/week alone.",
            )
        answer(
            "alerts set",
            personal_request(
                "set_personal_alert_limit",
                url=url,
                dry_run=dry_run,
                parameters={"id": alert_id},
                body={"max_messages": parse_max_messages(max_messages)},
            ),
            json_output,
        )
        return
    if pause and resume:
        usage("enabled", "Choose --pause or --resume.")
    if filter_ and no_filters:
        usage("filters", "Choose --filter or --no-filters.")
    if by is not None and no_by:
        usage("by", "Choose --by or --no-by.")
    body: JsonObject = {}
    if filter_:
        body["filters"] = parse_filters(filter_)
    elif no_filters:
        body["filters"] = []
    if by is not None:
        body["by"] = by.strip()
    elif no_by:
        body["by"] = None
    if max_messages is not None:
        body["max_messages"] = parse_max_messages(max_messages)
    if alert_id is None:
        if pause or resume or expect_revision is not None:
            usage(
                "id",
                "Use --id with --expect-revision to pause or resume an existing alert.",
            )
        if metric is None:
            usage("metric", "Supply the metric argument, such as shop.sales.")
        body.update(
            metric=metric,
            label=label,
            grain=grain or "week",
            severity=severity or "warning",
            when=alert_condition(
                above,
                below,
                change,
                against,
                outside_expected,
                at_most,
                at_least,
            ),
        )
    else:
        require_revision(expect_revision)
        if metric is not None:
            usage("metric", "Create another alert to use a different metric.")
        body["revision"] = expect_revision
        for key, value in (("label", label), ("grain", grain), ("severity", severity)):
            if value is not None:
                body[key] = value
        if change is not None and against is None:
            # Without --against the API would read prior_period and could move a
            # prior_year alert, so a change must say what it compares with.
            usage("against", "Supply --against prior_period or prior_year.")
        if outside_expected or any(
            value is not None
            for value in (above, below, change, against, at_most, at_least)
        ):
            body["when"] = alert_condition(
                above, below, change, against, outside_expected, at_most, at_least
            )
        if pause or resume:
            body["enabled"] = resume
        if len(body) == 1:
            usage(
                "condition",
                "Supply a condition, label, grain, severity, filters, by, "
                "--max-messages, --pause or --resume.",
            )
    parameters = {"role": team}
    if alert_id is not None:
        parameters["id"] = alert_id
    answer(
        "alerts set",
        personal_request(
            "update_team_alert" if alert_id is not None else "create_team_alert",
            url=url,
            dry_run=dry_run,
            parameters=parameters,
            body=body,
        ),
        json_output,
    )


@app.command("mute")
@refusing("alerts mute", (codes.USAGE, *TEAM_CODES))
def mute_alert(
    alert_id: str,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Mute a team alert for yourself only. Example: mb alerts mute ALERT_ID --json"""
    answer(
        "alerts mute",
        personal_request(
            "mute_team_alert",
            url=url,
            dry_run=dry_run,
            parameters={"id": alert_id},
            body={"muted": True},
        ),
        json_output,
    )


@app.command("unmute")
@refusing("alerts unmute", (codes.USAGE, *TEAM_CODES))
def unmute_alert(
    alert_id: str,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Unmute a team alert for yourself. Example: mb alerts unmute ALERT_ID --json"""
    answer(
        "alerts unmute",
        personal_request(
            "mute_team_alert",
            url=url,
            dry_run=dry_run,
            parameters={"id": alert_id},
            body={"muted": False},
        ),
        json_output,
    )


@app.command("history")
@refusing("alerts history", (codes.USAGE, *TEAM_CODES))
def alert_history(
    alert_id: str,
    team: Annotated[str, typer.Option(help="Team role.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read who changed a team alert and its before and after conditions.

    Example: mb alerts history ALERT_ID --team finance --json
    """
    answer(
        "alerts history",
        personal_request(
            "team_alert_history",
            url=url,
            dry_run=False,
            parameters={"role": team, "id": alert_id},
        ),
        json_output,
    )
