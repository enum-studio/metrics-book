import json
import re
from typing import Annotated, Any, cast

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.results import remote_result

app = typer.Typer(help="Inspect a published dbt model and its column profile.")


@app.command()
@refusing("model sql", codes.REMOTE_CODES)
def sql(
    name: str,
    compiled: Annotated[bool, typer.Option(help="Show the compiled SQL.")] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read the published dbt source or compiled SQL for a model.

    Example: mb model sql stg_customers_base__customers --compiled --json
    """
    result = execute_read("get_model_sql", url=url, path_parameters={"name": name})
    data = result.details["data"]
    key = "compiled_code" if compiled else "raw_code"
    code = data.get(key) if isinstance(data, dict) else None
    if isinstance(data, dict):
        result.details["data"] = {
            "name": data.get("name"),
            "git_sha": data.get("git_sha"),
            "format": key,
            "sql": code,
        }
    emit("model sql", result, json_output=json_output, text=code or "SQL unavailable.")


@app.command()
@refusing("model preview", codes.REMOTE_CODES)
def preview(name: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read a cached sample of up to 50 rows and its capture time.

    Example: mb model preview stg_customers_base__customers --json
    """
    result = execute_read("get_model_preview", url=url, path_parameters={"name": name})
    emit(
        "model preview",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )


@app.command()
@refusing("model profile", codes.REMOTE_CODES)
def profile(
    name: str,
    request: Annotated[bool, typer.Option(help="Queue a fresh profile run.")] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read the most recent successful column measurements, or request another run.

    Example: mb model profile stg_customers_base__customers --json
    """
    if request:
        reply = remote_client(url).call(
            "request_model_profile", path_parameters={"name": name}
        )
        result = remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        )
    else:
        result = execute_read(
            "get_model_profile", url=url, path_parameters={"name": name}
        )
    emit(
        "model profile",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )


FAILING = ("fail", "error")
STATUSES = ("pass", "warn", "fail", "error", "skipped")
# Why failure counts and messages are held back, by the API's details_reason.
DETAILS_NOTES = {
    "access": "Failure counts and messages need query access to every dataset "
    "behind this model.",
    "no_scope": "Failure counts and messages are not shown for this model because "
    "its upstream datasets could not be determined.",
    "anonymous": "Failure counts and messages are not shown on the public demo.",
}


def _counts(counts: dict[str, int]) -> str:
    return ", ".join(f"{counts[status]} {status}" for status in STATUSES)


def _moment(value: str) -> str:
    return f"{value[:10]} {value[11:16]} UTC"


def _build_lines(label: str, build: dict[str, Any] | None, time_key: str) -> list[str]:
    if build is None:
        return [f"{label}: none"]
    counts = build["counts"]
    # Never a pass line for a build that ran none of this model's tests.
    said = _counts(counts) if any(counts.values()) else "ran no tests of this model"
    lines = [f"{label} {_moment(build[time_key])} {build['run_id'][:8]}: {said}"]
    # Present only for a caller who may read ops; the run report is that route.
    if build["report_url"] is not None:
        lines.append(f"  mb ops run {build['run_id']}")
    return lines


# Control characters a description or SQL from git must not send to the
# terminal: C0 but tab and newline, DEL and C1.
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


def _indented(text: str) -> list[str]:
    return [f"    {_CONTROL.sub('', line)}".rstrip() for line in text.splitlines()]


def _test_lines(test: dict[str, Any], full: bool, sql: bool) -> list[str]:
    """The test's line, its description under it, and with sql its
    published dbt code and compiled SQL."""
    lines = [_test_line(test, full)]
    if test.get("description") is not None:
        lines += _indented(test["description"])
    code = test.get("code")
    if sql:
        if code is None:
            lines.append("    SQL not published, or not shown to you")
        else:
            for key, label in (
                ("raw_code", "dbt code"),
                ("compiled_code", "compiled SQL"),
            ):
                if code[key] is not None:
                    lines += [f"    {label}:", *_indented(code[key])]
    return lines


def _test_line(test: dict[str, Any], full: bool) -> str:
    latest, served = test["latest"], test["served"]
    status = latest["status"] if latest else None
    parts = [
        test["column"] or "model",
        test["name"],
        test["severity"],
        f"latest {status or 'none'}",
    ]
    served_status = served["status"] if served else None
    if served_status != status:
        parts.append(f"served {served_status or 'none'}")
    if full and latest and latest["failures"] is not None:
        parts.append(f"{latest['failures']} failures")
    return "  ".join(parts)


def _tests_text(data: dict[str, Any], failing: bool, sql: bool = False) -> str:
    full = data["details"] == "full"
    lines = [
        *_build_lines("latest build", data["latest_build"], "finished_at"),
        *_build_lines("served build", data["served_build"], "published_at"),
    ]
    if data["details_reason"] is not None:
        lines.append(DETAILS_NOTES[data["details_reason"]])
    lines += [line for test in data["tests"] for line in _test_lines(test, full, sql)]
    if not data["tests"]:
        lines.append("No failing tests." if failing else "No tests.")
    return "\n".join(lines)


@app.command()
@refusing("model tests", codes.REMOTE_CODES)
def tests(
    name: str,
    history: Annotated[
        int, typer.Option(min=0, max=30, help="Past results to list per test.")
    ] = 10,
    failing: Annotated[
        bool, typer.Option(help="Keep tests that fail or error in the latest build.")
    ] = False,
    sql: Annotated[
        bool,
        typer.Option(
            "--sql", help="Print each test's published dbt code and compiled SQL."
        ),
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read a model's dbt tests: what each checks, its results in the latest
    and the served build, and its SQL where the project publishes model SQL.

    Example: mb model tests fct_orders --failing --json
    """
    result = execute_read(
        "get_model_tests",
        url=url,
        path_parameters={"name": name},
        parameters={"history": str(history)},
    )
    # The client checked the reply against the API's contract.
    data = cast("dict[str, Any]", result.details["data"])
    if failing:
        # Failing now means failing in the latest build: an older failure of
        # a test that build did not run is history.
        latest_run = (data["latest_build"] or {}).get("run_id")
        data["tests"] = [
            test
            for test in data["tests"]
            if test["latest"]
            and test["latest"]["run_id"] == latest_run
            and test["latest"]["status"] in FAILING
        ]
    data["filter"] = {"failing": failing, "history": history}
    emit(
        "model tests",
        result,
        json_output=json_output,
        text=_tests_text(data, failing, sql),
    )
