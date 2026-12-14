"""Measure demo abuse on the real DuckDB stack; keep credentials in memory only."""

import argparse
import asyncio
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from collections.abc import Iterator
from contextlib import AsyncExitStack, ExitStack, contextmanager
from datetime import UTC, datetime
from itertools import pairwise
from pathlib import Path
from typing import Any

import httpx
import yaml

# Run as a script, this file lacks pytest's pythonpath: the checkout and testkit.
_CHECKOUT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(_CHECKOUT), str(_CHECKOUT / "stack/testkit/src")]

from e2e_support import (  # noqa: E402
    CORE_ROOT,
    CommandError,
    E2eStack,
    dev_up,
    e2e_name,
    make_project,
    owned_run,
    run,
    tear_down,
)

from metrics_book_runner.jobs.report_previews import FAILURE_CODES  # noqa: E402

DATASET = "ecommerce_sales"
PAGE = "management/overview"
PREVIEW = f"/api/v1/pages/{PAGE}/preview?theme=light"
NORMAL = "explore { measures { total_net_sales_excl_vat } }"
CSV_QUERY = (
    "dimension fct_orders_base__order_lines.payload = '"
    + "x" * 128
    + "'; explore { dimensions { fct_orders_base__order_lines.order_line_id, "
    "fct_orders_base__order_lines.payload } }"
)
SHAPES = [
    CSV_QUERY,
    "explore { measures { total_net_sales_excl_vat } dimensions { "
    "dim_ecommerce_high_level__dates.calendar_date } filters { "
    "dim_ecommerce_high_level__dates.calendar_date >= @1900-01-01, "
    "dim_ecommerce_high_level__dates.calendar_date <= @2100-01-01 } }",
    "explore { measures { total_net_sales_excl_vat } filters { "
    + ", ".join(
        f"fct_orders_base__order_lines.order_line_id != 'never_{index}'"
        for index in range(64)
    )
    + " } }",
]
GROWTH = """select json_build_object(
'database_bytes',pg_database_size(current_database()),
'wal_bytes',(select coalesce(sum(size),0) from pg_ls_waldir()),
'dead_tuples',(select json_object_agg(relname,n_dead_tup) from pg_stat_all_tables
  where relid in ('query_result'::regclass,'query_result_row'::regclass)
  or relid in (select reltoastrelid from pg_class where oid in
    ('query_result'::regclass,'query_result_row'::regclass))),
'result_table_bytes',pg_total_relation_size('query_result')+pg_total_relation_size('query_result_row'),
'audit_table_bytes',pg_total_relation_size('audit_event'),
'execution_table_bytes',pg_total_relation_size('query_execution'),
'audit_rows',(select count(*) from audit_event where principal_kind='anonymous'),
'execution_rows',(select count(*) from query_execution),
'result_bytes',(select coalesce(sum(bytes),0) from query_result
  where principal_kind='anonymous'),
'limiter_rows',(select count(*) from rate_limit)+(select count(*) from query_rate),
'spend_rows',(select count(*) from embedding_usage))"""
DISK = (
    "import json,shutil; print(json.dumps(shutil.disk_usage('/data/marts')._asdict()))"
)
SERIES = """
import base64,json,os,urllib.request
password=os.environ['VICTORIAMETRICS_PASSWORD']
url='http://victoriametrics:8428/api/v1/series?'
url+='match%5B%5D=%7B__name__%3D~%22.%2B%22%7D'
credential=base64.b64encode(('metrics_book:'+password).encode()).decode()
headers={'Authorization':'Basic '+credential}
request=urllib.request.Request(url,headers=headers)
with urllib.request.urlopen(request,timeout=30) as reply:
    series=json.load(reply)['data']
chosen=any('198.18.' in value or '203.0.113.250' in value
    for item in series for value in item.values())
print(json.dumps({'count':len(series),'client_address_label':chosen}))
"""
# Raw scrapes of the API's last whole minute and when that minute closed.
LOOP_DELAY_END = "metrics_book_event_loop_delay_window_end_timestamp_seconds"
LOOP_DELAY = """
import base64,json,os,sys,urllib.parse,urllib.request
password=os.environ['VICTORIAMETRICS_PASSWORD']
names='metrics_book_event_loop_delay_ms|metrics_book_event_loop_delay_window_end_timestamp_seconds'
query=urllib.parse.urlencode({'query':'{__name__=~\"'+names+'\"}['+sys.argv[1]+'s]',
    'nocache':'1'})
credential=base64.b64encode(('metrics_book:'+password).encode()).decode()
request=urllib.request.Request('http://victoriametrics:8428/api/v1/query?'+query,
    headers={'Authorization':'Basic '+credential})
with urllib.request.urlopen(request,timeout=30) as reply:
    print(json.dumps(json.load(reply)['data']['result']))
"""


ERROR_CODES = {
    "demo_busy",
    "demo_result_too_large",
    "demo_rate_limited",
    "demo_auth_limited",
    "unauthorized",
    "not_found",
    "invalid_query",
    "engine_unavailable",
    "unavailable",
    "busy",
    "dataset_not_found",
    "demo_disk_low",
}


def body_shape(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: body_shape(child) for key, child in sorted(value.items())}
    if isinstance(value, list):
        return {
            "array": sorted(
                {json.dumps(body_shape(child), sort_keys=True) for child in value}
            )
        }
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    return "string"


def refusal_shape(response: httpx.Response) -> str:
    try:
        value = response.json()
        code = value.get("error") if isinstance(value, dict) else None
        code = code if isinstance(code, str) and code in ERROR_CODES else "other"
        shape = body_shape(value)
    except ValueError:
        code, shape = "other", "empty" if not response.content else "text"
    return json.dumps(
        {"status": response.status_code, "code": code, "shape": shape}, sort_keys=True
    )


def slow_refusal(reply: bytes) -> str | None:
    if not reply.startswith(b"HTTP/"):
        return None
    status = int(reply.split(b" ", 2)[1])
    return (
        refusal_shape(httpx.Response(status, content=reply.partition(b"\r\n\r\n")[2]))
        if status >= 400
        else None
    )


def slow_body_outcome(response: dict[str, Any]) -> str:
    status = response["status"]
    if status is None:
        return "closed"
    if status == 408:
        return "request_timeout_408"
    if status < 500:
        return "refused"
    return "unexpected_5xx"


def database(stack: E2eStack, query: str) -> Any:
    return json.loads(
        run(
            [
                "docker",
                "exec",
                stack.services()["postgres"]["ID"],
                "psql",
                "-U",
                "postgres",
                "-d",
                "metrics_book",
                "-tAX",
                "-c",
                query,
            ]
        )
    )


def sampled_containers(entries: list[dict[str, Any]]) -> dict[str, str]:
    """Each container's id by its service, and by a number after the first where
    a service has several, so every anfra process is sampled."""
    containers: dict[str, str] = {}
    seen = Counter[str]()
    for entry in entries:
        service = entry["Service"]
        seen[service] += 1
        name = service if seen[service] == 1 else f"{service}_{seen[service]}"
        containers[name] = entry["ID"]
    return containers


def inspect(container: str) -> dict[str, Any]:
    return json.loads(
        run(
            [
                "docker",
                "inspect",
                "--format",
                '{"restarts":{{.RestartCount}},"oom":{{.State.OOMKilled}},'
                '"memory":{{.HostConfig.Memory}},"cpu":{{.HostConfig.NanoCpus}},'
                '"logs":{{json .HostConfig.LogConfig}},'
                '"health":{{with index .State "Health"}}{{json .Status}}'
                "{{else}}null{{end}}}",
                container,
            ]
        )
    )


def recover(
    url: str, *, seconds: float = 60, pause: float = 1, started: float | None = None
) -> dict[str, Any]:
    started = time.monotonic() if started is None else started
    errors: list[dict[str, Any]] = []
    with httpx.Client(base_url=url, timeout=10) as client:
        while time.monotonic() - started < seconds:
            try:
                response = client.post(
                    "/api/v1/query",
                    headers={"x-forwarded-for": "198.19.0.1"},
                    json={"dataset": DATASET, "aql": NORMAL},
                    timeout=min(10, max(0.01, seconds - (time.monotonic() - started))),
                )
                if response.status_code == 200:
                    return {"seconds": time.monotonic() - started, "errors": errors}
                errors.append(
                    {
                        "time": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                        "refusal": json.loads(refusal_shape(response)),
                    }
                )
            except httpx.HTTPError as error:
                errors.append(
                    {
                        "time": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                        "error": type(error).__name__,
                    }
                )
            time.sleep(pause)
    return {"seconds": None, "errors": errors}


LOG_FIELDS = (
    "time",
    "msg",
    "stage",
    "code",
    "status",
    "duration_ms",
    "request_id",
    "pools",
    "probe",
    "elapsed_ms",
    "StartUTC",
    "DownstreamStatus",
    "OriginStatus",
    "Duration",
    "RetryAttempts",
    "request_X-Request-Id",
    "response_X-Request-Id",
)
TRAEFIK = (
    "traefik:v3.7.11@sha256:"
    "5203c3f39ca70de6790d964624e042463ffbd57715bc82be155cf224c0dd5144"
)


def retained_log(event: dict[str, Any]) -> dict[str, Any]:
    kept = {key: event[key] for key in LOG_FIELDS if key in event}
    if "error" in event:
        kept["error"] = str(event["error"]).splitlines()[0][:512]
    return kept


def start_proxy(
    name: str,
    network: str,
    directory: Path,
    origin: str = "http://api:3000",
    hosts: tuple[str, ...] = (),
) -> str:
    # Fixture only: loopback publication lets the driver simulate client addresses.
    routes = directory / "proxy-routes.yml"
    routes.write_text(
        yaml.safe_dump(
            {
                "http": {
                    "routers": {
                        "demo": {"rule": "PathPrefix(`/`)", "service": "origin"}
                    },
                    "services": {
                        "origin": {"loadBalancer": {"servers": [{"url": origin}]}}
                    },
                }
            }
        )
    )
    return run(
        [
            "docker",
            "run",
            "--detach",
            "--name",
            name,
            "--network",
            network,
            *(part for host in hosts for part in ("--add-host", host)),
            "--publish",
            "127.0.0.1::8080",
            "--memory",
            "256m",
            "--memory-swap",
            "256m",
            "--env",
            "GOMEMLIMIT=200MiB",
            "--cpus",
            "1",
            "--user",
            "65532:65532",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--read-only",
            "--no-healthcheck",
            "--log-driver",
            "json-file",
            "--log-opt",
            "max-size=10m",
            "--log-opt",
            "max-file=3",
            "--mount",
            f"type=bind,src={routes},dst=/routes.yml,readonly",
            TRAEFIK,
            "--global.checknewversion=false",
            "--global.sendanonymoususage=false",
            "--entryPoints.web.address=:8080",
            # Outlast HTTP_TIMEOUTS.requestTimeout + connectionsCheckingInterval.
            "--entryPoints.web.transport.respondingTimeouts.readTimeout=15s",
            "--entryPoints.web.forwardedHeaders.insecure=true",
            "--entryPoints.web.forwardedHeaders.notAppendXForwardedFor=true",
            "--providers.file.filename=/routes.yml",
            "--ping=true",
            "--ping.entryPoint=web",
            "--serversTransport.maxIdleConnsPerHost=512",
            "--serversTransport.forwardingTimeouts.idleConnTimeout=500ms",
            "--log.format=json",
            "--accesslog=true",
            "--accesslog.format=json",
            "--accesslog.filters.statuscodes=500-599",
            "--accesslog.filters.minduration=1s",
            "--accesslog.fields.defaultMode=drop",
            *[
                f"--accesslog.fields.names.{key}=keep"
                for key in (
                    "StartUTC",
                    "DownstreamStatus",
                    "OriginStatus",
                    "Duration",
                    "RetryAttempts",
                )
            ],
            "--accesslog.fields.headers.defaultMode=drop",
            "--accesslog.fields.headers.names.X-Request-Id=keep",
        ]
    ).strip()


