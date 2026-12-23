import json
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import execute_read
from metrics_book.remote.options import JsonOption, UrlOption

app = typer.Typer(help="Inspect published dlt sources and raw tables.")


@app.command("list")
@refusing("source list", (codes.USAGE, *codes.REMOTE_CODES))
def list_sources(
    url: UrlOption = None,
    json_output: JsonOption = False,
    day: Annotated[
        str | None,
        typer.Option(
            help="One calendar day (YYYY-MM-DD) in --tz, at most 400 days back. "
            "Default: today."
        ),
    ] = None,
    since: Annotated[
        str | None,
        typer.Option(help="First day of a period (YYYY-MM-DD), with --until."),
    ] = None,
    until: Annotated[
        str | None,
        typer.Option(help="Last day of a period (YYYY-MM-DD), at most 31 days."),
    ] = None,
    tz: Annotated[
        str | None,
        typer.Option(help="IANA time zone the days are in. Default: UTC."),
    ] = None,
) -> None:
    """List visible dlt sources, resources, raw tables and what ran.

    Each source carries its schedule in words (`refresh_schedules`, in --tz
    first and UTC second), per-day counts including planned loads that did not
    happen, from its first run on (`activity.days`), and `freshness`: `failed`
    when its latest load failed, `late` when nothing loaded since the schedule
    asked, `loading` when a run is loading it late, `never` when no row ever came,
    `copy` for a one-time copy (`one_time_copy.copied_on` is its day), `quiet` when
    its loads read nothing (`no_new_rows_since`), `unscheduled` when nothing plans
    it, else `fresh`. `models` says the same of what was built from the
    loads, whatever the period: `failed`, `waiting` while reports still show an
    earlier build, or `current`; null before the first such run, absent without
    access to load history. Past days are drawn with today's schedule.
    The runs themselves (`activity.runs`, with trigger, stages, `loaded` and
    `partial`) come back for one day only. `run_status` is the whole run's
    outcome and `broke_at` how far a failed one got. A run started by hand has
    trigger `manual`; one with `loaded: false` loaded no source. A run counts
    only for the sources it reached. `period.counts_since` is null when the
    counts cover every run; a busier period counts only the runs after it. With
    no period it reads today. A bad period is refused with the field and a value
    that passes.

    Example: mb source list --day 2026-12-17 --tz Europe/Copenhagen --json
    """
    given = {"day": day, "since": since, "until": until, "tz": tz}
    result = execute_read(
        "list_catalog_sources",
        url=url,
        parameters={key: value for key, value in given.items() if value is not None},
    )
    emit(
        "source list",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )


@app.command()
@refusing("source preview", codes.REMOTE_CODES)
def preview(name: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read up to 50 cached rows from an approved raw table.

    Use the qualified table name from `mb source list`. The response includes
    its approved columns and the sample's capture time.

    Example: mb source preview raw_sample_ecommerce.orders --json
    """
    result = execute_read(
        "get_raw_table_preview", url=url, path_parameters={"name": name}
    )
    emit(
        "source preview",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )


@app.command()
@refusing("source profile", codes.REMOTE_CODES)
def profile(name: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read saved column statistics for a published synthetic demo source.

    Example: mb source profile raw_sample_ecommerce.order_lines --json
    """
    result = execute_read(
        "get_raw_table_profile", url=url, path_parameters={"name": name}
    )
    emit(
        "source profile",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )
