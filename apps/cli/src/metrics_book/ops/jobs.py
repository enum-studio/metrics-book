"""Queue fixed ops jobs and inspect their persisted worker outcomes.

Wait budgets are checked between fixed-client calls. An in-flight client timeout
may extend the deadline until the last poll returns.
"""

import math
import re
import shlex
import sys
import time
from dataclasses import replace
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Annotated
from uuid import UUID

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Check, Result, emit, refusing, sentence
from metrics_book.remote import JsonValue
from metrics_book.remote.authentication import credential_source, resolve_credential
from metrics_book.remote.client import ApiClient
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.contracts import WireReply, json_value
from metrics_book.remote.display import cell
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import change_preview, remote_result

WaitOption = Annotated[
    int,
    typer.Option(
        "--wait",
        min=0,
        max=300,
        help="Seconds to wait, 0 to 300. An in-flight client timeout can extend this.",
    ),
]
JOB_CODES = (
    *codes.REMOTE_CODES,
    *codes.SHARED,
    *codes.ROLLBACK_REFUSALS,
    codes.OPS_PENDING,
    codes.OPS_REQUEST_FAILED,
    codes.OPS_CHECK,
    codes.OPS_WRITE_UNCERTAIN,
    codes.OPS_EXPECT_REQUIRED,
    codes.ACCESS_PERSON_REQUIRED,
)
_TERMINAL = {"passed", "failed", "skipped"}
# The person fills in the deployed SHA, the baseline taken before and the note.
CHECK_CLOSED = ("--sha", "SHA", "--baseline", "FILE", "--pr-body", "NOTE", "--json")


def _outcome(reply: WireReply, *, origin: str = "") -> Result:
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    data = reply.data
    assert isinstance(data, dict)
    report = data.get("result") if "status" in data else data
    checks: list[Check] = []
    if isinstance(report, dict):
        wire_checks = report["checks"]
        assert isinstance(wire_checks, list)
        for check in wire_checks:
            assert isinstance(check, dict)
            code, field, value, rule, passed, suggestion = (
                check[name]
                for name in ("code", "field", "value", "rule", "passed", "suggestion")
            )
            assert isinstance(code, str) and isinstance(field, str)
            assert value is None or isinstance(value, (str, int, float))
            assert (
                isinstance(rule, str)
                and isinstance(passed, bool)
                and isinstance(suggestion, str)
            )
            checks.append(Check(code, field, value, rule, passed, suggestion))
    result = replace(
        result,
        checks=tuple(checks),
        refusals=tuple(
            refuse(
                check.code
                if check.code in codes.ROLLBACK_REFUSALS
                else codes.OPS_CHECK,
                check.rule,
                field=check.field,
                value=check.value,
                suggestion=check.suggestion,
            ).refusals[0]
            for check in checks
            if not check.passed
        ),
    )
    if data.get("status") in {"failed", "skipped"} and not any(
        check.code
        in {
            "rollback_run_changed",
            "rollback_switch_uncertain",
            *codes.ROLLBACK_REFUSALS,
        }
        for check in checks
    ):
        error = refuse(
            codes.OPS_REQUEST_FAILED,
            "The worker failed or skipped this request.",
            field="request_id",
            value=str(data["request_id"]),
            suggestion=(
                f"Inspect mb ops request {cell(data['request_id'])} --json "
                + (f"--url {origin}. " if origin else ". ")
                + "Correct the runner failure before submitting again."
            ),
        )
        result = replace(result, refusals=tuple(error.refusals))
    return result


def _pending(request_id: str, result: Result | None, origin: str) -> Result:
    error = refuse(
        codes.OPS_PENDING,
        "The request is still pending after the wait deadline.",
        field="request_id",
        value=request_id,
        suggestion=(
            f"Inspect with mb ops request {cell(request_id)} --watch --json "
            f"--url {origin}."
        ),
    )
    return Result(
        refusals=tuple(error.refusals),
        details={"job_request_id": request_id, **(result.details if result else {})},
    )


def retry_delay(value: object) -> float:
    if not isinstance(value, str):
        return 1.0
    try:
        delay = (
            float(value)
            if value.isdecimal()
            else parsedate_to_datetime(value).timestamp() - time.time()
        )
    except (ValueError, TypeError, OverflowError):
        return 1.0
    return max(1.0, delay)


def _poll(
    client: ApiClient, request_id: str, wait_seconds: int, initial: Result | None = None
) -> Result:
    deadline = time.monotonic() + wait_seconds
    result = initial
    delay = 1.0 if initial else 0.0
    while True:
        if delay:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return _pending(request_id, result, client.origin)
            time.sleep(min(delay, remaining))
            if time.monotonic() >= deadline:
                return _pending(request_id, result, client.origin)
        try:
            reply = client.call("ops_request", path_parameters={"id": request_id})
        except RefusalError as error:
            if error.details.get("http_status") != 429 or wait_seconds == 0:
                raise
            delay = retry_delay(error.details.get("retry_after"))
            continue
        result = _outcome(reply, origin=client.origin)
        assert isinstance(reply.data, dict)
        if reply.data["status"] in _TERMINAL or wait_seconds == 0:
            return result
        delay = 1.0


def _job_details(details: dict[str, object], origin: str) -> None:
    details["origin"] = origin
    if "request_id" in details:
        details["http_request_id"] = details.pop("request_id")


def _inspection_failure(error: RefusalError, origin: str, request_id: str) -> None:
    _job_details(error.details, origin)
    error.details["job_request_id"] = request_id
    error.refusals[:] = [
        replace(
            item,
            suggestion=(
                f"Inspect with mb ops request {cell(request_id)} --watch --json "
                f"--url {origin}; do not submit again."
            ),
        )
        for item in error.refusals
    ]


def inspect_request(request_id: str, *, url: str | None, wait_seconds: int) -> Result:
    client = ApiClient(resolve_origin(url))
    try:
        result = _poll(client, request_id, wait_seconds)
    except RefusalError as error:
        _job_details(error.details, client.origin)
        error.details["job_request_id"] = request_id
        raise
    result.details["job_request_id"] = request_id
    _job_details(result.details, client.origin)
    return result


def execute_job(
    job: str, body: JsonValue, *, url: str | None, wait_seconds: int, dry_run: bool
) -> Result:
    if dry_run:
        return change_preview(
            "ops_request",
            None,
            {"job": job, "args": body, "authorization_checked": False},
        )
    client = ApiClient(resolve_origin(url))
    try:
        if credential_source(client.origin) in {"api_key", "key_pair"}:
            raise refuse(
                codes.ACCESS_PERSON_REQUIRED,
                "Queuing ops jobs requires a person's explicit write grant.",
                field="credential",
                suggestion="Unset service credentials and sign in as a person.",
            )
        client.credential = resolve_credential(client.origin)
    except RefusalError as error:
        _job_details(error.details, client.origin)
        if error.details.get("http_status") == 503:
            error.refusals[:] = [
                replace(
                    item,
                    suggestion=(
                        "Check the deployment, then sign in with "
                        f"mb login --url {client.origin}."
                    ),
                )
                for item in error.refusals
            ]
        raise
    post_started_at = (
        datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    )
    try:
        reply = client.call("ops_enqueue_job", path_parameters={"job": job}, body=body)
    except RefusalError as error:
        _job_details(error.details, client.origin)
        if error.details.get("http_status") == 403:
            error.refusals[:] = [
                replace(
                    item,
                    suggestion=(
                        f"Run mb login --scopes ops:write --url {client.origin}, "
                        "then retry this definite refusal"
                        + (
                            f" with --expect {body['expected_run_id']}."
                            if job == "rollback" and isinstance(body, dict)
                            else "."
                        )
                        if "mb login" in (item.suggestion or "")
                        or error.details.get("api_error") == "ops_scope_required"
                        else (item.suggestion or "Ask an administrator for permission.")
                        + f" Deployment: {client.origin}."
                    ),
                )
                for item in error.refusals
            ]
        if error.details.get("api_error") == "ops_busy":
            error.refusals[:] = [
                replace(
                    item,
                    suggestion=(
                        f"Inspect with mb ops request {cell(item.value)} "
                        f"--watch --json --url {client.origin}. "
                        "Wait for this request to finish."
                        if item.field == "request_id" and isinstance(item.value, str)
                        else (item.suggestion or "Inspect pending requests.")
                        + f" Deployment: {client.origin}."
                    ),
                )
                for item in error.refusals
            ]
        status = error.details.get("http_status")
        if (
            isinstance(status, int) and (status >= 500 or 200 <= status < 300)
        ) or error.details.get("request_may_have_reached_server") is True:
            known = error.details.get("job_request_id")
            suggestion = (
                (
                    f"Inspect with mb ops request {cell(known)} --watch --json "
                    f"--url {client.origin} and do not submit again."
                )
                if isinstance(known, str)
                else (
                    "With admin permission, inspect mb ops audit --limit 20 --json "
                    f"--from {post_started_at} --url {client.origin}; "
                    "use its resource_id "
                    f"with mb ops request <id> --watch --json --url {client.origin}. "
                    "With ops_reader, ask an administrator to run that audit "
                    "command and share the resource_id. "
                    "Do not submit again; the POST may have committed."
                )
            )
            uncertain = refuse(
                codes.OPS_WRITE_UNCERTAIN,
                "The job may have been queued; it was not resubmitted.",
                field="request_id",
                value=known if isinstance(known, str) else None,
                suggestion=suggestion,
            )
            uncertain.details.update(error.details)
            uncertain.details["post_started_at"] = post_started_at
            raise uncertain from None
        raise
    assert isinstance(reply.data, dict) and isinstance(reply.data["request_id"], str)
    request_id = reply.data["request_id"]
    print(
        f"Accepted job {cell(request_id)} at {cell(client.origin)}. "
        f"Inspect with mb ops request {cell(request_id)} --watch --json "
        f"--url {cell(client.origin)}.",
        file=sys.stderr,
        flush=True,
    )
    result = _outcome(reply, origin=client.origin)
    result.details["job_request_id"] = request_id
    result.details["post_started_at"] = post_started_at
    _job_details(result.details, client.origin)
    if wait_seconds == 0:
        return result
    try:
        result = _poll(client, request_id, wait_seconds, result)
        data = result.details.get("data")
        if (
            job == "ops_disk"
            and isinstance(data, dict)
            and data.get("status") == "passed"
        ):
            result = _outcome(
                client.call(
                    "ops_disk_report", path_parameters={"request_id": request_id}
                ),
                origin=client.origin,
            )
    except RefusalError as error:
        _inspection_failure(error, client.origin, request_id)
        raise
    result.details["job_request_id"] = request_id
    _job_details(result.details, client.origin)
    return result


def job_text(data: JsonValue) -> str:
    assert isinstance(data, dict)
    lines = []
    report: JsonValue = data
    if "status" in data:
        lines.append(
            f"Request {cell(data['request_id'])}: {cell(data['status'])}; "
            f"run {cell(data['run_id'])}"
        )
        report = data["result"]
    if isinstance(report, dict):
        lines.append(f"As of {cell(report['as_of'])}; git {cell(report['git_sha'])}")
        items = report["items"]
        assert isinstance(items, list)
        for item in items:
            assert isinstance(item, dict)
            lines.append(
                " | ".join(
                    cell(item[name], table=True) for name in ("kind", "name", "values")
                )
            )
        checks = report["checks"]
        assert isinstance(checks, list)
        for check in checks:
            lines.append(cell(check, table=True))
    if len(lines) > 40:
        lines = [*lines[:39], "More evidence in --json."]
    return "\n".join(lines)


