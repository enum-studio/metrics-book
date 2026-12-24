"""mb budgets: set and list period budgets, and find their owners.

A budget is a record of a type with `edit: owner` (the template's
records/budget.yml). The metric's tag `<key>:<team>`, for a key in the type's
`owners_from`, names the team; the role `<team>_budget_owner` sets it, and
admin sets every budget. Roles are assigned through Access or `mb access`.
"""

import calendar
import csv
import re
import unicodedata
from datetime import date, timedelta
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.project.owner_policies import owner_roles as team_roles
from metrics_book.project.writes import WriteDefinition, read_writes
from metrics_book.remote import JsonObject
from metrics_book.remote.client import remote_client
from metrics_book.remote.display import cell
from metrics_book.remote.options import DryRunOption, UrlOption
from metrics_book.remote.requests import answered, asked, stands_text
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.writes import nearest, target_metrics

app = typer.Typer(
    help=(
        "Budgets people set for a metric. records/budget.yml lists the metrics "
        "under attach.metrics, or any for every metric, with attach.date period "
        "and attach.grains day, month, quarter and year, and sets edit owner "
        "and owners_from, the metric tag that names the team. With owners_from "
        "budget, a metric's budget:<team> tag "
        "names the team whose <team>_budget_owner role sets it; admin sets every "
        "budget. Assign the role through Access or mb access, only when a "
        "person asks."
    )
)
PAGE = 200
BUDGETS_CODES = (
    *codes.REMOTE_CODES,
    *codes.ACCESS_CODES,
    codes.PROJECT_UNUSABLE,
    codes.BUDGETS_METRIC_UNLISTED,
)


def owner_roles(project: Path, metric: str) -> dict[str, object]:
    """The owner-edited types that list the metric, its tags and the roles they name."""
    name = metric.rsplit(".", 1)[-1]
    try:
        blocks = read_repo(project / "semantic")
    except AmlReadError as error:
        raise project_unusable(error, field="semantic") from error
    fields = {
        f.name: f
        for b in blocks
        if b.kind == "dataset"
        for f in b.fields
        if f.kind == "metric"
    }
    types = [
        d
        for d in read_writes(project, "records")
        if isinstance(d.document, dict)
        and d.document.get("edit") == "owner"
        and isinstance(d.document.get("attach"), dict)
    ]
    given = {field.name for _, field in target_metrics(blocks)}

    def listed_by(d: WriteDefinition) -> set[str]:
        metrics = d.document["attach"].get("metrics")
        if metrics == "any":
            return given
        return {str(m).rsplit(".", 1)[-1] for m in metrics or []}

    listing = [d for d in types if name in listed_by(d)]
    if not listing or name not in fields:
        listed = sorted({m for d in types for m in listed_by(d)})
        raise refuse(
            codes.BUDGETS_METRIC_UNLISTED,
            f"No record type with edit: owner lists {metric}.",
            field="metric",
            value=metric,
            suggestion=nearest(
                name, listed, "Declare records/budget.yml with edit: owner."
            ),
        )
    tags = sorted(fields[name].tags)
    keys = sorted({str(k) for d in listing for k in d.document.get("owners_from", [])})
    teams = sorted(
        {
            tag.split(":", 1)[1]
            for tag in tags
            for key in keys
            if tag.startswith(f"{key}:") and len(tag) > len(key) + 1
        }
    )
    roles = [role for team in teams for role in team_roles(team)] + ["admin"]
    allowed: set[str] = set()
    for d in read_writes(project, "actions"):
        action = d.document if isinstance(d.document, dict) else {}
        target = action.get("target")
        writes = target.get("records") if isinstance(target, dict) else None
        if d.name == "set_budget" and writes in {each.name for each in listing}:
            # `owners: true` names every owner; without it the file's roles do.
            allowed = set(map(str, action.get("roles") or []))
            if action.get("owners") is True:
                allowed.update(role for role in roles if role != "admin")
    return {
        "metric": name,
        "record_types": [d.name for d in listing],
        "owners_from": keys,
        "tags": [tag for tag in tags if any(tag.startswith(f"{k}:") for k in keys)],
        "roles": [role for role in roles if role in allowed],
        "closed_roles": [role for role in roles if role not in allowed],
    }