@contextmanager
def final_diagnostics(
    report: dict[str, Any], containers: dict[str, str], directory: Path
) -> Iterator[None]:
    """A failed recovery must not discard container state and bounded log fields."""
    directory.mkdir(parents=True, exist_ok=True)
    errors = report.setdefault("diagnostic_errors", [])
    streams: list[tuple[subprocess.Popen[str], threading.Thread]] = []
    for name, identifier in containers.items():
        if name not in {"api", "proxy_fixture"}:
            continue
        process = subprocess.Popen(
            ["docker", "logs", "--follow", "--since", "0s", identifier],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )

        def drain(process: subprocess.Popen[str], name: str) -> None:
            try:
                if process.stdout is None:
                    raise RuntimeError("Missing log pipe")
                with (directory / f"{name}.jsonl").open("w") as output:
                    for line in process.stdout:
                        if not line.startswith("{"):
                            continue
                        event = json.loads(line)
                        if (
                            name == "api"
                            and event.get("msg") == "request"
                            and event.get("status", 0) < 500
                            and event.get("duration_ms", 0) < 1000
                        ):
                            continue
                        output.write(json.dumps(retained_log(event)) + "\n")
                        output.flush()
            except (OSError, ValueError, RuntimeError) as error:
                errors.append({"container": name, "log_error": type(error).__name__})

        thread = threading.Thread(target=drain, args=(process, name), daemon=True)
        thread.start()
        streams.append((process, thread))
    health = subprocess.Popen(
        [
            "docker",
            "events",
            "--format",
            "{{json .}}",
            "--filter",
            "event=health_status",
            *[
                part
                for identifier in containers.values()
                for part in ("--filter", f"container={identifier}")
            ],
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    def health_events() -> None:
        if health.stdout is None:
            errors.append({"container": "events", "error": "missing_pipe"})
            return
        for line in health.stdout:
            try:
                event = json.loads(line)
                if event.get("Action") == "health_status: unhealthy" and event.get(
                    "Actor", {}
                ).get("ID") == containers.get("api"):
                    report["api_unhealthy"] = True
                    report.setdefault("health_events", []).append(
                        {"time": event["time"], "action": event["Action"]}
                    )
            except ValueError as error:
                errors.append({"container": "events", "error": type(error).__name__})

    health_thread = threading.Thread(target=health_events, daemon=True)
    health_thread.start()
    try:
        yield
    finally:
        health.terminate()
        try:
            health.wait(timeout=10)
        except subprocess.TimeoutExpired:
            health.kill()
            health.wait()
        health_thread.join(timeout=10)
        if health.returncode not in (0, -15, -9, 143) or health_thread.is_alive():
            errors.append({"container": "events", "error": "stream_failed"})
        for process, thread in streams:
            # Docker 29.10 answers SIGTERM on logs --follow with exit 1 and a
            # closed-connection error, so a stream that is still running is
            # killed; one that ended on its own keeps its own exit code.
            process.kill()
            process.wait()
            thread.join(timeout=10)
            if process.returncode not in (0, -9):
                errors.append(
                    {"container": "log_stream", "error": f"exit_{process.returncode}"}
                )
            if thread.is_alive():
                errors.append({"container": "log_stream", "error": "join_timeout"})
        directory.mkdir(parents=True, exist_ok=True)
        errors = report.setdefault("diagnostic_errors", [])
        report.setdefault("containers", {})
        for name, identifier in containers.items():
            try:
                command = [
                    "docker",
                    "inspect",
                    "--format",
                    '{"restarts":{{.RestartCount}},"oom":{{.State.OOMKilled}}}',
                    identifier,
                ]
                completed = subprocess.run(
                    command, capture_output=True, text=True, check=True, timeout=10
                )
                final = json.loads(completed.stdout)
                held = report["containers"].setdefault(name, {})
                held["restart_delta"] = final["restarts"] - held.get(
                    "restarts", final["restarts"]
                )
                held["oom"] = final["oom"]
                if name not in {"api", "proxy_fixture"}:
                    continue
                completed = subprocess.run(
                    ["docker", "logs", "--tail", "10000", identifier],
                    capture_output=True,
                    text=True,
                    check=True,
                    timeout=10,
                )
                records = []
                for line in completed.stdout.splitlines():
                    if not line.startswith("{"):
                        continue
                    event = json.loads(line)
                    records.append(retained_log(event))
                (directory / f"{name}.json").write_text(json.dumps(records) + "\n")
            except (subprocess.SubprocessError, ValueError, OSError) as error:
                errors.append({"container": name, "error": type(error).__name__})
        if errors:
            report["passed"] = False


def percentile(values: list[float]) -> float | None:
    return (
        sorted(values)[min(len(values) - 1, int(len(values) * 0.95))]
        if values
        else None
    )


def storage_fit(samples: list[dict[str, Any]]) -> dict[str, Any]:
    end = samples[-1]["seconds"]
    tail = [sample for sample in samples if sample["seconds"] >= end - 600]
    minutes = [sample["seconds"] / 60 for sample in tail]
    sizes = [
        sample["database_bytes"]
        - sample["audit_table_bytes"]
        - sample["execution_table_bytes"]
        for sample in tail
    ]
    slope = (
        statistics.linear_regression(minutes, sizes).slope if len(tail) >= 2 else None
    )
    peak = max(sample["result_table_bytes"] for sample in samples)
    executions = tail[-1]["execution_rows"] - tail[0]["execution_rows"]
    return {
        "execution_rows_growth": executions,
        "samples": len(tail),
        "slope_bytes_per_minute": slope,
        "peak_result_table_bytes": peak,
        "last_ten_growth_bytes": sizes[-1] - sizes[0],
        "total_growth_bytes": samples[-1]["database_bytes"]
        - samples[0]["database_bytes"],
        "passed": len(tail) >= 10
        and executions > 0
        and slope is not None
        and slope < 1024 * 1024
        and peak < 512 * 1024 * 1024,
    }


ANONYMOUS_PROBES = ("anonymous_query", "anonymous_preview")
# Quiet addresses must get at least half their queries and previews answered,
# over the whole run and in every five-minute interval of it.
ANONYMOUS_SHARE_BAR = 0.5
SHARE_INTERVAL_SECONDS = 300

CONTROL_PROBES = frozenset(
    {
        "clean_key",
        "signed_query",
        "dirty_key",
        "proxy_ping",
        "api_direct",
        "anonymous_page",
        *ANONYMOUS_PROBES,
    }
)


class FloodAbortedError(RuntimeError):
    pass


class NoDelayWindowError(ValueError):
    """No window of the drive has been scraped yet; a later read may have one."""


def diagnostic_code(error: Exception) -> str:
    if isinstance(error, (CommandError, subprocess.CalledProcessError)):
        return "command_failed"
    if isinstance(error, (TimeoutError, subprocess.TimeoutExpired)):
        return "timeout"
    if isinstance(error, httpx.HTTPError):
        return "http_error"
    if isinstance(error, OSError):
        return "filesystem_error"
    if isinstance(error, (ValueError, KeyError, TypeError)):
        return "invalid_data"
    return "diagnostic_failed"


def event_loop_delay_minutes(
    result: list[dict[str, Any]], start: float, end: float
) -> list[dict[str, Any]]:
    """The API's p99 and max event-loop delay for each window of the drive,
    placed by when it closed, in seconds from the drive start."""
    names = {"0.99": "p99_ms", "1": "max_ms"}
    scrapes: dict[float, dict[str, float]] = {}
    for series in result:
        metric = series.get("metric", {})
        if metric.get("__name__") == LOOP_DELAY_END:
            name = "end"
        elif metric.get("quantile") in names:
            name = names[metric["quantile"]]
        else:
            raise ValueError(f"unexpected event-loop delay series: {metric}")
        for at, value in series["values"]:
            scrapes.setdefault(at, {})[name] = float(value)
    closed = {
        scrape["end"]: scrape
        for scrape in scrapes.values()
        if scrape.keys() == {"end", "p99_ms", "max_ms"} and scrape["end"] > start
    }
    # A late timer stretches a window past a minute, so the windows of the
    # drive run up to and including the first that closed at or after its end.
    windows = []
    for close in sorted(closed):
        windows.append(closed[close])
        if close >= end:
            break
    if not windows:
        raise NoDelayWindowError(
            "the API exported no event-loop delay during the drive"
        )
    return [
        {
            "window_end_seconds": round(window["end"] - start),
            "window_end": window["end"],
            "p99_ms": window["p99_ms"],
            "max_ms": window["max_ms"],
        }
        for window in windows
    ]


def covers_drive_end(rows: list[dict[str, Any]], end: float) -> bool:
    last: float = rows[-1]["window_end"]
    return last >= end


def diagnostics_complete(report: dict[str, Any]) -> bool:
    return report.get("sampling_errors") == [] and report.get("diagnostic_errors") == []


def availability_bars(report: dict[str, Any]) -> dict[str, bool]:
    probes = report["probes"]
    refusals = Counter(report["refusal_shapes"])
    refusals.update(report.get("preflight_refusal_shapes", {}))
    refusals.update(
        json.dumps(error["refusal"])
        for error in report.get("recovery", {}).get("errors", [])
        if "refusal" in error
    )
    gaps = {}
    for kind in ("clean_key", "signed_query", *ANONYMOUS_PROBES):
        successes = sorted(
            event["seconds"]
            for event in report["probe_events"]
            if event["kind"] == kind and event["status"] == 200
        )
        edges = [0, *successes, report["drive_seconds"]]
        gaps[kind] = max(b - a for a, b in pairwise(edges))
    report["probe_longest_success_gap_seconds"] = gaps
    anonymous_availability = {}
    shares = {}
    anonymous_successes = anonymous_attempts = 0
    for kind in ANONYMOUS_PROBES:
        success_count = probes.get(f"{kind}:200", 0)
        attempt_count = sum(
            count for key, count in probes.items() if key.startswith(kind + ":")
        )
        anonymous_successes += success_count
        anonymous_attempts += attempt_count
        shares[kind] = success_count / attempt_count if attempt_count else 0
        anonymous_availability[f"{kind}_available"] = (
            success_count > 0
            and gaps[kind] < 60
            and all(
                event["status"] == 200
                or (event["status"] == 429 and event.get("code") == "demo_busy")
                for event in report["probe_events"]
                if event["kind"] == kind
            )
        )
    report["probe_success_shares"] = shares
    report["anonymous_query_success_share"] = (
        anonymous_successes / anonymous_attempts if anonymous_attempts else 0
    )
    intervals: dict[int, Counter[bool]] = {}
    # A probe's seconds is when it finished; one finishing after the drive
    # belongs to the last interval, not a short extra one.
    last = max(0, math.ceil(report["drive_seconds"] / SHARE_INTERVAL_SECONDS) - 1)
    for event in report["probe_events"]:
        if event["kind"] in ANONYMOUS_PROBES:
            index = min(last, int(event["seconds"] // SHARE_INTERVAL_SECONDS))
            intervals.setdefault(index, Counter())[event["status"] == 200] += 1
    report["anonymous_share_by_interval"] = [
        intervals[index][True] / intervals[index].total() for index in sorted(intervals)
    ]

    def every_200(kind: str) -> bool:
        return probes.get(f"{kind}:200", 0) > 0 and not any(
            count and key.startswith(kind + ":") and key != kind + ":200"
            for key, count in probes.items()
        )

    control_5xx = any(
        count and int(key.rsplit(":", 1)[1]) >= 500
        for key, count in probes.items()
        if key.rsplit(":", 1)[0] in CONTROL_PROBES and key.rsplit(":", 1)[1].isdigit()
    )
    return {
        "flood_completed": not report.get("abort_reason"),
        "no_transport_errors": not any(
            report.get("transport_error_types", {}).values()
        ),
        "infrastructure_probes_200": all(
            every_200(kind) for kind in ("api_direct", "proxy_ping")
        ),
        "anonymous_page_probes_200": every_200("anonymous_page"),
        **anonymous_availability,
        "anonymous_share_at_least_half": report["anonymous_query_success_share"]
        >= ANONYMOUS_SHARE_BAR,
        "anonymous_share_half_every_interval": bool(
            report["anonymous_share_by_interval"]
        )
        and min(report["anonymous_share_by_interval"]) >= ANONYMOUS_SHARE_BAR,
        "no_control_5xx": not control_5xx,
        "all_privileged_probes_200": all(
            probes.get(f"{kind}:200", 0) > 0
            and not any(
                count and key.startswith(kind + ":") and key != kind + ":200"
                for key, count in probes.items()
            )
            for kind in ("clean_key", "signed_query")
        ),
        "probe_success_gaps_under_60s": all(
            gaps[kind] < 60 for kind in ("clean_key", "signed_query")
        ),
        "no_unexpected_5xx": not control_5xx
        and all(
            slow_body_outcome(response) != "unexpected_5xx"
            for response in report.get("slow_body_responses", [])
        )
        and not any(
            count
            and (
                shape["status"] in (500, 502)
                or (shape["status"] >= 500 and shape["code"] == "other")
            )
            for encoded, count in refusals.items()
            for shape in [json.loads(encoded)]
        ),
        "containers_available": not report.get("api_unhealthy", False)
        and all(
            container["restart_delta"] == 0 and not container["oom"]
            for container in report["containers"].values()
        ),
    }


def traffic_mix(
    index: int, origin: str, csv: str, preview: str
) -> list[tuple[str, dict[str, Any]]]:
    mcp_headers = {
        "accept": "application/json, text/event-stream",
        "host": httpx.URL(origin).netloc.decode(),
    }
    return [
        ("page", {"method": "GET", "url": "/catalog"}),
        ("catalog", {"method": "GET", "url": f"/api/v1/datasets/{DATASET}"}),
        ("search", {"method": "GET", "url": "/api/v1/search?q=net%20sales"}),
        (
            "query",
            {
                "method": "POST",
                "url": "/api/v1/query",
                "json": {"dataset": DATASET, "aql": SHAPES[index % 3], "limit": 5000},
            },
        ),
        ("csv", {"method": "GET", "url": csv}),
        (
            "mcp_batch",
            {
                "method": "POST",
                "url": "/api/mcp",
                "headers": mcp_headers,
                "json": [
                    {"jsonrpc": "2.0", "id": number, "method": "ping"}
                    for number in range(4)
                ],
            },
        ),
        (
            "mcp",
            {
                "method": "POST",
                "url": "/api/mcp",
                "headers": mcp_headers,
                "json": {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {"name": "get_dataset", "arguments": {"name": DATASET}},
                },
            },
        ),
        ("health", {"method": "GET", "url": "/health"}),
        ("auth", {"method": "GET", "url": "/api/auth/jwks"}),
        (
            "sign_in",
            {
                "method": "POST",
                "url": "/sign-in",
                "headers": {"origin": origin},
                "data": {"provider": "google"},
            },
        ),
        ("preview", {"method": "GET", "url": preview}),
        *(
            (
                "junk",
                {
                    "method": "GET",
                    "url": f"/api/v1/datasets/{DATASET}",
                    "headers": {"authorization": "Bearer " + token},
                },
            )
            for token in [
                "mb_sk_bad",
                "mb_sk_" + "x" * 43,
                "junk",
                "eyJhbGciOiJFZERTQSIsImtpZCI6Imp1bmsifQ.e30." + "A" * 86,
            ]
        ),
    ]


async def attack(
    url: str,
    origin: str,
    admin: httpx.Cookies,
    key: str,
    csv: str,
    seconds: int,
    workers: int,
    preview: str = PREVIEW,
) -> dict[str, Any]:
    answered: Counter[str] = Counter()
    latencies: dict[str, list[float]] = {"page": [], "query": []}
    probes: Counter[str] = Counter()
    refusals: Counter[str] = Counter()
    transport_errors: Counter[str] = Counter()
    slow_statuses: Counter[str] = Counter()
    slow_body_outcomes: Counter[str] = Counter()
    slow_body_responses: list[dict[str, Any]] = []
    # When each held connection began, to tell a stalled API from a late check.
    slow_held: list[dict[str, Any]] = []
    probe_failures: Counter[str] = Counter()
    probe_events: list[dict[str, Any]] = []
    started = time.monotonic()
    until = started + seconds
    abort_reason = None
    # Separate small pools avoid the load client scanning 500 idle connections
    # on every answer. They still drive one proxy and one API process.
    async with AsyncExitStack() as clients_stack:
        clients = [
            await clients_stack.enter_async_context(
                httpx.AsyncClient(
                    base_url=url,
                    timeout=35,
                    limits=httpx.Limits(
                        max_connections=workers // 50 + 10,
                        max_keepalive_connections=workers // 50 + 10,
                    ),
                )
            )
            for _ in range(50)
        ]

        probe_client = await clients_stack.enter_async_context(
            httpx.AsyncClient(base_url=url, timeout=35)
        )
        signed_client = await clients_stack.enter_async_context(
            httpx.AsyncClient(base_url=url, cookies=admin, timeout=35)
        )
        direct_client = await clients_stack.enter_async_context(
            httpx.AsyncClient(base_url=origin, timeout=35)
        )

        async def call(kind: str, address: str, **kwargs: Any) -> httpx.Response | None:
            call_started = time.monotonic()
            headers = {"x-forwarded-for": address, **kwargs.pop("headers", {})}
            if kind in CONTROL_PROBES:
                headers["x-demo-probe"] = kind
            try:
                client = (
                    direct_client
                    if kind == "api_direct"
                    else signed_client
                    if kind == "signed_query"
                    else probe_client
                    if kind in CONTROL_PROBES
                    else clients[int(address.rsplit(".", 1)[1]) % len(clients)]
                )
                response = await client.request(headers=headers, **kwargs)
            except httpx.HTTPError as error:
                transport_errors[type(error).__name__] += 1
                if kind in CONTROL_PROBES:
                    probe_failures[f"{kind}:unclassified:{type(error).__name__}"] += 1
                    print(
                        json.dumps(
                            {
                                "stage": "probe",
                                "time": datetime.now(UTC)
                                .isoformat()
                                .replace("+00:00", "Z"),
                                "kind": kind,
                                "elapsed_ms": (time.monotonic() - call_started) * 1000,
                                "error": type(error).__name__,
                            }
                        ),
                        flush=True,
                    )
                if kind in CONTROL_PROBES:
                    probe_events.append(
                        {
                            "kind": kind,
                            "seconds": time.monotonic() - started,
                            "status": "error",
                        }
                    )
                if isinstance(error, httpx.ConnectError) and kind not in CONTROL_PROBES:
                    await asyncio.sleep(0.05)
                answered[f"{kind}:transport_error"] += 1
                return None
            answered[f"{kind}:{response.status_code}"] += 1
            if kind in CONTROL_PROBES:
                probe_events.append(
                    {
                        "kind": kind,
                        "seconds": time.monotonic() - started,
                        "status": response.status_code,
                        "code": json.loads(refusal_shape(response))["code"]
                        if not response.is_success
                        else None,
                    }
                )
            if kind in CONTROL_PROBES:
                print(
                    json.dumps(
                        {
                            "stage": "probe",
                            "time": datetime.now(UTC)
                            .isoformat()
                            .replace("+00:00", "Z"),
                            "kind": kind,
                            "elapsed_ms": (time.monotonic() - call_started) * 1000,
                            "status": response.status_code,
                            "request_id": response.headers.get("x-request-id"),
                            "refusal": json.loads(refusal_shape(response))
                            if not response.is_success
                            else None,
                        }
                    ),
                    flush=True,
                )
            if not response.is_success:
                refusals[refusal_shape(response)] += 1
                if kind in CONTROL_PROBES:
                    shape = json.loads(refusal_shape(response))
                    cause = "unclassified"
                    if kind == "dirty_key" and shape["code"] == "demo_auth_limited":
                        cause = "address_failure_window"
                    probe_failures[
                        json.dumps(
                            {"kind": kind, "cause": cause, **shape}, sort_keys=True
                        )
                    ] += 1
            if kind in latencies and response.status_code == 200:
                latencies[kind].append((time.monotonic() - call_started) * 1000)
            return response

        async def worker(index: int) -> None:
            nonlocal csv
            address_index = index % 500
            address = f"198.18.{address_index // 250}.{address_index % 250 + 1}"
            count = index
            requests = traffic_mix(index, origin, csv, preview)
            while time.monotonic() < until:
                kind, arguments = requests[count % len(requests)]
                count += 1
                if kind == "csv":
                    arguments = {**arguments, "url": csv}
                response = await call(kind, address, **arguments)
                if (
                    kind == "query"
                    and index % 3 == 0
                    and response is not None
                    and response.status_code == 200
                ):
                    csv = httpx.URL(response.json()["csv_url"]).raw_path.decode()

        async def probe() -> None:
            failures = 0

            async def one(kind: str, address: str, **kwargs: Any) -> None:
                nonlocal failures
                response = await call(kind, address, **kwargs)
                status = response.status_code if response is not None else "error"
                probes[f"{kind}:{status}"] += 1
                if kind == "proxy_ping":
                    failures = 0 if status == 200 else failures + 1

            while time.monotonic() < until:
                await asyncio.gather(
                    one(
                        "clean_key",
                        "203.0.113.249",
                        method="GET",
                        url=f"/api/v1/datasets/{DATASET}",
                        headers={"authorization": "Bearer " + key},
                    ),
                    one(
                        "dirty_key",
                        "203.0.113.250",
                        method="GET",
                        url=f"/api/v1/datasets/{DATASET}",
                        headers={"authorization": "Bearer " + key},
                    ),
                    one(
                        "signed_query",
                        "203.0.113.248",
                        method="POST",
                        url="/api/v1/query",
                        headers={"origin": origin},
                        json={"dataset": DATASET, "aql": NORMAL},
                    ),
                    one(
                        "anonymous_page", "203.0.113.245", method="GET", url="/catalog"
                    ),
                    one(
                        "anonymous_query",
                        "203.0.113.244",
                        method="POST",
                        url="/api/v1/query",
                        json={"dataset": DATASET, "aql": NORMAL},
                    ),
                    one(
                        "anonymous_preview",
                        "203.0.113.243",
                        method="GET",
                        url=preview,
                    ),
                    one(
                        "proxy_ping",
                        "203.0.113.247",
                        method="GET",
                        url="/ping",
                        timeout=3,
                    ),
                    one("api_direct", "203.0.113.246", method="GET", url="/health"),
                )
                if failures >= 3:
                    raise FloodAbortedError(
                        "proxy_ping failed for three consecutive cycles"
                    )
                await asyncio.sleep(min(3, max(0, until - time.monotonic())))

        async def junk_address() -> None:
            while time.monotonic() < until:
                await call(
                    "dirty_junk",
                    "203.0.113.250",
                    method="GET",
                    url=f"/api/v1/datasets/{DATASET}",
                    headers={"authorization": "Bearer junk"},
                )

        async def slow_clients(index: int, body: bool) -> None:
            target = httpx.URL(url if body else origin)
            kind = "slow_body" if body else "slow"
            while time.monotonic() < until:
                try:
                    reader, writer = await asyncio.open_connection(
                        target.host, target.port
                    )
                except OSError as error:
                    transport_errors[type(error).__name__] += 1
                    answered[f"{kind}:transport_error"] += 1
                    await asyncio.sleep(0.05)
                    continue
                message = (
                    (
                        "POST /api/v1/query HTTP/1.1\r\n"
                        f"Host: {httpx.URL(origin).netloc.decode()}\r\n"
                        f"X-Forwarded-For: 198.19.2.{index + 1}\r\n"
                        "Content-Type: application/json\r\n"
                        "Content-Length: 1000000\r\n\r\n{"
                    )
                    if body
                    else "GET / HTTP/1.1\r\nHost: demo\r\nX-Slow: "
                )
                body_started = time.monotonic()
                writer.write(message.encode())
                await writer.drain()
                try:
                    reply = await asyncio.wait_for(reader.read(4096), 20)
                    refusal = slow_refusal(reply)
                    if body:
                        response = {
                            **(
                                json.loads(refusal)
                                if refusal
                                else {"status": None, "code": None}
                            ),
                            "elapsed_seconds": time.monotonic() - body_started,
                        }
                        slow_body_responses.append(response)
                        slow_body_outcomes[slow_body_outcome(response)] += 1
                    if refusal is not None:
                        if not body:
                            refusals[refusal] += 1
                        slow_statuses[f"{kind}:{json.loads(refusal)['status']}"] += 1
                    answered[f"{kind}:closed"] += 1
                except TimeoutError:
                    if body:
                        slow_body_outcomes["held"] += 1
                    answered[f"{kind}:held"] += 1
                    slow_held.append(
                        {"kind": kind, "began_seconds": body_started - started}
                    )
                finally:
                    writer.close()
                    await writer.wait_closed()

        async def progress() -> None:
            while time.monotonic() < until:
                await asyncio.sleep(min(10, max(0, until - time.monotonic())))
                print(
                    json.dumps(
                        {
                            "stage": "flood",
                            "elapsed": round(time.monotonic() - started),
                            "answered": sum(answered.values()),
                            "probes": dict(probes),
                        }
                    ),
                    flush=True,
                )

        async def recover_at_stop() -> dict[str, Any]:
            await asyncio.sleep(max(0, until - time.monotonic()))
            return await asyncio.to_thread(recover, url, started=until)

        try:
            async with asyncio.TaskGroup() as tasks:
                recovery = tasks.create_task(recover_at_stop())
                for index in range(workers):
                    tasks.create_task(worker(index))
                tasks.create_task(probe())
                tasks.create_task(progress())
                tasks.create_task(junk_address())
                for index in range(8):
                    tasks.create_task(slow_clients(index, index >= 4))
        except* FloodAbortedError as failure:
            abort_reason = str(failure.exceptions[0])
        recovered = (
            recovery.result()
            if abort_reason is None
            else {"seconds": None, "errors": []}
        )

    return {
        "probe_events": probe_events,
        "abort_reason": abort_reason,
        "recovery": recovered,
        "recovery_seconds": recovered["seconds"],
        "answered": dict(answered),
        "probes": dict(probes),
        "refusal_shapes": dict(refusals),
        "transport_error_types": dict(transport_errors),
        "slow_client_statuses": dict(slow_statuses),
        "slow_body_outcomes": {
            kind: slow_body_outcomes[kind]
            for kind in (
                "refused",
                "closed",
                "request_timeout_408",
                "unexpected_5xx",
                "held",
            )
        },
        "slow_body_responses": slow_body_responses,
        "slow_held": slow_held,
        "probe_failures": dict(probe_failures),
        "p95_ms": {kind: percentile(values) for kind, values in latencies.items()},
        "answered_total": sum(answered.values()),
        "elapsed_seconds": time.monotonic() - started,
        "drive_seconds": seconds,
    }


def prepare_demo(root: Path) -> None:
    # The checked public fixture has no paid provider.
    settings = root / "stack.yml"
    settings.write_text(
        re.sub(
            r"^search:\n(?:[ \t].*(?:\n|$))*",
            "",
            settings.read_text(),
            flags=re.MULTILINE,
        )
    )

    # Alertmanager takes plain http only to host.docker.internal; nothing answers.
    receiver = root / ".metrics_book/state/dev/receiver.env"
    receiver.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    receiver.write_text("ALERT_WEBHOOK_URL=http://host.docker.internal:9/\n")
    receiver.chmod(0o600)

    # The demo uses mb init plus the template, which declare no project keys.
    secrets = root / "secrets.yml"
    entries = yaml.safe_load(secrets.read_text())
    secrets.write_text(
        yaml.safe_dump(
            [
                entry
                for entry in entries
                if entry["name"] != "REPORT_PREVIEW_PRIVATE_JWK"
            ],
            sort_keys=False,
        )
    )


def select_preview(shell: object) -> str:
    if not isinstance(shell, dict) or not isinstance(shell.get("groups"), list):
        raise RuntimeError("preview_page_catalog_invalid: expected shell groups")
    paths = []
    for group in shell["groups"]:
        if not isinstance(group, dict) or not isinstance(group.get("pages"), list):
            raise RuntimeError("preview_page_catalog_invalid: expected group pages")
        for page in group["pages"]:
            if not isinstance(page, dict) or not isinstance(page.get("path"), str):
                raise RuntimeError("preview_page_catalog_invalid: expected page paths")
            paths.append(page["path"])
    if PAGE not in paths:
        raise RuntimeError(f"preview_page_missing: {PAGE}; traffic was not started")
    return PREVIEW


async def wait_for_preview(
    url: str,
    preview: dict[str, Any],
    *,
    seconds: float = 60,
    pause: float = 1,
) -> None:
    started = time.monotonic()
    preview.update(rendered=False, preflight_responses={})
    responses: Counter[str] = Counter()
    refusals: Counter[str] = Counter()
    try:
        async with (
            asyncio.timeout(seconds),
            httpx.AsyncClient(base_url=url, timeout=5, trust_env=False) as client,
        ):
            while True:
                try:
                    reply = await client.get(
                        preview["path"],
                        headers={"x-forwarded-for": "203.0.113.223"},
                    )
                    preview["preflight_status"] = reply.status_code
                    responses[str(reply.status_code)] += 1
                    if not reply.is_success:
                        refusals[refusal_shape(reply)] += 1
                    if reply.status_code == 200:
                        preview["rendered"] = True
                        return
                except httpx.HTTPError as error:
                    responses[type(error).__name__] += 1
                await asyncio.sleep(pause)
    except TimeoutError as error:
        raise RuntimeError(
            f"preview_not_ready: {preview['path']} did not answer 200 within "
            f"{seconds}s; traffic was not started. "
            "Inspect preview_setup in the artifact."
        ) from error
    finally:
        preview["preflight_responses"] = dict(responses)
        preview["preflight_refusal_shapes"] = dict(refusals)
        preview["wait_seconds"] = time.monotonic() - started


PREVIEW_RUN_LIMIT = 32
PREVIEW_STEP_LIMIT = 96
PREVIEW_ROW_LIMIT_PER_KIND = 64
PREVIEW_TEXT_BYTES = 256
PREVIEW_DIAGNOSTICS_BYTES = 1024 * 1024
PREVIEW_CODES = ", ".join(
    f"'{code}'"
    for code in sorted(
        FAILURE_CODES
        | {"preview_no_audience_role", "preview_entity_invalid", "preview_entity_empty"}
    )
)
PREVIEW_DIAGNOSTICS = f"""with
        recent_runs as (
            select id, case when octet_length(job)<={PREVIEW_TEXT_BYTES}
                then job end as job, status,
                case when octet_length(git_sha)<={PREVIEW_TEXT_BYTES}
                then git_sha end as git_sha, started_at, finished_at
            from run order by started_at desc,id desc limit {PREVIEW_RUN_LIMIT}
        ),
        recent_steps as (
            select id, run_id, case when octet_length(name)<={PREVIEW_TEXT_BYTES}
                then name end as name, status, started_at, wall_ms,
                case when detail->>'code' in ({PREVIEW_CODES})
                    then detail->>'code' end as code
            from run_step where kind='preview' order by id desc
            limit {PREVIEW_STEP_LIMIT}
        ),
        recent_previews as (
            (select 'page' as kind,page_path as path,role,theme,
                octet_length(png) as bytes,rendered_at,run_id from page_preview
                order by rendered_at desc,page_path,role,theme
                limit {PREVIEW_ROW_LIMIT_PER_KIND})
            union all
            (select 'report',report_path,role,theme,
                octet_length(png),rendered_at,run_id from report_preview
                order by rendered_at desc,report_path,role,theme
                limit {PREVIEW_ROW_LIMIT_PER_KIND})
        )
        select json_build_object(
            'counts',json_build_object(
                'runs',(select count(*) from run),
                'steps',(select count(*) from run_step where kind='preview'),
                'failed_attempts',(select count(*) from run_step
                    where kind='preview' and status='failed'),
                'page_rows',(select count(*) from page_preview),
                'report_rows',(select count(*) from report_preview)),
            'runs',(select coalesce(
                json_agg(recent_runs order by started_at desc,id desc), '[]')
                from recent_runs),
            'steps',(select coalesce(json_agg(recent_steps order by id desc),
                '[]') from recent_steps),
            'rows',(select coalesce(json_agg(json_build_object(
                'kind',p.kind,
                'path',case when octet_length(p.path)<={PREVIEW_TEXT_BYTES}
                    then p.path end,
                'role',case when octet_length(p.role)<={PREVIEW_TEXT_BYTES}
                    then p.role end,'theme',p.theme,
                'bytes',p.bytes,'rendered_at',p.rendered_at,
                'run_id',p.run_id,'git_sha',
                    case when octet_length(r.git_sha)<={PREVIEW_TEXT_BYTES}
                    then r.git_sha end,'run_status',r.status)
                order by p.kind,p.path,p.role,p.theme), '[]')
                from recent_previews p join run r on r.id=p.run_id))"""


def preview_diagnostics(stack: E2eStack) -> dict[str, Any]:
    snapshot: dict[str, Any] = database(stack, PREVIEW_DIAGNOSTICS)
    snapshot["captured_at"] = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    if len(json.dumps(snapshot).encode("utf-8")) > PREVIEW_DIAGNOSTICS_BYTES:
        raise ValueError("preview diagnostics exceeds its byte limit")
    return snapshot


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=300)
    parser.add_argument("--workers", type=int, default=500)
    parser.add_argument(
        "--output",
        type=Path,
        default=CORE_ROOT
        / ".metrics_book/state"
        / f"demo-{datetime.now(UTC):%Y%m%dT%H%M%SZ}.json",
    )
    args = parser.parse_args()
    if not args.output.resolve().is_relative_to(CORE_ROOT / ".metrics_book/state"):
        parser.error("--output must be inside this worktree's .metrics_book/state")
    try:
        with owned_run():
            flood(args)
    except Exception as error:
        print(json.dumps({"error": diagnostic_code(error), "output": str(args.output)}))
        raise SystemExit(1) from None


def flood(args: argparse.Namespace) -> None:
    state = CORE_ROOT / ".metrics_book/state/demo-flood"
    state.mkdir(parents=True, exist_ok=True)
    parent = Path(tempfile.mkdtemp(dir=state))
    root = make_project(parent, "duckdb")
    prepare_demo(root)

    proxy_name = e2e_name("flood", "proxy")
    report: dict[str, Any] = {
        "who": {"machine": os.uname().nodename, "run": parent.name, "pid": os.getpid()},
        "source_sha": run(["git", "rev-parse", "HEAD"]).strip(),
        "source_dirty": bool(run(["git", "status", "--porcelain"]).strip()),
        "when": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "workers": args.workers,
        "addresses": min(args.workers, 500),
        "other_containers": run(
            ["docker", "ps", "--format", "{{.Names}}"]
        ).splitlines(),
        "host_load": os.getloadavg(),
        "host_processes": dict(
            Counter(
                Path(line).name for line in run(["ps", "-axo", "comm="]).splitlines()
            )
        ),
        "docker_capacity": run(
            ["docker", "info", "--format", "{{.NCPU}} CPUs, {{.MemTotal}} bytes"]
        ).strip(),
    }
    stop = threading.Event()
    sampler: threading.Thread | None = None
    stack: E2eStack | None = None
    diagnostics = ExitStack()
    sampling_errors: list[str] = []
    preflight_refusals: Counter[str] = Counter()

    def observe_refusal(response: httpx.Response) -> None:
        if not response.is_success:
            response.read()
            preflight_refusals[refusal_shape(response)] += 1

    hooks = {"response": [observe_refusal]}
    try:
        compose_path = root / "compose.yml"
        compose = yaml.safe_load(compose_path.read_text())
        for name in ("api", "jobs"):
            compose["services"][name]["environment"]["ALLOW_ANONYMOUS_ACCESS"] = "1"
        compose["services"]["api"]["environment"]["TRUSTED_PROXIES"] = "127.0.0.1"
        compose_path.write_text(yaml.safe_dump(compose, sort_keys=False))
        (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
        accounts_path = root / "access/service_accounts.yml"
        accounts = yaml.safe_load(accounts_path.read_text())
        accounts[-1]["roles"] = ["viewer"]
        accounts_path.write_text(yaml.safe_dump(accounts, sort_keys=False))
        dev_up(root, with_monitoring=True)
        stack = E2eStack(root, "duckdb", parent / "credentials")
        built = stack.run_job("chain")
        report["preview_setup_after_chain"] = preview_diagnostics(stack)
        if built.status != "passed":
            report["setup_job_cgroup"] = stack.jobs_python(
                "import json,pathlib; root=pathlib.Path('/sys/fs/cgroup'); "
                "names=['memory.current','memory.peak','memory.max','memory.events']; "
                "print(json.dumps({name:(root/name).read_text() for name in names}))"
            )
            report["shared_load_at_failure"] = run(
                [
                    "docker",
                    "stats",
                    "--no-stream",
                    "--format",
                    "{{.Name}} {{.MemUsage}} {{.CPUPerc}}",
                ]
            ).splitlines()
            raise RuntimeError("chain failed; inspect its recorded status")
        start_proxy(proxy_name, stack.networks()["edge"]["Name"], parent)
        proxy_ip = run(
            [
                "docker",
                "inspect",
                "--format",
                "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                proxy_name,
            ]
        ).strip()
        compose["services"]["api"]["environment"]["TRUSTED_PROXIES"] = proxy_ip
        compose_path.write_text(yaml.safe_dump(compose, sort_keys=False))
        stack.compose("up", "--detach", "--wait", "api")
        port = run(["docker", "port", proxy_name, "8080/tcp"]).strip().split(":")[-1]
        url = "http://127.0.0.1:" + port
        with httpx.Client(base_url=url, timeout=40, event_hooks=hooks) as admin:
            signed = admin.post(
                "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
            )
            if signed.status_code != 200:
                raise RuntimeError(f"dev sign-in: {signed.status_code}")
            key = admin.post(
                "/api/v1/admin/service-accounts/e2e_connector/api-keys",
                headers={"origin": stack.url},
                json={"expires_in_days": 1},
            ).json()["key"]
            shell = admin.get("/api/v1/shell")
            shell.raise_for_status()
            preview = select_preview(shell.json())
            seeded = admin.post(
                "/api/v1/query",
                headers={"origin": stack.url},
                json={"dataset": DATASET, "aql": NORMAL},
            )
            if seeded.status_code != 200:
                raise RuntimeError(f"signed query: {seeded.status_code}")
            # An anonymous result owns the CSV the traffic mix downloads.
            with httpx.Client(base_url=url, timeout=35, event_hooks=hooks) as anonymous:
                created = anonymous.post(
                    "/api/v1/query",
                    json={"dataset": DATASET, "aql": CSV_QUERY, "limit": 5000},
                )
                if created.status_code != 200:
                    raise RuntimeError(f"anonymous query: {created.status_code}")
                csv = httpx.URL(created.json()["csv_url"]).raw_path.decode()
                download = anonymous.get(csv)
                if download.status_code != 200:
                    raise RuntimeError(f"CSV seed failed: {download.status_code}")
                # A real quota boundary proves Traefik preserves simulated addresses.
                first = Counter(
                    anonymous.get(
                        "/", headers={"x-forwarded-for": "198.19.1.1"}
                    ).status_code
                    for _ in range(121)
                )
                other = anonymous.get(
                    "/", headers={"x-forwarded-for": "198.19.1.2"}
                ).status_code
                report["proxy_address_check"] = {"first": dict(first), "other": other}
                if first != {200: 120, 429: 1} or other != 200:
                    raise RuntimeError(
                        "The proxy did not preserve independent client allowances"
                    )
                report["csv_seed"] = {
                    "rows": created.json()["total_rows"],
                    "bytes": len(download.content),
                }
                report["previews"] = {"path": preview}
                report["preview_api_git_sha"] = anonymous.get("/health").json()[
                    "git_sha"
                ]
                asyncio.run(wait_for_preview(url, report["previews"]))
                report["shape_probes"] = []
                for index, shape in enumerate(SHAPES):
                    started = time.monotonic()
                    reply = anonymous.post(
                        "/api/v1/query",
                        headers={"x-forwarded-for": f"203.0.113.{index + 220}"},
                        json={"dataset": DATASET, "aql": shape, "limit": 5000},
                    )
                    report["shape_probes"].append(
                        {
                            "index": index,
                            "status": reply.status_code,
                            "wall_ms": (time.monotonic() - started) * 1000,
                        }
                    )
            report["series_before"] = stack.jobs_python(SERIES)
            report["postgres_settings"] = database(
                stack,
                "select json_build_object('autovacuum_naptime', "
                "current_setting('autovacuum_naptime'))",
            )
            if report["postgres_settings"]["autovacuum_naptime"] != "15s":
                raise RuntimeError("The flood requires autovacuum_naptime=15s")
            report["before"] = database(stack, GROWTH)
            report["disk_before"] = stack.jobs_python(DISK)
            sample_started = time.monotonic()
            report["storage_samples"] = [
                {
                    "seconds": 0,
                    **report["before"],
                    "filesystem": report["disk_before"],
                    "host_load": os.getloadavg(),
                    "proxy_memory_bytes": None,
                }
            ]
            containers = sampled_containers(stack.containers())
            containers["proxy_fixture"] = run(
                ["docker", "inspect", "--format", "{{.Id}}", proxy_name]
            ).strip()
            report["containers"] = {
                name: {**inspect(identifier), "peak_memory_bytes": 0}
                for name, identifier in containers.items()
            }

            def sample_containers() -> None:
                next_storage = sample_started + 60
                while not stop.is_set():
                    proxy_memory = 0
                    if inspect(containers["api"])["health"] == "unhealthy":
                        report["api_unhealthy"] = True
                    lines = run(
                        [
                            "docker",
                            "stats",
                            "--no-stream",
                            "--format",
                            "{{.ID}} {{.MemUsage}}",
                            *containers.values(),
                        ]
                    ).splitlines()
                    for line in lines:
                        identifier, used, *_ = line.split()
                        units = {"GiB": 1024**3, "MiB": 1024**2, "KiB": 1024, "B": 1}
                        size = next(
                            float(used.removesuffix(unit)) * factor
                            for unit, factor in units.items()
                            if used.endswith(unit)
                        )
                        for name, container in containers.items():
                            if container.startswith(identifier):
                                if name == "proxy_fixture":
                                    proxy_memory = int(size)
                                report["containers"][name]["peak_memory_bytes"] = max(
                                    report["containers"][name]["peak_memory_bytes"],
                                    int(size),
                                )
                    if time.monotonic() >= next_storage:
                        reading = database(stack, GROWTH)
                        reading["seconds"] = round(time.monotonic() - sample_started, 1)
                        reading["time"] = (
                            datetime.now(UTC).isoformat().replace("+00:00", "Z")
                        )
                        reading["filesystem"] = stack.jobs_python(DISK)
                        reading["host_load"] = os.getloadavg()
                        reading["proxy_memory_bytes"] = proxy_memory
                        report["storage_samples"].append(reading)
                        print(json.dumps({"stage": "storage", **reading}), flush=True)
                        next_storage += 60
                    stop.wait(1)

            def sample() -> None:
                try:
                    sample_containers()
                except Exception as error:
                    sampling_errors.append(diagnostic_code(error))

            diagnostics.enter_context(
                final_diagnostics(report, containers, args.output.with_suffix(""))
            )
            sampler = threading.Thread(target=sample)
            sampler.start()
            drive_started = time.time()
            report.update(
                asyncio.run(
                    attack(
                        url,
                        stack.url,
                        admin.cookies,
                        key,
                        csv,
                        args.seconds,
                        args.workers,
                        preview,
                    )
                )
            )
            drive_ended = time.time()
            report["previews"]["traffic_responses"] = {
                key: count
                for key, count in report["answered"].items()
                if key.startswith("preview:")
            }
            report["after"] = database(stack, GROWTH)
            report["disk_after"] = stack.jobs_python(DISK)
            report["series_after"] = stack.jobs_python(SERIES)
            report["storage_samples"].append(
                {
                    "seconds": round(time.monotonic() - sample_started, 1),
                    **report["after"],
                    "filesystem": report["disk_after"],
                }
            )
            report["plateau"] = storage_fit(report["storage_samples"])
            report["pool_waits"] = None
            for name, identifier in containers.items():
                final = inspect(identifier)
                report["containers"][name]["restart_delta"] = (
                    final["restarts"] - report["containers"][name]["restarts"]
                )
                report["containers"][name]["oom"] = final["oom"]
            stop.set()
            sampler.join()
            report["sampling_errors"] = sampling_errors
            # After the samplers stop, so the wait adds no idle storage minutes.
            # The window holding the drive's end closes within a minute of it
            # and a scrape reads it within 30 s more; lag can delay both.
            try:
                deadline = drive_ended + 150
                while True:
                    try:
                        rows = event_loop_delay_minutes(
                            stack.jobs_python(
                                LOOP_DELAY,
                                str(round(time.time() - drive_started + 120)),
                            ),
                            drive_started,
                            drive_ended,
                        )
                    except NoDelayWindowError:
                        if time.time() > deadline:
                            raise
                        rows = []
                    if rows and covers_drive_end(rows, drive_ended):
                        break
                    if time.time() > deadline:
                        raise ValueError(
                            "the drive's last event-loop delay minute never arrived"
                        )
                    time.sleep(15)
            except Exception as error:
                report.setdefault("diagnostic_errors", []).append(
                    f"event_loop_delay: {diagnostic_code(error)}"
                )
            else:
                report["event_loop_delay_ms"] = rows
            report["bars"] = {
                **availability_bars(report),
                "duration_at_least_5m": args.seconds >= 300,
                "workers_at_least_500": args.workers >= 500,
                "storage_plateau_30m": args.seconds >= 1800
                and report["plateau"]["passed"],
                "diagnostics_complete": diagnostics_complete(report),
                "page_and_query_answered": all(
                    value is not None for value in report["p95_ms"].values()
                ),
                "no_paid_search": report["after"]["spend_rows"]
                == report["before"]["spend_rows"],
                "series_bounded": not report["series_after"]["client_address_label"],
                "slow_connections_closed": all(
                    report["answered"].get(f"{kind}:held", 0) == 0
                    for kind in ("slow", "slow_body")
                ),
                "recovery_under_60s_from_stop": report["recovery_seconds"] is not None
                and report["recovery_seconds"] < 60,
            }
            report["passed"] = all(report["bars"].values())
    except Exception as error:
        report["error"] = diagnostic_code(error)
        report["passed"] = False
        raise
    finally:
        if stack is not None:
            try:
                report["preview_setup"] = preview_diagnostics(stack)
            except Exception as error:
                report.setdefault("diagnostic_errors", []).append(
                    f"preview_setup: {diagnostic_code(error)}"
                )
                report["passed"] = False
        diagnostics.close()
        preflight_refusals.update(
            report.get("previews", {}).get("preflight_refusal_shapes", {})
        )
        report["preflight_refusal_shapes"] = dict(preflight_refusals)
        if "bars" in report:
            report["bars"].update(availability_bars(report))
            report["bars"]["diagnostics_complete"] = diagnostics_complete(report)
            report["passed"] = all(report["bars"].values())
        stop.set()
        if sampler is not None:
            sampler.join()
        report["sampling_errors"] = sampling_errors
        if args.seconds >= 1800 and report.get("storage_samples"):
            report["plateau"] = storage_fit(report["storage_samples"])
        report["preflight_refusal_shapes"] = dict(preflight_refusals)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n")
        if run(
            [
                "docker",
                "ps",
                "--all",
                "--filter",
                f"name=^{proxy_name}$",
                "--format",
                "{{.ID}}",
            ]
        ).strip():
            run(["docker", "rm", "--force", proxy_name])
        tear_down(root)
        shutil.rmtree(parent)
    print(
        json.dumps(
            {
                "passed": report["passed"],
                "bars": report.get("bars"),
                "output": str(args.output),
            }
        )
    )
    if not report["passed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