def _emit(name: str, result: Result, json_output: bool) -> None:
    text = (
        str(result.details["diff"])
        if result.details.get("dry_run")
        else job_text(json_value(result.details["data"]))
        if "data" in result.details
        else ""
    )
    emit(
        name,
        result,
        json_output=json_output,
        text=text,
        complaint="\n".join(cell(sentence(item)) for item in result.refusals[:39])
        + ("\nMore refusals in --json." if len(result.refusals) > 39 else ""),
    )


def register(app: typer.Typer) -> None:
    for name, command in (
        ("explain", explain),
        ("disk", disk),
        ("bench", bench),
        ("rollback", rollback),
        ("restore-test", restore_test),
        ("request", request),
    ):
        app.command(name)(command)


@refusing("ops explain", JOB_CODES)
def explain(
    target: str,
    url: UrlOption = None,
    json_output: JsonOption = False,
    dry_run: DryRunOption = False,
    wait: WaitOption = 60,
) -> None:
    """Explain model:<unique_id> or query:<audit UUID>; never caller SQL or files.

    Requires an ops person, ops:write and current dataset query permission.

    Example: mb ops explain model:model.project.orders --json
    """
    if not re.fullmatch(
        r"model:model\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*(?:\.v[0-9]+)?"
        r"|query:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",
        target,
    ):
        raise refuse(
            codes.USAGE,
            "Explain requires model:<unique_id> or query:<audit UUID>.",
            field="target",
            suggestion="Use a dbt model unique_id or an authorized query audit UUID.",
            exit_code=2,
        )
    _emit(
        "ops explain",
        execute_job(
            "ops_explain",
            {"target": target},
            url=url,
            wait_seconds=wait,
            dry_run=dry_run,
        ),
        json_output,
    )


@refusing("ops disk", JOB_CODES)
def disk(
    url: UrlOption = None,
    json_output: JsonOption = False,
    dry_run: DryRunOption = False,
    wait: WaitOption = 60,
) -> None:
    """Measure disk and check the full report. Service accounts cannot queue jobs.

    Requires a person with ops permission and an explicit ops:write grant.

    Example: mb ops disk --json
    """
    _emit(
        "ops disk",
        execute_job("ops_disk", {}, url=url, wait_seconds=wait, dry_run=dry_run),
        json_output,
    )


