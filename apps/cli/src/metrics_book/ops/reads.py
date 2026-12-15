from collections.abc import Mapping
from enum import StrEnum
from typing import Annotated, Literal, NoReturn

import typer

from metrics_book.ops.render import render_report, report_result
from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell
from metrics_book.remote.options import JsonOption, UrlOption


class Sort(StrEnum):
    wall = "wall"
    cpu = "cpu"
    memory = "memory"


class UsageRange(StrEnum):
    day = "24h"
    week = "7d"
    month = "31d"


def register(app: typer.Typer) -> None:
    for command in (top, run, queries, diff, doctor, check, usage):
        app.command(command.__name__)(command)


def _read(
    name: Literal["top", "run", "queries", "diff", "doctor", "check"],
    *,
    url: str | None,
    json_output: bool,
    path_parameters: Mapping[str, str] | None = None,
    parameters: Mapping[str, str] | None = None,
    fail_checks: bool = False,
    strict: bool = False,
) -> NoReturn:
    result = report_result(
        execute_read(
            f"ops_{name}",
            url=url,
            path_parameters=path_parameters,
            parameters=parameters,
        ),
        fail_checks=fail_checks,
        strict=strict,
    )
    text = "" if json_output else render_report(result)
    emit(f"ops {name}", result, json_output=json_output, text=text, complaint=text)


@refusing("ops usage", (*codes.REMOTE_CODES, *codes.SHARED))
def usage(
    since: Annotated[
        UsageRange, typer.Option(help="Usage window: 24h, 7d or 31d.")
    ] = UsageRange.day,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read CPU, memory, disk projections and query usage series.

    Example: mb ops usage --since 7d --json

    Refusal codes: remote.*, auth.*, usage, filesystem.
    """
    result = execute_read("ops_usage", url=url, parameters={"range": since.value})
    data = json_value(result.details["data"])
    assert isinstance(data, dict)
    emit(
        "ops usage",
        result,
        json_output=json_output,
        text=""
        if json_output
        else "\n".join(f"{key}: {cell(value)}" for key, value in data.items()),
    )


@refusing("ops top", (*codes.REMOTE_CODES, *codes.SHARED))
def top(
    since: Annotated[str, typer.Option(help="Window: 1h through 720h.")] = "24h",
    sort: Annotated[
        Sort, typer.Option(help="Rank by wall time, CPU or memory.")
    ] = Sort.wall,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read work measurements in the server's selected ranking.

    Example: mb ops top --since 24h --sort wall --json

    Refusal codes: remote.*, auth.*, usage, filesystem.
    """
    _read(
        "top",
        url=url,
        json_output=json_output,
        parameters={"since": since, "sort": sort.value},
    )


@refusing("ops run", (*codes.REMOTE_CODES, *codes.SHARED))
def run(
    id: Annotated[str, typer.Argument(help="Exact run UUID.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read resources and models with their baselines and repository paths.

    Example: mb ops run 12345678-1234-1234-1234-123456789abc --json

    Refusal codes: remote.*, auth.*, usage, filesystem.
    """
    _read("run", url=url, json_output=json_output, path_parameters={"id": id})


@refusing("ops queries", (*codes.REMOTE_CODES, *codes.SHARED))
def queries(
    since: Annotated[str, typer.Option(help="Window: 1h through 720h.")] = "24h",
    slow: Annotated[
        bool, typer.Option(help="Include authorized slow-query SQL evidence.")
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read query latency, sample counts and permission-filtered evidence.

    Example: mb ops queries --since 24h --slow --json

    Refusal codes: remote.*, auth.*, usage, filesystem.
    """
    _read(
        "queries",
        url=url,
        json_output=json_output,
        parameters={"since": since, "slow": "true" if slow else "false"},
    )


@refusing("ops diff", (*codes.REMOTE_CODES, *codes.SHARED))
def diff(
    sha: Annotated[str, typer.Argument(help="Exact full deployed Git SHA.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read changes from the previous successful deployment.

    Example: mb ops diff aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --json

    Refusal codes: remote.*, auth.*, usage, filesystem.
    """
    _read("diff", url=url, json_output=json_output, path_parameters={"sha": sha})


@refusing(
    "ops doctor",
    (
        *codes.REMOTE_CODES,
        *codes.SHARED,
        codes.OPS_CHECK,
        codes.OPS_EXTERNAL_CHECK_MISSING,
    ),
)
def doctor(
    url: UrlOption = None,
    json_output: JsonOption = False,
    strict: Annotated[
        bool,
        typer.Option(
            "--strict",
            help="Exit 1 when the status page is absent or the api lacks its row "
            "(monitoring.external_check_url in stack.yml).",
        ),
    ] = False,
) -> None:
    """Read health observations; a failed server check exits 1.

    Without monitoring.external_check_url the doctor warns with a no_evidence
    row and exits 0; --strict exits 1 for an absent URL or missing api row.
    Record the status page, never a ping or heartbeat URL carrying a credential.
    The URL is recorded, not verified or fetched.
    The two secret_report rows count missing and due secrets from what api and
    jobs report. They are printed and never change the exit code, --strict included.

    Example: mb ops doctor --strict --json

    Refusal codes: remote.*, auth.*, usage, filesystem, ops.check_failed,
    ops.external_check_missing.
    """
    _read("doctor", url=url, json_output=json_output, fail_checks=True, strict=strict)


@refusing("ops check", (*codes.REMOTE_CODES, *codes.SHARED, codes.OPS_CHECK))
def check(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read budget observations; quiet query windows remain no_evidence.

    Example: mb ops check --json

    Refusal codes: remote.*, auth.*, usage, filesystem, ops.check_failed.
    """
    _read("check", url=url, json_output=json_output, fail_checks=True)