def assignments(url: str | None) -> list[JsonObject]:
    """Every role assignment the api lists, read page by page."""
    client = remote_client(url)
    parameters = {"limit": str(PAGE)}
    found: list[JsonObject] = []
    while True:
        reply = client.call("list_access_assignments", parameters=parameters)
        assert isinstance(reply.data, dict)
        rows = reply.data["assignments"]
        assert isinstance(rows, list)
        found.extend(row for row in rows if isinstance(row, dict))
        cursor = reply.data["next_cursor"]
        if cursor is None:
            return found
        assert isinstance(cursor, str)
        parameters["cursor"] = cursor


def owners_text(details: dict[str, object]) -> str:
    if not details["roles"]:
        return (
            f"{details['metric']}: no one can set it. Let its owners run "
            "actions/set_budget.yml with owners: true."
        )
    lines = [
        f"{details['metric']}: set by {', '.join(map(str, details['roles']))}"  # type: ignore[call-overload]
    ]
    if details["closed_roles"]:
        lines.append(
            "Not allowed by actions/set_budget.yml: "
            + ", ".join(map(str, details["closed_roles"]))  # type: ignore[call-overload]
        )
    owners = details["owners"]
    assert isinstance(owners, list)
    if not owners:
        lines.append("No assignment holds these roles.")
    for owner in owners:
        assert isinstance(owner, dict)
        who = owner["email"] or owner["domain"] or owner["idp_group"]
        lines.append(f"  {who} through {owner['role']} ({owner['state']})")
    return "\n".join(lines)


