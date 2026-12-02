import json
import os
import re
import selectors
import subprocess
import time
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import replace
from typing import IO

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import ApiClient
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.results import change_preview, remote_result

# Only an in-process trusted host launcher can install this observer.
local_observer: ContextVar[Callable[[str, str], JsonObject] | None] = ContextVar(
    "sync_local_observer", default=None
)

OBSERVER_REASONS = frozenset(
    {
        "sync_observer_deadline",
        "sync_observer_statement_timeout",
        "sync_observer_database_unavailable",
        "sync_observer_database_error",
        "sync_observer_core_limit",
        "sync_observer_containment",
        "sync_observer_protection",
        "sync_observer_unavailable",
        "sync_observer_output_bound",
        "sync_observer_busy",
    }
)
OBSERVER_REASON_SUGGESTIONS = {
    "sync_observer_deadline": (
        "The observer reached its eight-second deadline; "
        "rerun when the host is less loaded."
    ),
    "sync_observer_statement_timeout": (
        "The database cancelled an observer connection statement; "
        "ask the operator to inspect database availability."
    ),
    "sync_observer_database_unavailable": (
        "The observer could not connect to the database; "
        "ask the operator to check database availability and the jobs login."
    ),
    "sync_observer_database_error": (
        "The observer database connection failed; "
        "ask the operator to inspect the database and jobs image."
    ),
    "sync_observer_core_limit": (
        "The jobs container inherited a hard RLIMIT_CORE of 0; start it with "
        "--ulimit core=1 (Compose: ulimits: core: 1), or raise the hard core "
        "limit above 0 in the container runtime or for this login."
    ),
    "sync_observer_containment": (
        "The observer cannot contain its descendants; use a Linux kernel with "
        "CONFIG_PROC_CHILDREN and readable /proc task children, "
        "and allow child subreaper prctl calls."
    ),
    "sync_observer_protection": (
        "The observer could not establish process protection; "
        "ask the operator to inspect jobs container hardening."
    ),
    "sync_observer_unavailable": (
        "The observer could not read configured sync state; "
        "ask the operator to inspect the jobs image, configuration and private state."
    ),
    "sync_observer_output_bound": (
        "The observer metadata exceeded its output bound; inspect the jobs image."
    ),
    "sync_observer_busy": "The sync lane is busy; wait for it to finish, then rerun.",
    "unrecognized": "Inspect the jobs image and its secrets entrypoint.",
}


def _observation_failure(value: JsonObject) -> RefusalError:
    suggestions = {
        "process_unavailable": (
            "Docker is not on PATH; install Docker or add it to the host PATH."
            if value.get("errno") == 2
            else (
                "Check Docker installation, permissions "
                "and the configured jobs container."
            )
        ),
        "output_bound": "Inspect the jobs image for output beyond the observer bound.",
        "invalid_metadata": "Inspect the jobs image for invalid observer metadata.",
        "output_unavailable": "Inspect the host observer's output pipe configuration.",
        "output_not_closed": (
            "Inspect the jobs image for a child retaining an observer output pipe."
        ),
        "cli_timeout": (
            f"The observer waited {value.get('waited_seconds')} seconds; "
            "rerun when the host is less loaded."
        ),
        "observer_exit": OBSERVER_REASON_SUGGESTIONS.get(
            str(value.get("observer_reason")),
            OBSERVER_REASON_SUGGESTIONS["unrecognized"],
        ),
    }
    cause = value["cause"]
    assert isinstance(cause, str)
    return refuse(
        codes.SYNC_UNAVAILABLE,
        "The trusted jobs observer could not return bounded metadata.",
        field="host_observer",
        value=json.dumps(value, separators=(",", ":"), sort_keys=True),
        suggestion=suggestions[cause],
    )


def metadata(value: JsonValue) -> JsonObject:
    if (
        not isinstance(value, dict)
        or "status" not in value
        or "request_id" not in value
    ):
        raise refuse(
            codes.SYNC_UNAVAILABLE,
            "Sync returned invalid metadata.",
            field="response",
            value="unexpected shape",
            suggestion="Ask the operator to inspect the sync API contract.",
        )
    return value


def local_status_argv(container: str, name: str) -> list[str]:
    if not re.fullmatch(
        r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", container
    ) or not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", name):
        raise refuse(
            codes.SYNC_UNAVAILABLE,
            "The trusted jobs observer configuration or sync name is invalid.",
            field="host_observer",
            suggestion="Check the operator's jobs container and sync catalog.",
        )
    return [
        "docker",
        "exec",
        "--user",
        "0:0",
        container,
        "/app/.venv/bin/python3",
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "/usr/local/bin/with_secrets.sh",
        "jobs",
        "--",
        "/app/.venv/bin/python3",
        "-I",
        "-m",
        "metrics_book_runner.sync_observer",
        name,
    ]


