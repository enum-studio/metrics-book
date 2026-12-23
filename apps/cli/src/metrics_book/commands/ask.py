import json
from decimal import Decimal, InvalidOperation
from typing import Annotated

import typer

from metrics_book.commands.access import ACCESS_CODES
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.contracts import validate_request
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import change_preview, remote_result

MOST_USD = Decimal(10_000)
MICRO = Decimal(1_000_000)
AMOUNT = "a USD amount from 0 to 10000 with at most 6 decimals, or none"

app = typer.Typer(help="Read and change what Ask AI in search may spend.")
limits = typer.Typer(help="The limits of AI spend, in US dollars.")
app.add_typer(limits, name="limits")


def amount(value: str, option: str) -> int | None:
    """A typed amount as integer micro-dollars; `none` is no limit."""
    if value == "none":
        return None
    try:
        usd = Decimal(value)
        micro = usd * MICRO
        if usd.is_finite() and 0 <= usd <= MOST_USD and micro == micro.to_integral():
            return int(micro)
    except InvalidOperation:
        pass
    raise refuse(
        codes.USAGE,
        f"A limit is {AMOUNT}.",
        field=option,
        value=value,
        suggestion=f"{option} 25",
        exit_code=2,
    )


def usd(micro: JsonValue) -> str:
    if not isinstance(micro, int):
        return "no limit"
    if 0 < micro < 10_000:
        return "under USD 0.01"
    return f"USD {Decimal(micro) / MICRO:.2f}"


def typed(micro: JsonValue) -> str:
    """An amount as it is typed, for a preview."""
    if not isinstance(micro, int):
        return "none"
    return f"{(Decimal(micro) / MICRO).normalize():f}"


def summary(data: JsonObject) -> str:
    project = data["project"]
    assert isinstance(project, dict)
    lines = []
    for name, key in (("Project today", "day"), ("Project this month", "month")):
        line = project[key]
        assert isinstance(line, dict)
        lines.append(
            f"{name}: {usd(line['spent_micro_usd'])} spent, limit "
            f"{usd(line['limit_micro_usd'])}, starts again {line['resets_at']}"
        )
        share = line["search_limit_micro_usd"]
        spent = line["search_spent_micro_usd"]
        if isinstance(share, int) and isinstance(spent, int) and spent >= share:
            lines.append("  Search has used its share and matches words only.")
    everyone = data["person_month"]
    assert isinstance(everyone, dict)
    lines.append(f"Each person a month: {usd(everyone['limit_micro_usd'])}")
    people = data["people"]
    assert isinstance(people, list)
    for person in people:
        assert isinstance(person, dict)
        own = " (own limit)" if person["own_limit"] else ""
        lines.append(
            f"  {person['email']}: {usd(person['spent_micro_usd'])} spent, limit "
            f"{usd(person['limit_micro_usd'])}{own}, {person['questions']} questions, "
            f"{person['marked_right']} marked right"
        )
    return "\n".join(lines)


def not_on(error: RefusalError) -> RefusalError:
    """The routes exist only where the project turns Ask AI on."""
    if error.details.get("http_status") != 404:
        return error
    off = refuse(
        codes.REMOTE_NOT_FOUND,
        "Ask AI in search is not on for this deployment.",
        field="ask_in_search",
        suggestion="Add ask_in_search to stack.yml, then review, build and deploy.",
    )
    off.details.update(error.details)
    return off


def show_result(result: Result, json_output: bool, command: str) -> None:
    data = result.details["data"]
    assert isinstance(data, dict)
    emit(command, result, json_output=json_output, text=summary(data))


def current(url: str | None) -> Result:
    try:
        return execute_read("get_ask_limits", url=url)
    except RefusalError as error:
        raise not_on(error) from None