@app.command("owners")
@refusing("budgets owners", BUDGETS_CODES)
def owners(
    metric: Annotated[str, typer.Argument(help="The metric, as named in AML.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List who may set a metric's budget, and through which role.

    Reads the project's record types and the metric's tags, then the role
    assignments the api lists (an admin's sign-in). Changes nothing.
    Example: mb budgets owners total_net_sales_excl_vat --json
    """
    try:
        project = find_root()
    except ProjectError as error:
        raise project_unusable(error) from error
    details = owner_roles(project, metric)
    roles = details["roles"]
    assert isinstance(roles, list)
    details["owners"] = [
        {
            "role": role,
            "assignment": row["id"],
            "email": row["email"],
            "domain": row["domain"],
            "idp_group": row["idp_group"],
            "provider": row["provider"],
            "state": row["state"],
        }
        for row in assignments(url)
        if row.get("state") != "revoked" and isinstance(row.get("roles"), list)
        for role in roles
        if role in row["roles"]  # type: ignore[operator]
    ]
    emit(
        "budgets owners",
        Result(details=details),
        json_output=json_output,
        text=owners_text(details),
    )


def usage(message: str, field: str, value: str | None = None) -> RefusalError:
    return refuse(
        codes.USAGE,
        message,
        field=field,
        value=value,
        suggestion=(
            "Use --values with --grain and --from, or --file; "
            "see mb budgets set --help."
        ),
        exit_code=2,
    )


def decimal_text(value: str) -> str:
    """Accept fixed-point text without ever passing it through a float."""
    if re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", value) is None:
        raise usage(
            "A budget needs an exact decimal, without exponent notation.",
            "value",
            value,
        )
    return value


def period_bounds(period: str, grain: str | None = None) -> tuple[str, str, str]:
    """Translate calendar notation to inclusive bounds; Postgres owns period rules."""
    match = re.fullmatch(
        r"([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?|-Q([1-4]))?", period
    )
    if match is None:
        raise usage(
            "Use a period as YYYY-MM-DD, YYYY-MM, YYYY-Q1 or YYYY.", "period", period
        )
    year, month, day, quarter = match.groups()
    inferred = "day" if day else "month" if month else "quarter" if quarter else "year"
    if grain is not None and grain != inferred:
        raise usage("The period notation must match --grain.", "grain", grain)
    if day:
        try:
            only = date(int(year), int(month), int(day)).isoformat()
        except ValueError as error:
            raise usage("Use a calendar day that exists.", "period", period) from error
        return inferred, only, only
    first_month = int(month) if month else (int(quarter) - 1) * 3 + 1 if quarter else 1
    last_month = first_month + {"month": 0, "quarter": 2, "year": 11}[inferred]
    try:
        start = date(int(year), first_month, 1)
        end = date(int(year), last_month, calendar.monthrange(int(year), last_month)[1])
    except ValueError as error:
        raise usage("Use a calendar period that exists.", "period", period) from error
    return inferred, start.isoformat(), end.isoformat()


def budget_item(
    metric: str,
    period: str,
    value: str,
    by: str | None,
    split: str | None,
    grain: str | None = None,
) -> JsonObject:
    inferred, start, end = period_bounds(period, grain)
    item: JsonObject = {
        "attach_metric": metric,
        "attach_grain": inferred,
        "attach_from": start,
        "attach_to": end,
        "fields": {"value": decimal_text(value)},
    }
    if by is not None:
        if not split:
            raise usage("Each split budget needs a dimension value.", by, split)
        item["narrow"] = {by: split}
    return item


def csv_cell(value: str, field: str) -> str:
    if any(unicodedata.category(char) in {"Cc", "Cf"} for char in value):
        raise usage(
            f"CSV {field} contains a control or format character.", field, repr(value)
        )
    return value.strip()


def split_key(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold()


def csv_items(
    path: Path, metric: str, by: str | None, grain: str | None
) -> list[JsonObject]:
    try:
        with path.open(encoding="utf-8-sig", newline="") as source:
            reader = csv.DictReader(source, strict=True)
            header = (
                [
                    csv_cell(cell, f"file.column[{index}]")
                    for index, cell in enumerate(reader.fieldnames, start=1)
                ]
                if reader.fieldnames
                else None
            )
            reader.fieldnames = header
            if not header or header[0] != "period":
                raise usage(
                    "The CSV needs distinct columns starting with period.",
                    "file",
                    str(path),
                )
            long = by is not None and header == ["period", by, "value"]
            if by is None and header != ["period", "value"]:
                raise usage(
                    "A total CSV needs period,value; split columns need --by.",
                    "file",
                    str(path),
                )
            if by is not None and not long and len(header) < 2:
                raise usage(
                    "A wide CSV needs a column per dimension value.", "file", str(path)
                )
            split_columns: dict[str, int] = {}
            if by is not None and not long:
                for index, split in enumerate(header[1:], start=2):
                    key = split_key(split)
                    if key in split_columns:
                        raise usage(
                            f"Split columns {split_columns[key]} and {index} "
                            "name the same value.",
                            f"file.column[{index}]",
                            split,
                        )
                    split_columns[key] = index
            if len(header) != len(set(header)):
                raise usage("The CSV needs distinct columns.", "file", str(path))
            split_rows: dict[tuple[str, str], int] = {}
            items: list[JsonObject] = []
            for raw_row in reader:
                if None in raw_row or any(value is None for value in raw_row.values()):
                    raise usage(
                        "Every CSV row must match its header.", "file", str(path)
                    )
                row = {
                    key: csv_cell(value, f"file.row[{reader.line_num}].{key}")
                    if value is not None
                    else None
                    for key, value in raw_row.items()
                }
                period = row["period"]
                assert period is not None
                if long:
                    assert by is not None
                    member = row[by]
                    assert member is not None
                    target = (period, split_key(member))
                    if target in split_rows:
                        raise usage(
                            f"Rows {split_rows[target]} and {reader.line_num} "
                            "name the same split value and period.",
                            f"file.row[{reader.line_num}].{by}",
                            member,
                        )
                    split_rows[target] = reader.line_num
                if by is None or long:
                    value = row["value"]
                    assert value is not None
                    items.append(
                        budget_item(
                            metric, period, value, by, row[by] if by else None, grain
                        )
                    )
                else:
                    for split in header[1:]:
                        value = row[split]
                        assert value is not None
                        items.append(
                            budget_item(metric, period, value, by, split, grain)
                        )
            if not items:
                raise usage("The CSV needs at least one budget row.", "file", str(path))
            return items
    except (OSError, UnicodeError, csv.Error) as error:
        raise usage(
            f"Cannot read the budget CSV: {error}", "file", str(path)
        ) from error


def period_label(start: str, grain: str) -> str:
    if grain == "year":
        return start[:4]
    if grain == "quarter":
        return f"{start[:4]}-Q{(int(start[5:7]) - 1) // 3 + 1}"
    return start if grain == "day" else start[:7]


def budget_diff(data: JsonObject) -> str:
    changes = data["changes"]
    assert isinstance(changes, list)
    lines = []
    for change in changes:
        assert isinstance(change, dict)
        narrow = change.get("narrow", {})
        assert isinstance(narrow, dict)
        split = " ".join(f"{cell(key)}={cell(value)}" for key, value in narrow.items())
        backfilled = ", backfill" if change.get("backfill") else ""
        lines.append(
            f"{cell(change['period'])} {split}: "
            f"{cell(change['old'])} -> {cell(change['new'])} "
            f"({cell(change['change'])}{backfilled})"
        )
    replaced = data.get("replaced", [])
    assert isinstance(replaced, list)
    for held in replaced:
        assert isinstance(held, dict)
        label = period_label(str(held["attach_from"]), str(held["attach_grain"]))
        lines.append(
            f"{cell(label)}: {cell(held['value'])}, the {cell(held['attach_grain'])} "
            "budget these replace"
        )
    return "\n".join(lines)


@app.command("set")
@refusing("budgets set", (codes.USAGE, *BUDGETS_CODES, *codes.ACTIONS_CODES))
def set_budgets(
    metric: Annotated[str, typer.Argument(help="The metric as named in AML.")],
    grain: Annotated[
        str | None,
        typer.Option(help="day, month, quarter or year; inferred for CSV periods."),
    ] = None,
    from_period: Annotated[
        str | None,
        typer.Option(
            "--from", help="First period: YYYY-MM-DD, YYYY-MM, YYYY-Q1 or YYYY."
        ),
    ] = None,
    values: Annotated[
        str | None,
        typer.Option(help="Comma-separated exact decimals for consecutive periods."),
    ] = None,
    file: Annotated[
        Path | None,
        typer.Option("--file", help="Budget CSV, total or split; see examples below."),
    ] = None,
    by: Annotated[
        str | None, typer.Option("--by", help="Split dimension, used with --file.")
    ] = None,
    replace: Annotated[
        bool,
        typer.Option(
            "--replace",
            help="Replace budgets at another grain that these periods cover whole.",
        ),
    ] = False,
    backfill: Annotated[
        bool,
        typer.Option(
            "--backfill",
            help=(
                "Fill closed periods that have no target. A closed period "
                "that already has one stays refused."
            ),
        ),
    ] = False,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Set period budgets with your own sign-in, all or none (at most 400 records).

    Re-setting the same number leaves its version unchanged. --dry-run validates
    on the API and shows old -> new per period and dimension value. Values are
    exact decimal text, without exponent notation, NaN or Infinity. The API
    accepts at most 38 digits across the integer and fraction. It refuses
    duplicate metric periods and split values, naming both item indexes.
    CSV headers and cells are trimmed before parsing.

    Example: mb budgets set number_of_orders --grain month --from 2027-01 --values 12,11
    mb budgets set total_net_sales_excl_vat --file budget.csv --dry-run
    mb budgets set total_net_sales_excl_vat --by country --file budget.csv

    Total CSV: period,value then 2027-01,120000.
    Wide CSV with --by country: period,DK,SE,NO then 2027-01,120000,118000,90000.
    Long CSV with --by country: period,country,value then 2027-01,DK,120000.
    Periods also accept 2027-06-10, 2027-Q1 and 2027.

    A period has one grain. A month set by day needs every day of the month in
    one call, and its budget is their sum. --replace turns a month's budget into
    its days, or the days back into a month:
    mb budgets set number_of_orders --file june_by_day.csv --replace --dry-run
    A period that starts before the current month is closed, and is refused
    unless --backfill fills it. Backfill sets a closed period in which the
    metric has no target and never changes or adds to one that has (a split
    value beside a closed one is refused, and so is a quarter or year when any
    month in it has a target), so closed targets stay as they were. Backfill
    only where no other plan source covers the period.
    It needs the backfill action the project's policies give the metric's
    budget owners and admin, and every item is audited as a backfill:
    mb budgets set number_of_orders --file past.csv --backfill --dry-run
    Writes go through the declared
    set_budget action. Agents write production only when a person asks.
    Without --dry-run it prints a link and waits: you approve the change in your
    own browser. Not approved is refused (actions.not_approved). A service account
    and a development stack write at once.
    """
    if (
        (file is None) == (values is None)
        or (file is not None and from_period is not None)
        or (
            values is not None
            and (from_period is None or grain is None or by is not None)
        )
    ):
        raise usage("Choose --file, or --values with --grain and --from.", "body")
    if file is not None:
        items = csv_items(file, metric, by, grain)
    else:
        assert values is not None and from_period is not None and grain is not None
        inferred, first, _ = period_bounds(from_period, grain)
        start = date.fromisoformat(first)
        step = {"day": 0, "month": 1, "quarter": 3, "year": 12}[inferred]
        items = []
        for index, value in enumerate(values.split(",")):
            if inferred == "day":
                day = (start + timedelta(days=index)).isoformat()
                items.append(budget_item(metric, day, value, None, None, grain))
                continue
            months = start.year * 12 + start.month - 1 + index * step
            year, month = divmod(months, 12)
            period = (
                f"{year:04d}-{month + 1:02d}"
                if inferred == "month"
                else f"{year:04d}-Q{month // 3 + 1}"
                if inferred == "quarter"
                else f"{year:04d}"
            )
            items.append(budget_item(metric, period, value, None, None, grain))
    client = remote_client(url)
    reply = client.call(
        "run_action",
        path_parameters={"name": "set_budget"},
        parameters={"dry_run": str(dry_run).lower()},
        body={
            "items": [item for item in items],
            **({"replace": True} if replace else {}),
            **({"backfill": True} if backfill else {}),
        },
    )
    assert isinstance(reply.data, dict)
    if (request := asked(reply.data)) is not None:
        stands = answered(
            client,
            request,
            wait=True,
            again="The same command comes back to it while it waits.",
        )
        emit(
            "budgets set",
            Result(details={"status": stands["state"], "request": stands}),
            json_output=json_output,
            text=stands_text(stands),
        )
    changes = reply.data["changes"]
    assert isinstance(changes, list)
    for change in changes:
        assert isinstance(change, dict)
        change["period"] = period_label(
            str(change["attach_from"]), str(change["attach_grain"])
        )
        change["value"] = change["new"]
    emit(
        "budgets set",
        Result(details=dict(reply.data)),
        json_output=json_output,
        text=budget_diff(reply.data),
    )


@app.command("list")
@refusing("budgets list", (codes.USAGE, *BUDGETS_CODES, *codes.ACTIONS_CODES))
def list_budgets(
    metric: Annotated[str, typer.Argument(help="The metric as named in AML.")],
    year: Annotated[
        int | None, typer.Option(help="Limit to this calendar year.")
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List live budgets, their grain, period, split dimension and exact value.

    Example: mb budgets list total_net_sales_excl_vat --year 2027 --json
    Reads the records endpoint with your current metric access.
    """
    if year is not None and not 1 <= year <= 9999:
        raise usage("Use a year from 1 to 9999.", "year", str(year))
    reply = remote_client(url).call(
        "list_records",
        path_parameters={"type": "budget"},
        parameters={
            "metric": metric,
            "from": f"{year:04d}-01-01" if year else "0001-01-01",
            "to": f"{year:04d}-12-31" if year else "9999-12-31",
            # Without it the API leaves out every record narrowed to a split.
            "include_narrower": "true",
        },
    )
    assert isinstance(reply.data, dict)
    records = reply.data["records"]
    assert isinstance(records, list)
    budgets = []
    for record in records:
        assert isinstance(record, dict)
        fields = record["fields"]
        narrow = record["narrow"]
        assert isinstance(fields, dict) and isinstance(narrow, dict)
        budgets.append(
            {
                "id": record["id"],
                "version": record["version"],
                "grain": record["attach_grain"],
                "period": period_label(
                    str(record["from"]), str(record["attach_grain"])
                ),
                "by": next(iter(narrow), None),
                "split_value": next(iter(narrow.values()), None),
                "value": fields["value"],
            }
        )
    levels = sorted(
        {str(budget["by"]) for budget in budgets if budget["by"] is not None}
    )
    text = (
        "\n".join(
            f"{cell(budget['period'])} ({cell(budget['grain'])}) "
            f"{cell(budget['by'] or 'total')} "
            f"{cell(budget['split_value'])}: {cell(budget['value'])}"
            for budget in budgets
        )
        or "No budgets."
    )
    emit(
        "budgets list",
        Result(
            details={
                "metric": metric,
                "budgets": budgets,
                "count": len(budgets),
                "by": levels,
                "has_total": any(budget["by"] is None for budget in budgets),
            }
        ),
        json_output=json_output,
        text=text,
    )