def parse_local_observation(raw: bytes) -> JsonObject:
    expected = {
        "pending": bool,
        "extracted_packages": int,
        "normalized_packages": int,
        "completed_packages": int,
        "bytes": int,
        "possible_ambiguity": bool,
    }

    def unique_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        value: dict[str, object] = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate key")
            value[key] = item
        return value

    if len(raw) > 4096:
        raise _observation_failure(
            {"cause": "output_bound", "limit_bytes": 4096, "min_bytes": len(raw)}
        )
    else:
        try:
            value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_pairs)
        except (UnicodeDecodeError, ValueError, TypeError, RecursionError):
            value = None
    if (
        not isinstance(value, dict)
        or value.keys() != expected.keys()
        or any(type(value[key]) is not kind for key, kind in expected.items())
        or any(value[key] < 0 for key, kind in expected.items() if kind is int)
    ):
        raise _observation_failure({"cause": "invalid_metadata"})
    ambiguity = value["possible_ambiguity"]
    return {
        "observed": True,
        "reason": None,
        "pending": value["pending"],
        "possible_ambiguity": ambiguity,
        "ambiguous": ambiguity,
        "local_packages": {
            "extracted": value["extracted_packages"],
            "normalized": value["normalized_packages"],
            "completed": value["completed_packages"],
            "bytes": value["bytes"],
        },
    }


def _read_bounded_process(
    process: subprocess.Popen[bytes], timeout: float = 10
) -> bytes:
    output = bytearray()
    error_output = bytearray()
    error_output_overflowed = False
    streams: dict[int, IO[bytes]] = {}
    started = time.monotonic()
    pipe_deadline: float | None = None
    try:
        if process.stdout is None:
            raise _observation_failure({"cause": "output_unavailable"})
        with selectors.DefaultSelector() as selector:
            for name, stream in (
                ("stdout", process.stdout),
                ("stderr", process.stderr),
            ):
                if stream is not None:
                    descriptor = stream.fileno()
                    streams[descriptor] = stream
                    os.set_blocking(descriptor, False)
                    selector.register(descriptor, selectors.EVENT_READ, name)
            while True:
                now = time.monotonic()
                if process.poll() is None:
                    remaining = started + timeout - now
                    if remaining <= 0:
                        raise _observation_failure(
                            {
                                "cause": "cli_timeout",
                                "timeout_seconds": timeout,
                                "waited_seconds": round(now - started, 3),
                            }
                        )
                else:
                    if not selector.get_map():
                        break
                    if pipe_deadline is None:
                        pipe_deadline = now + 1
                    remaining = pipe_deadline - now
                    if remaining <= 0:
                        raise _observation_failure({"cause": "output_not_closed"})
                for key, _events in selector.select(min(remaining, 0.05)):
                    limit = (
                        1024 if key.data == "stderr" else min(1024, 4097 - len(output))
                    )
                    try:
                        chunk = os.read(key.fd, limit)
                    except BlockingIOError:
                        continue
                    if not chunk:
                        selector.unregister(key.fd)
                        streams[key.fd].close()
                    elif key.data == "stderr":
                        retained = 128 - len(error_output)
                        error_output.extend(chunk[:retained])
                        error_output_overflowed |= len(chunk) > retained
                    elif len(output) + len(chunk) > 4096:
                        raise _observation_failure(
                            {
                                "cause": "output_bound",
                                "limit_bytes": 4096,
                                "min_bytes": len(output) + len(chunk),
                            }
                        )
                    else:
                        output.extend(chunk)
        if process.returncode != 0:
            reason = "unrecognized"
            if not error_output_overflowed:
                try:
                    rendered = error_output.decode("ascii", errors="strict")
                except UnicodeDecodeError:
                    rendered = ""
                matched = re.fullmatch(
                    r"sync observer refused: ([a-z_]{1,48})\n", rendered
                )
                if matched and matched[1] in OBSERVER_REASONS:
                    reason = matched[1]
            raise _observation_failure(
                {
                    "cause": "observer_exit",
                    "exit_code": process.returncode,
                    "observer_reason": reason,
                }
            )
        return bytes(output)
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
        # Close our ends even if a descendant still owns the other pipe ends.
        for stream in (process.stdout, process.stderr):
            if stream is not None:
                stream.close()


def _docker_observation(container: str, name: str) -> JsonObject:
    process: subprocess.Popen[bytes] | None = None
    try:
        process = subprocess.Popen(
            local_status_argv(container, name),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        return parse_local_observation(_read_bounded_process(process))
    except OSError as error:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()
        raise _observation_failure(
            {"cause": "process_unavailable", "errno": error.errno}
        ) from None


def _host_observer() -> Callable[[str, str], JsonObject] | None:
    container = os.environ.get("MB_SYNC_JOBS_CONTAINER")
    configured_origin = os.environ.get("MB_SYNC_API_ORIGIN")
    if container is None and configured_origin is None:
        return None
    if not container or not configured_origin:
        raise refuse(
            codes.SYNC_UNAVAILABLE,
            "The trusted jobs observer host configuration is incomplete.",
            field="host_observer.configuration",
            suggestion=(
                "Set MB_SYNC_JOBS_CONTAINER and MB_SYNC_API_ORIGIN "
                "in the host configuration."
            ),
        )
    trusted_origin = resolve_origin(configured_origin)

    def observe(name: str, requested_origin: str) -> JsonObject:
        if requested_origin != trusted_origin:
            raise refuse(
                codes.SYNC_UNAVAILABLE,
                "The requested API origin does not match the operator configuration.",
                field="host_observer.origin",
                suggestion="Use the API origin recorded in the host configuration.",
            )
        return _docker_observation(container, name)

    return observe


def inspection_failure(data: JsonObject) -> RefusalError:
    code = data.get("code")
    selected = (
        code
        if isinstance(code, str) and code in codes.SYNC_DELIVERY_REFUSALS
        else codes.SYNC_UNAVAILABLE
    )
    field, rule, suggestion = codes.SYNC_DELIVERY_REFUSALS[selected]
    specific = "Wait for a publish from the deployed commit, then rerun."
    if selected == codes.SYNC_DEFINITION_CHANGED and data.get("suggestion") == specific:
        suggestion = specific
    return refuse(
        selected,
        rule,
        field=field,
        value=str(data.get("status")),
        suggestion=suggestion,
    )


def inspect(name: str | None, *, url: str | None) -> Result:
    origin = resolve_origin(url)
    client = ApiClient(origin)
    reply = client.call(
        "list_syncs" if name is None else "sync_status",
        path_parameters=None if name is None else {"name": name},
    )
    if name is not None:
        response = metadata(reply.data)
        observe = local_observer.get() or _host_observer()
        if observe is not None:
            response.update(observe(name, origin))
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    if isinstance(reply.data, dict) and reply.data.get("status") in {
        "failed",
        "skipped",
    }:
        result = replace(
            result,
            refusals=tuple(inspection_failure(reply.data).refusals),
        )
    return result


def execute(
    name: str,
    *,
    source_run_id: str | None,
    failed_run_id: str | None,
    preview_rows: int,
    dry_run: bool,
    discard: bool,
    url: str | None,
) -> Result:
    if preview_rows:
        raise refuse(
            codes.SYNC_PREVIEW_LOCAL_ONLY,
            "Remote previews contain no row values.",
            field="preview_rows",
            value=preview_rows,
            suggestion=(
                "Use --preview-rows 0; bounded rows require a trusted local runner."
            ),
        )
    body: JsonObject = {"dry_run": dry_run}
    if source_run_id is not None:
        body["source_run_id"] = source_run_id
    if failed_run_id is not None:
        body["expect" if discard else "resume"] = failed_run_id
    client = ApiClient(resolve_origin(url))
    reply = client.call(
        "sync_discard" if discard else "sync_run",
        path_parameters={"name": name},
        body=body,
    )
    deadline = time.monotonic() + 60
    if discard and dry_run:
        data = metadata(reply.data)
        request_id = data["request_id"]
        delay = 0.25
        while data["status"] in {"queued", "running"}:
            if time.monotonic() >= deadline:
                raise refuse(
                    codes.SYNC_BUSY,
                    "Discard inspection is still pending.",
                    field="request_id",
                    value=str(request_id),
                    suggestion="Read mb sync status; do not enqueue again.",
                )
            time.sleep(min(delay, max(0, deadline - time.monotonic())))
            delay = min(delay * 2, 4)
            if time.monotonic() >= deadline:
                continue
            reply = client.call("sync_status", path_parameters={"name": name})
            data = metadata(reply.data)
            if data["request_id"] != request_id:
                raise refuse(
                    codes.SYNC_UNCERTAIN,
                    "Another request superseded this inspection.",
                    field="request_id",
                    value=str(request_id),
                    suggestion="Ask the operator to inspect this exact request.",
                )
        if data["status"] != "passed" or data.get("discard_preview") is None:
            raise inspection_failure(data)
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    if discard and dry_run:
        result.details.update(
            change_preview(
                "pending_packages", metadata(reply.data)["discard_preview"], None
            ).details
        )
        result.details["authorization_checked"] = True
    return result
