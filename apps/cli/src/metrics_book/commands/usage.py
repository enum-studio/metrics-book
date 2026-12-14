from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import remote_client
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.people_content import read, table

USAGE_CODES = (codes.USAGE, *codes.REMOTE_CODES)


def _rows(value: object, *columns: str) -> list[list[object]]:
    return (
        [
            [each.get(column) for column in columns]
            for each in value
            if isinstance(each, dict)
        ]
        if isinstance(value, list)
        else []
    )


def _report_text(data: dict[str, object]) -> str:
    numbers = data.get("numbers")
    missed = data.get("not_read_90d")
    unused = missed.get("total") if isinstance(missed, dict) else 0
    since = missed.get("since") if isinstance(missed, dict) else None
    since_text = "No reads counted yet" if since is None else f"Not read since {since}"
    tools = data.get("agent_tools")
    sections: list[str] = [
        f"Usage report, last {data.get('range')} "
        f"(computed through {data.get('computed_through')})"
    ]
    if isinstance(numbers, dict):
        sections.append(
            table(["NUMBER", "VALUE"], [[key, value] for key, value in numbers.items()])
        )
    sections += [
        "Read a lot, documented little",
        table(
            ["KIND", "KEY", "READS"],
            _rows(data.get("read_a_lot_documented_little"), "kind", "key", "reads"),
        ),
        f"{since_text} ({unused})",
        table(
            ["KIND", "KEY", "OWNER"],
            _rows(
                missed.get("items") if isinstance(missed, dict) else None,
                "kind",
                "key",
                "owner_email",
            ),
        ),
        "Searches that found nothing",
        table(
            ["QUERY", "COUNT", "LAST"],
            _rows(data.get("searches_missed"), "query", "count", "last_day"),
        ),
        "Agent tools",
        table(
            ["TOOL", "CALLS", "REFUSED"],
            _rows(
                tools.get("tools") if isinstance(tools, dict) else None,
                "tool",
                "calls",
                "refused",
            ),
        ),
        "Teams",
        table(
            ["TEAM", "READERS", "MEMBERS", "SHARE", "MOST READ METRIC"],
            _rows(
                data.get("teams"),
                "label",
                "readers",
                "members",
                "share",
                "most_read_metric",
            ),
        ),
    ]
    return "\n".join(sections)


def _last_read(data: dict[str, object]) -> str:
    last = data.get("last_read_day")
    if last is not None:
        return f"last read: {last}"
    since = data.get("history_since")
    if since is None:
        return "No reads counted yet"
    return f"Not read since {since}"


def _resource_text(data: dict[str, object]) -> str:
    doors = data.get("doors")
    lines = [
        f"{data.get('people_30d')} people and {data.get('agents_30d')} agents "
        f"read it {data.get('reads_30d')} times in 30 days "
        f"(rank {data.get('rank')} of {data.get('of')})",
        _last_read(data),
        f"reads per week, oldest first: {data.get('weeks')}",
    ]
    if isinstance(doors, dict):
        lines.append(table(["DOOR", "READS"], [[k, v] for k, v in doors.items()]))
    lines.append(table(["TEAM", "PEOPLE"], _rows(data.get("teams"), "label", "people")))
    lines.append(str(data.get("how_counted")))
    return "\n".join(lines)


@refusing("usage", USAGE_CODES)
def command(
    kind: Annotated[
        str | None,
        typer.Argument(
            help="metric, dataset, model, source, page or report; omit for the "
            "whole report (admin sign-in)."
        ),
    ] = None,
    key: Annotated[
        str | None,
        typer.Argument(
            help="The resource's bare name; omit to list every visible resource "
            "of the kind."
        ),
    ] = None,
    range_: Annotated[
        str | None,
        typer.Option("--range", help="The report's window: 7d, 30d or 90d."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read who uses what, as counts only: never a person's name.

    With no resource, the admin Usage report: reads by door, read a lot and
    documented little, not read in 90 days, searches that found nothing, agent
    tools and teams. With KIND KEY, the usage of one resource; with KIND alone,
    the reads of every resource of that kind.

    A page opened in the app counts once a visit. Up to 0.5.11 a visit counted
    about twice, and the server's own warm-up reads counted as an agent's. Those
    counts are kept, so page reads in the app fall by about half from the
    upgrade, and metric, dataset and agent counts fall too, while the number of
    people stays the same. What the browser reads ahead on hover counts only
    once the person opens the page.

    Example: mb usage metric sales.net_sales --json
    """
    client = remote_client(url)
    if kind is None:
        result = read(
            client,
            "get_usage_report",
            parameters={} if range_ is None else {"range": range_},
        )
        data = result.details["data"]
        assert isinstance(data, dict)
        emit("usage", result, json_output=json_output, text=_report_text(data))
    if range_ is not None:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--range belongs to the report; a resource shows 30 days and 13 weeks.",
            field="range",
            value=range_,
            suggestion="Drop --range, or drop the resource to read the report.",
            exit_code=2,
        )
    if key is None:
        result = read(client, "list_usage", parameters={"kind": kind})
        listed = result.details["data"]
        assert isinstance(listed, dict)
        emit(
            "usage",
            result,
            json_output=json_output,
            text=table(
                ["KEY", "READS 30D", "PEOPLE", "AGENTS", "UNUSED 90D"],
                _rows(
                    listed.get("items"),
                    "key",
                    "reads_30d",
                    "people_30d",
                    "agents_30d",
                    "unused_90d",
                ),
            ),
        )
    result = read(client, "get_usage", path_parameters={"kind": kind, "key": key})
    data = result.details["data"]
    assert isinstance(data, dict)
    emit("usage", result, json_output=json_output, text=_resource_text(data))