@refusing("ops bench", JOB_CODES)
def bench(
    scale: Annotated[float, typer.Option(help="Required finite scale >0 and <=10.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
    dry_run: DryRunOption = False,
    wait: WaitOption = 60,
) -> None:
    """Benchmark sample only, with paid embeddings disabled and a 900s wall cap.

    Uses one isolated warehouse role. Requires a person with ops/rollback and
    ops:write. Request the scope explicitly: mb login --scopes ops:write.

    Example: mb ops bench --scale 0.1 --json
    """
    if not math.isfinite(scale) or not 0 < scale <= 10:
        raise refuse(
            codes.USAGE,
            "Bench scale must be finite, >0 and <=10.",
            field="scale",
            suggestion="Use --scale 0.1 for sample data.",
            exit_code=2,
        )
    _emit(
        "ops bench",
        execute_job(
            "bench", {"scale": scale}, url=url, wait_seconds=wait, dry_run=dry_run
        ),
        json_output,
    )


@refusing("ops rollback", JOB_CODES)
def rollback(
    expect: Annotated[
        UUID | None,
        typer.Option(
            "--expect",
            help=(
                "The served run to undo. Required to queue; "
                "omit to read the confirmed stamp without spending approval."
            ),
        ),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
    dry_run: DryRunOption = False,
    wait: WaitOption = 60,
) -> None:
    """Serve the previous run only for an explicit --expect <run_id> decision.

    Without --expect, a person reads the confirmed run without spending approval.
    With it, skip the read and send expected_run_id. Do not automatically retry or
    replace the expectation. A person must inspect the outcome before deciding on
    any new request. Do not resubmit an uncertain POST, even after a 404.
    The worker checks the warehouse and never reads the stamp. Saved intent only
    detects a landed switch between distinct runs; otherwise it selects a fresh
    previous run and saves new intent, including after a pre-switch failure.
    After inspection, pass the refusal's value with --expect to confirm or switch.
    A forged or stale stamp cannot move served data. The API and no-flag discovery
    still show that stamp, so the first expectation may be refused. Missing recorded
    steps do not block physically published runs. Malformed intent refuses with
    rollback_intent until a recorded live publish clears it.
    Accepted residual: a forged passed live rollback row closes landed intent;
    an explicit expectation naming the served run can then undo that run.
    Residual: a delayed POST can survive a publish and rollback returning to its
    expected UUID within the write token's one-hour life (ABA), with an earlier
    retained run. Requires ops/rollback and ops:write. Preview sends nothing;
    without --expect it refuses without reading. Afterwards check closed months
    with mb verify, declaring meant changes in a note's expected_changes.

    Example: mb ops rollback --expect 12345678-1234-4234-8234-123456789abc --json
    """
    if (dry_run and expect is None) or (expect is not None and expect.int == 0):
        raise refuse(
            codes.OPS_EXPECT_REQUIRED,
            "Rollback requires a non-nil expected run.",
            field="expected_run_id",
            value=str(expect) if expect is not None else None,
            suggestion="A person must inspect the run, then pass --expect <run_id>.",
        )
    if expect is None:
        client = ApiClient(resolve_origin(url))
        try:
            current = client.call("ops_rollback_current").data
        except RefusalError as error:
            _job_details(error.details, client.origin)
            error.refusals[:] = [
                replace(
                    item,
                    suggestion=(item.suggestion or "Inspect the deployment.")
                    + f" Deployment: --url {client.origin}.",
                )
                for item in error.refusals
            ]
            raise
        assert isinstance(current, dict)
        run_id = current["run_id"]
        assert run_id is None or isinstance(run_id, str)
        expectation_refusal = refuse(
            codes.OPS_EXPECT_REQUIRED,
            "Rollback requires an explicit expected run.",
            field="expected_run_id",
            value=run_id,
            suggestion=f"mb ops rollback --expect {run_id} --url {client.origin} --json"
            if run_id is not None
            else "Publish a successful run before requesting a rollback.",
        )
        expectation_refusal.details["origin"] = client.origin
        raise expectation_refusal
    result = execute_job(
        "rollback",
        {"expected_run_id": str(expect)},
        url=url,
        wait_seconds=wait,
        dry_run=dry_run,
    )
    if result.ok and not dry_run:
        # Rule 15: a rollback can move a closed month's number.
        command = shlex.join(
            ["mb", "verify", "--url", str(result.details["origin"]), *CHECK_CLOSED]
        )
        result.details["next"] = command
        if not json_output:
            print(f"Check closed months: {command}", file=sys.stderr, flush=True)
    _emit("ops rollback", result, json_output)


@refusing("ops restore-test", JOB_CODES)
def restore_test(
    backup_id: Annotated[str, typer.Argument(help="Backup id or latest.")] = "latest",
    url: UrlOption = None,
    json_output: JsonOption = False,
    dry_run: DryRunOption = False,
    wait: WaitOption = 60,
) -> None:
    """Test an isolated restore. Manual requests require a person with ops/rollback
    and ops:write; the runner's monthly schedule runs independently.

    Example: mb ops restore-test latest --json
    """
    _emit(
        "ops restore-test",
        execute_job(
            "restore_test",
            {"backup_id": backup_id},
            url=url,
            wait_seconds=wait,
            dry_run=dry_run,
        ),
        json_output,
    )


@refusing("ops request", JOB_CODES)
def request(
    id: str,
    watch: Annotated[
        bool, typer.Option("--watch", help="Poll until terminal or the wait deadline.")
    ] = False,
    wait: WaitOption = 60,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Inspect one actual request outcome; defaults to one GET.

    --watch honours Retry-After and polls within --wait. An in-flight fixed
    client timeout may extend when the last poll returns.

    Example: mb ops request 12345678-1234-1234-1234-123456789abc --watch --json
    """
    _emit(
        "ops request",
        inspect_request(id, url=url, wait_seconds=wait if watch else 0),
        json_output,
    )