@limits.command("show")
@refusing("ask limits show", ACCESS_CODES)
def show(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read the limits of AI spend and what has been spent, as an administrator.

    Project spend counts Ask AI and every search embedding. A day starts at
    00:00 UTC and a month on the 1st. Amounts in --json are micro-dollars.

    Example: mb ask limits show --json
    """
    show_result(current(url), json_output, "ask limits show")


def preview(change: JsonObject, data: JsonObject) -> Result:
    """The limits this change names, as they are and as they would be."""
    project, everyone, people = data["project"], data["person_month"], data["people"]
    assert isinstance(project, dict)
    assert isinstance(everyone, dict)
    assert isinstance(people, list)
    day, month = project["day"], project["month"]
    assert isinstance(day, dict)
    assert isinstance(month, dict)
    now = {
        "project_day_micro_usd": day["limit_micro_usd"],
        "project_month_micro_usd": month["limit_micro_usd"],
        "person_month_micro_usd": everyone["limit_micro_usd"],
    }
    own = {
        str(person["email"]).lower(): typed(person["limit_micro_usd"])
        for person in people
        if isinstance(person, dict) and person["own_limit"]
    }
    before: dict[str, JsonValue] = {}
    after: dict[str, JsonValue] = {}
    for key, value in change.items():
        if key == "people":
            assert isinstance(value, list)
            for person in value:
                assert isinstance(person, dict)
                email = str(person["email"]).lower()
                before[email] = own.get(email, "default")
                after[email] = (
                    "default"
                    if "default" in person
                    else typed(person["month_micro_usd"])
                )
        else:
            name = key.removesuffix("_micro_usd")
            before[name] = typed(now[key])
            after[name] = typed(value)
    result = change_preview("ask_in_search_limits_usd", before, after)
    result.details["applied"] = False
    return result


@limits.command("set")
@refusing("ask limits set", ACCESS_CODES)
def set_limits(
    project_day: Annotated[
        str | None,
        typer.Option(help=f"The project's limit a day: {AMOUNT}."),
    ] = None,
    project_month: Annotated[
        str | None,
        typer.Option(help=f"The project's limit a month: {AMOUNT}."),
    ] = None,
    person_month: Annotated[
        str | None,
        typer.Option(help=f"What each person may spend a month: {AMOUNT}."),
    ] = None,
    person: Annotated[
        str | None,
        typer.Option(help="The email of one person, with --month."),
    ] = None,
    month: Annotated[
        str | None,
        typer.Option(
            help=f"That person's own limit a month: {AMOUNT}; default removes it."
        ),
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Change the limits of AI spend using an administrator's limits:write grant.

    Only the limits named change. 0 turns spending off; none is no limit.
    --dry-run reads the limits and shows each before and after.

    Example: mb ask limits set --project-month 25 --dry-run

    Example: mb ask limits set --person alex@example.com --month none
    """
    change: JsonObject = {}
    for key, value, option in (
        ("project_day_micro_usd", project_day, "--project-day"),
        ("project_month_micro_usd", project_month, "--project-month"),
        ("person_month_micro_usd", person_month, "--person-month"),
    ):
        if value is not None:
            change[key] = amount(value, option)
    if (person is None) != (month is None):
        raise refuse(
            codes.USAGE,
            "--person and --month go together.",
            field="--month" if month is None else "--person",
            suggestion="--person alex@example.com --month 5",
            exit_code=2,
        )
    if person is not None and month is not None:
        line: JsonObject = {"email": person}
        if month == "default":
            line["default"] = True
        else:
            line["month_micro_usd"] = amount(month, "--month")
        change["people"] = [line]
    if not change:
        raise refuse(
            codes.USAGE,
            "Name at least one limit to change.",
            field="--project-month",
            suggestion="mb ask limits set --project-month 25 --dry-run",
            exit_code=2,
        )
    validate_request("set_ask_limits", body=change)
    if dry_run:
        data = current(url).details["data"]
        assert isinstance(data, dict)
        result = preview(change, data)
        diff = result.details["diff"]
        emit(
            "ask limits set",
            result,
            json_output=json_output,
            text=diff if isinstance(diff, str) else json.dumps(result.details),
        )
    try:
        reply = remote_client(url).call("set_ask_limits", body=change)
    except RefusalError as error:
        raise not_on(error) from None
    show_result(
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
        "ask limits set",
    )
