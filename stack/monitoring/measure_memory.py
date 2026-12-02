"""Measure a test-owned monitoring profile on a shared host."""

from __future__ import annotations

import argparse
import importlib
import json
import math
import os
import secrets
import signal
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from types import FrameType
from typing import Any, Literal, NoReturn

import host_metrics
import httpx
import prepare_store
import probe

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SERVICES = (
    "victoriametrics",
    "vmalert",
    "alertmanager",
    "node_exporter",
    "postgres_exporter",
    "gatus",
)
HEADROOM_BYTES = 1024**3
FailureCode = Literal[
    "frame_late",
    "missing_sample",
    "oom",
    "restart",
    "workload_failed",
    "teardown_failed",
    "interrupted",
]


class MeasurementError(Exception):
    def __init__(
        self,
        message: str,
        *,
        code: FailureCode = "missing_sample",
        stage: str | None = None,
        service: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code, self.stage, self.service = code, stage, service


def record_failure(
    report: dict[str, Any], error: BaseException, *, stage: str, service: str | None
) -> None:
    report["status"] = "failed"
    report["failure"] = {
        "code": error.code
        if isinstance(error, MeasurementError)
        else "interrupted"
        if isinstance(error, (KeyboardInterrupt, SystemExit))
        else "workload_failed"
        if stage == "workload"
        else "missing_sample",
        "stage": (error.stage or stage)
        if isinstance(error, MeasurementError)
        else stage,
        "service": (error.service or service)
        if isinstance(error, MeasurementError)
        else service,
    }


@dataclass(frozen=True)
class ServiceSample:
    total_bytes: int
    working_set_bytes: int
    cpu_seconds: Decimal
    oom: int
    restarts: int


@dataclass(frozen=True)
class Frame:
    timestamp: str
    offset_seconds: float
    phase: str
    services: dict[str, ServiceSample]
    host: dict[str, int]
    telemetry: dict[str, Any]
    lag_seconds: float = 0


def terminate(signum: int, frame: FrameType | None) -> NoReturn:
    raise SystemExit(128 + signum)


def summarize_others(rows: Sequence[tuple[str, str]], project: str) -> dict[str, Any]:
    images = Counter(image for label, image in rows if label != project)
    return {
        "container_count": sum(images.values()),
        "images": dict(sorted(images.items())),
    }


def coexistence(project: str) -> dict[str, Any]:
    output = host_metrics.docker(
        [
            "docker",
            "ps",
            "--format",
            '[{{json (.Label "com.docker.compose.project")}},{{json .Image}}]',
        ]
    )
    return summarize_others(
        [tuple(json.loads(line)) for line in output.splitlines()], project
    )


@contextmanager
def record_coexistence(project: str, measurement: dict[str, Any]) -> Iterator[None]:
    measurement["other_containers_start"] = coexistence(project)
    try:
        yield
    finally:
        pending = sys.exception()
        try:
            measurement["other_containers_end"] = coexistence(project)
        except Exception:
            measurement["other_containers_end"] = {
                "container_count": None,
                "images": None,
                "failure": "missing_sample",
            }
            if pending is None:
                raise


def megabytes(value: int | Decimal) -> Decimal:
    return Decimal(value) / 1000000


def mebibytes(value: int | Decimal) -> Decimal:
    return Decimal(value) / 1048576


def statistics(values: Sequence[int | Decimal]) -> dict[str, Decimal]:
    ordered = sorted(Decimal(value) for value in values)
    middle = len(ordered) // 2
    return {
        "median": (ordered[middle] + ordered[(len(ordered) - 1) // 2]) / 2,
        "p95": ordered[math.ceil(len(ordered) * 0.95) - 1],
        "max": ordered[-1],
    }


def evaluate(frames: list[Frame], *, expected_frames: int) -> dict[str, Any]:
    """Refuse incomplete or unsafe evidence before calculating common-time totals."""
    if not frames or len(frames) != expected_frames:
        raise MeasurementError("missing timestamp: rerun the complete measurement")
    if len({frame.timestamp for frame in frames}) != expected_frames:
        raise MeasurementError("duplicate timestamp: rerun the measurement")
    for frame in frames:
        if set(frame.services) != set(SERVICES):
            raise MeasurementError(
                "missing service: all six are required at each timestamp"
            )
        if frame.host["oom_kill"]:
            raise MeasurementError("host OOM", code="oom", service="host")
        for name, sample in frame.services.items():
            if sample.oom or sample.restarts:
                raise MeasurementError(
                    "OOM or restart",
                    code="oom" if sample.oom else "restart",
                    service=name,
                )
    fields = ("total_bytes", "working_set_bytes", "cpu_seconds")
    services: dict[str, dict[str, Any]] = {}
    totals = {}
    for field in fields:
        per_service = {
            name: [getattr(frame.services[name], field) for frame in frames]
            for name in SERVICES
        }
        totals[field] = statistics(
            [
                sum(getattr(frame.services[name], field) for name in SERVICES)
                for frame in frames
            ]
        )
        for name, values in per_service.items():
            services.setdefault(name, {})[field] = statistics(values)
    working_set = totals["working_set_bytes"]
    peak = working_set["max"]
    safe = min(frame.host["available_bytes"] for frame in frames) >= HEADROOM_BYTES
    safe = (
        safe
        and max(f.host["swap_used_bytes"] for f in frames)
        <= frames[0].host["swap_used_bytes"]
    )
    return {
        "services": services,
        "summed_per_timestamp": totals,
        "estimate_basis": "maximum summed working set, decimal MB",
        "peak_mb": megabytes(peak),
        "peak_mib": mebibytes(peak),
        "estimate_hit": 350000000 <= peak <= 450000000,
        "safe_headroom": safe,
        "headroom_floor_bytes": HEADROOM_BYTES,
        "host": {
            key: statistics([f.host[key] for f in frames]) for key in frames[0].host
        },
        "series": statistics([f.telemetry["active_series"] for f in frames]),
        "disk_first_bytes": frames[0].telemetry["disk_bytes"],
        "disk_last_bytes": frames[-1].telemetry["disk_bytes"],
        "disk_growth_bytes": frames[-1].telemetry["disk_bytes"]
        - frames[0].telemetry["disk_bytes"],
    }


def select_inventory(
    rows: Sequence[tuple[str, str, str]],
    project: str,
    *,
    expected: dict[str, str] | None = None,
) -> dict[str, str]:
    result = {}
    for label, service, identifier in rows:
        if label != project:
            continue
        host_metrics.canonical_id(identifier)
        host_metrics.service_label(service)
        if service in result:
            raise MeasurementError("duplicate fixture service label")
        result[service] = identifier
    if expected is not None and result != expected:
        raise MeasurementError(
            "fixture containers changed during measurement", code="restart"
        )
    return result


def inventory(
    project: str, *, expected: dict[str, str] | None = None
) -> dict[str, str]:
    host_metrics.service_label(project)
    output = host_metrics.docker(
        [
            "docker",
            "ps",
            "--all",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--format",
            '[{{json (.Label "com.docker.compose.project")}},'
            '{{json (.Label "com.docker.compose.service")}},{{json .ID}}]',
        ]
    )
    return select_inventory(
        [tuple(json.loads(row)) for row in output.splitlines()],
        project,
        expected=expected,
    )


def read_cgroups(observer: str, paths: dict[str, str]) -> dict[str, ServiceSample]:
    script = """set -eu
for path do
  cat "$path/memory.current"
  cat "$path/memory.stat"
  printf '\\nCPU\\n'
  cat "$path/cpu.stat"
  printf '\\nEVENTS\\n'
  cat "$path/memory.events"
  printf '\\nEND\\n'
done"""
    blocks = probe.execute(
        observer, "sh", "-c", script, "sample", *paths.values()
    ).split("\nEND\n")
    if len(blocks) != len(SERVICES) + 1 or blocks[-1].strip():
        raise MeasurementError("missing or extra cgroup block")
    result = {}
    for name, block in zip(paths, blocks[:-1], strict=True):
        memory, cpu, events = (
            block.strip().replace("\nEVENTS\n", "\nCPU\n").split("\nCPU\n")
        )
        total, *rows = memory.splitlines()
        counters = dict(line.split() for line in rows)
        event_counts = dict(line.split() for line in events.splitlines())
        cpu_counts = dict(line.split() for line in cpu.splitlines())
        result[name] = ServiceSample(
            int(total),
            max(0, int(total) - int(counters["inactive_file"])),
            Decimal(cpu_counts["usage_usec"]) / 1000000,
            int(event_counts["oom"]) + int(event_counts["oom_kill"]),
            0,
        )
    if set(result) != set(SERVICES):
        raise MeasurementError("missing cgroup block")
    return result


def read_host(observer: str, baseline_oom: int) -> dict[str, int]:
    output = probe.execute(observer, "cat", "/vm_meminfo", "/vm_vmstat")
    fields = {
        parts[0].rstrip(":"): int(parts[1])
        for line in output.splitlines()
        if len(parts := line.split()) >= 2
    }
    return {
        "total_bytes": fields["MemTotal"] * 1024,
        "available_bytes": fields["MemAvailable"] * 1024,
        "swap_total_bytes": fields["SwapTotal"] * 1024,
        "swap_used_bytes": (fields["SwapTotal"] - fields["SwapFree"]) * 1024,
        "oom_kill": fields["oom_kill"] - baseline_oom,
    }


def require_scrapes(telemetry: dict[str, Any]) -> None:
    jobs = {"node", "postgres", "api", "gatus"}
    if (
        telemetry["active_series"] is None
        or set(telemetry["up"]) != jobs
        or set(telemetry["age"]) != jobs
        or any(value != 1 for value in telemetry["up"].values())
        or any(value > 90 for value in telemetry["age"].values())
    ):
        raise MeasurementError(
            "required scrape is not ready",
            stage="scrape_readiness",
            service="victoriametrics",
        )


TELEMETRY = """
import json, os, urllib.request, urllib.error, base64
password = os.environ['VICTORIAMETRICS_PASSWORD']
authorization = base64.b64encode(('metrics_book:' + password).encode()).decode()
def query(expression, label):
    from urllib.parse import urlencode
    request = urllib.request.Request(
        'http://victoriametrics:8428/api/v1/query?' + urlencode({'query': expression}),
        headers={'Authorization': 'Basic ' + authorization})
    try:
        with urllib.request.urlopen(request, timeout=3) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        print(json.dumps({'failure': 'http_error', 'query': label,
                          'status': error.code}))
        raise SystemExit(0)
    except (urllib.error.URLError, TimeoutError, ValueError):
        print(json.dumps({'failure': 'query_error', 'query': label}))
        raise SystemExit(0)
    if result['status'] != 'success':
        print(json.dumps({'failure': 'query_refused', 'query': label}))
        raise SystemExit(0)
    return result['data']['result']
series = query('count({__name__!=""})', 'series')
up = query('up', 'up')
fresh = query('time() - timestamp(up)', 'age')
def values(rows):
    return {row['metric']['job']: float(row['value'][1]) for row in rows}
count = int(float(series[0]['value'][1])) if series else None
print(json.dumps({'active_series': count, 'up': values(up), 'age': values(fresh)}))
"""


@contextmanager
def monitoring_fixture(
    warehouse: str, state: Path, pins: dict[str, Any]
) -> Iterator[tuple[Any, Any]]:
    # Importing the real test helper starts nothing. Monitoring provisioning is
    # deliberately independent of the dev convenience bootstrap.
    sys.path.insert(0, str(ROOT / "stack/e2e"))
    e2e_support = importlib.import_module("e2e_support")

    try:
        with e2e_support.running_stack(warehouse, group="monitoring_memory") as running:
            from metrics_book.dev.process import SubprocessExecutor
            from metrics_book.dev.stack import Stack, existing_stack
            from metrics_book.dev.workspace import locate
            from metrics_book.perf.format import format_rules

            stack: Stack = replace(
                existing_stack(locate(running.root, ROOT), SubprocessExecutor()),
                with_monitoring=True,
            )
            with httpx.Client(
                base_url=running.url,
                headers={"Origin": running.url},
                trust_env=False,
                follow_redirects=False,
                timeout=5,
            ) as client:
                signed = client.post(
                    "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
                )
                if signed.status_code != 200:
                    raise MeasurementError("fixture dev administrator sign-in refused")
                issued = client.post(
                    "/api/v1/admin/service-accounts/monitoring/api-keys",
                    json={"expires_in_days": 1},
                )
                if issued.status_code != 201:
                    raise MeasurementError("fixture monitoring key issuance refused")
                key = issued.json()["key"]
                scrape = client.get(
                    "/api/v1/ops/metrics", headers={"Authorization": "Bearer " + key}
                )
                if scrape.status_code != 200:
                    raise MeasurementError("fixture issued scrape credential refused")
                if client.post("/api/auth/sign-out", json={}).status_code != 200:
                    raise MeasurementError("fixture session logout failed")
            environment = {
                **stack.environment(),
                "DOCKER_HOST": os.environ["DOCKER_HOST"],
                "MONITORING_API_KEY": key,
                "GATUS_TOKEN": secrets.token_hex(32),
                "VICTORIAMETRICS_PASSWORD": secrets.token_hex(32),
                "ALERT_WEBHOOK_URL": "http://node_exporter:9100/fixture-receiver",
            }

            def compose(
                *arguments: str, stdin: str | None = None, timeout: int = 300
            ) -> str:
                completed = subprocess.run(
                    stack.compose(*arguments),
                    cwd=running.root,
                    env={"PATH": os.environ["PATH"], **environment},
                    capture_output=True,
                    input=stdin,
                    text=True,
                    timeout=timeout,
                    check=False,
                )
                if completed.returncode:
                    raise MeasurementError(
                        "fixture compose failed; child output withheld",
                        code="teardown_failed"
                        if arguments[0] == "down"
                        else "missing_sample",
                        stage="teardown" if arguments[0] == "down" else None,
                    )
                return completed.stdout

            try:
                format_rules(running.root, write=True)
                compose("create", "victoriametrics", "gatus")
                containers = inventory(running.project_name)
                for name in ("victoriametrics", "gatus"):
                    prepare_store.prepare_store(containers[name], name)
                compose("up", "--detach", "--wait")
                # E2eStack has no injected executor; its public compose method is
                # the seam for test-owned environment and sanitized child failures.
                running.compose = compose
                with measurement_worker(pins, state, architecture()) as worker:
                    probe.docker(
                        "network",
                        "connect",
                        running.project_name + "_monitoring",
                        worker.observer,
                    )
                    yield running, worker
            finally:
                compose("down", "--volumes", "--remove-orphans")
    except e2e_support.CommandError:
        raise MeasurementError("sample stack failed; child output withheld") from None


@contextmanager
def measurement_worker(
    pins: dict[str, Any], state: Path, architecture: str
) -> Iterator[probe.Worker]:
    project = ROOT.name + "-memory-" + secrets.token_hex(4)
    probe.docker("network", "create", "--internal", project)
    try:
        with probe.container(
            project,
            probe.image_ref(pins, "node_exporter", architecture),
            options=(
                "--health-cmd=wget -q -O /dev/null http://127.0.0.1:9100/metrics",
            ),
        ) as observer:
            yield probe.Worker(pins, state, architecture, project, observer)
    finally:
        probe.docker("network", "rm", project)


def architecture() -> str:
    value = probe.docker("info", "--format", "{{.Architecture}}").strip()
    return {"aarch64": "arm64", "x86_64": "amd64", "arm64": "arm64", "amd64": "amd64"}[
        value
    ]


@dataclass
class Progress:
    stage: str = "bootstrap"
    service: str | None = None


def sample_profile(
    running: Any,
    worker: Any,
    observer: str,
    containers: dict[str, str],
    paths: dict[str, str],
    pins: dict[str, Any],
    measurement: dict[str, Any],
    progress: Progress,
    warmup_seconds: int,
    idle_seconds: int,
    sample_seconds: int,
) -> None:
    frames: list[Frame] = measurement["frames"]
    progress.stage = "pin_check"
    actual_images = {}
    for name in SERVICES:
        progress.service = name
        pin = pins["images"]["victoria_metrics" if name == "victoriametrics" else name]
        image = probe.docker(
            "inspect", "--format", "{{.Config.Image}}", containers[name]
        ).strip()
        if image != pin["candidate"] + "@" + pin["index"]:
            raise MeasurementError(f"{name}: running image differs from pin")
        actual_images[name] = image
    progress.stage, progress.service = "host_baseline", "host"
    initial_oom = read_host(observer, 0)["oom_kill"]

    measurement["actual_images"] = actual_images

    def capture(offset: float, phase: str, lag_seconds: float) -> Frame:
        timestamp = datetime.now(UTC).isoformat()
        progress.stage, progress.service = "cgroup", None
        samples = read_cgroups(observer, paths)
        progress.stage = "container_state"
        rows = probe.docker(
            "inspect",
            "--format",
            "{{.Id}} {{.RestartCount}} {{.State.OOMKilled}} {{.State.Running}}",
            *(containers[name] for name in SERVICES),
        ).splitlines()
        states = {row[0]: row[1:] for line in rows if (row := line.split())}
        if len(rows) != len(SERVICES) or set(states) != {
            containers[name] for name in SERVICES
        }:
            raise MeasurementError("incomplete container state sample")
        for name in SERVICES:
            progress.service = name
            state_fields = states[containers[name]]
            if state_fields[2] != "true":
                raise MeasurementError(
                    f"{name}: fixture container stopped", code="restart", service=name
                )
            samples[name] = replace(
                samples[name],
                restarts=int(state_fields[0]),
                oom=samples[name].oom + int(state_fields[1] == "true"),
            )
        inventory(running.project_name, expected=containers)
        # Worker Python receives the measurement password by
        # environment name, with no credential in argv or stdout.
        progress.stage, progress.service = "scrape", "victoriametrics"
        telemetry = json.loads(
            running.compose(
                "exec",
                "-T",
                "-e",
                "VICTORIAMETRICS_PASSWORD",
                "jobs",
                "python",
                "-",
                stdin=TELEMETRY,
                timeout=15,
            )
        )
        measurement["last_scrape"] = telemetry
        if "failure" in telemetry:
            raise MeasurementError(
                "scrape query failed", stage="scrape_query", service="victoriametrics"
            )
        require_scrapes(telemetry)
        progress.stage, progress.service = "rules", "vmalert"
        rules = json.loads(worker.http("vmalert", 8880, "/api/v1/rules"))
        groups = rules["data"]["groups"]
        if not groups or any(
            rule["health"] != "ok" for group in groups for rule in group["rules"]
        ):
            raise MeasurementError(
                "required rule evaluation failed",
                stage="rule_readiness",
                service="vmalert",
            )
        telemetry["rule_groups"] = len(groups)
        progress.stage, progress.service = "disk", "victoriametrics"
        telemetry["disk_bytes"] = (
            int(
                probe.execute(
                    containers["victoriametrics"],
                    "du",
                    "-sk",
                    "/victoria-metrics-data/store",
                ).split()[0]
            )
            * 1024
        )
        progress.stage, progress.service = "host", "host"
        host = read_host(observer, initial_oom)
        return Frame(timestamp, offset, phase, samples, host, telemetry, lag_seconds)

    # Compose health does not prove that the first scrape and rule evaluation ran.
    deadline = time.monotonic() + 90
    readiness: list[str] = []
    measurement["startup_readiness_waits"] = readiness
    while True:
        try:
            capture(0, "readiness", 0)
            break
        except MeasurementError as error:
            if (
                error.stage not in {"scrape_readiness", "rule_readiness"}
                or time.monotonic() >= deadline
            ):
                raise
            readiness.append(error.stage)
            time.sleep(5)

    # The OOM baseline includes the warmup period.
    progress.stage = "warmup"
    time.sleep(warmup_seconds)
    start = time.monotonic()

    def scheduled_capture(index: int, phase: str) -> Frame:
        due = start + index * sample_seconds
        time.sleep(max(0, due - time.monotonic()))
        now = time.monotonic()
        if now - due >= sample_seconds:
            raise MeasurementError(
                "missed sampling timestamp", code="frame_late", stage=phase
            )
        return capture(now - start, phase, now - due)

    for index in range(idle_seconds // sample_seconds + 1):
        frames.append(scheduled_capture(index, "idle"))
    executor = ThreadPoolExecutor(max_workers=1)
    progress.stage, progress.service = "workload", None
    try:
        job = executor.submit(running.run_job, "chain")
        index = idle_seconds // sample_seconds + 1
        while True:
            progress.stage, progress.service = "load", None
            frames.append(scheduled_capture(index, "load"))
            index += 1
            if job.done():
                progress.stage, progress.service = "workload", None
                outcome = job.result()
                break
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
    if outcome.status != "passed":
        raise MeasurementError(
            "scale 1 sample pipeline failed; output withheld",
            code="workload_failed",
            stage="workload",
        )
    progress.stage, progress.service = "summary", None
    summary = evaluate(frames, expected_frames=len(frames))
    steps = running.steps(outcome.id)
    kinds = {step["kind"] for step in steps if step["status"] == "passed"}
    if not {"dlt_pipeline", "dbt_build", "publish"} <= kinds:
        raise MeasurementError("load, transform or publish evidence missing")
    measurement.update(
        summary=summary,
        workload=asdict(outcome),
        step_kinds=sorted(kinds),
        finished_at=datetime.now(UTC).isoformat(),
    )
    # Job error text is never evidence, even on a passed run.
    measurement["workload"].pop("error")


def measure_memory(
    output: Path,
    *,
    warmup_seconds: int = 300,
    idle_seconds: int = 900,
    sample_seconds: int = 5,
    scale: Decimal = Decimal("1"),
    warehouses: tuple[str, ...] = ("duckdb", "postgres"),
) -> dict[str, Any]:
    """Write measured evidence, or a failed report, using disposable sample stacks."""
    if (
        warmup_seconds < 0
        or idle_seconds <= 0
        or sample_seconds <= 0
        or idle_seconds % sample_seconds
    ):
        raise ValueError(
            "durations need nonnegative warmup and whole positive sample intervals"
        )
    if (
        not scale.is_finite()
        or scale != Decimal("1")
        or not warehouses
        or len(set(warehouses)) != len(warehouses)
        or set(warehouses) - {"duckdb", "postgres"}
    ):
        raise ValueError("use --scale 1 and distinct duckdb,postgres warehouses")
    pins = json.loads((HERE / "pins.json").read_text())
    if pins["cadvisor"]["mode"] != "restarts_only":
        raise MeasurementError("profile changed: return to selection review")
    state = ROOT / ".metrics_book/state/monitoring_memory"
    state.mkdir(parents=True, exist_ok=True)
    os.environ["NODE_TEXTFILE_DIRECTORY"] = str(state)
    if os.environ.get("DOCKER_CONTEXT"):
        raise MeasurementError("unset DOCKER_CONTEXT before local measurement")
    endpoint = (
        os.environ.get("DOCKER_HOST")
        or probe.docker(
            "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"
        ).strip()
    )
    if not endpoint.startswith("unix://"):
        raise MeasurementError("measurement requires the local Docker VM")
    os.environ["DOCKER_HOST"] = endpoint
    report: dict[str, Any] = {
        "status": "running",
        "started_at": datetime.now(UTC).isoformat(),
        "architecture": architecture(),
        "pins": pins["images"],
        "mode": pins["cadvisor"]["mode"],
        "scale": scale,
        "warmup_seconds": warmup_seconds,
        "idle_seconds": idle_seconds,
        "sample_seconds": sample_seconds,
        "warehouses": {},
    }
    progress = Progress()
    try:
        for warehouse in warehouses:
            progress.stage, progress.service = "bootstrap", None
            # Extra read-only observer mounts are test instrumentation only.
            with monitoring_fixture(warehouse, state, pins) as (running, worker):
                frames: list[Frame] = []
                measurement: dict[str, Any] = {"frames": frames}
                report["warehouses"][warehouse] = measurement
                containers = inventory(running.project_name)
                paths = {name: "/cgroups/" + name for name in SERVICES}
                with (
                    record_coexistence(running.project_name, measurement),
                    probe.container(
                        worker.project,
                        probe.image_ref(pins, "node_exporter", report["architecture"]),
                        options=(
                            *(
                                f"--mount=type=bind,src=/sys/fs/cgroup/docker/{containers[name]},"
                                f"dst={paths[name]},readonly"
                                for name in SERVICES
                            ),
                            "--mount=type=bind,src=/proc/meminfo,dst=/vm_meminfo,readonly",
                            "--mount=type=bind,src=/proc/vmstat,dst=/vm_vmstat,readonly",
                            "--health-cmd=test -r /vm_meminfo",
                        ),
                    ) as observer,
                ):
                    sample_profile(
                        running,
                        worker,
                        observer,
                        containers,
                        paths,
                        pins,
                        measurement,
                        progress,
                        warmup_seconds,
                        idle_seconds,
                        sample_seconds,
                    )
        report["status"] = (
            "measured"
            if warmup_seconds >= 300
            and idle_seconds >= 900
            and sample_seconds == 5
            and set(warehouses) == {"duckdb", "postgres"}
            else "partial_duration_or_backends"
        )
    except BaseException as error:
        record_failure(report, error, stage=progress.stage, service=progress.service)
        if not isinstance(error, Exception):
            raise
        raise MeasurementError(
            "measurement failed; see fixed failure code in evidence"
        ) from None
    finally:
        report["finished_at"] = datetime.now(UTC).isoformat()
        compact = write_evidence(output, report, state)
    return compact


def report_json(report: dict[str, Any]) -> str:
    text = json.dumps(
        report,
        indent=2,
        default=lambda value: (
            str(value) if isinstance(value, Decimal) else asdict(value)
        ),
    )
    return text + "\n"


def write_evidence(output: Path, report: dict[str, Any], state: Path) -> dict[str, Any]:
    state.mkdir(parents=True, exist_ok=True)
    stamp = datetime.fromisoformat(report["started_at"]).strftime("%Y%m%dT%H%M%S%fZ")
    raw_path = state / (stamp + "-samples.json")
    raw = report_json(report)
    host_metrics.atomic_write(raw_path, raw)
    compact: dict[str, Any] = json.loads(raw)
    for measurement in compact["warehouses"].values():
        frames = measurement.pop("frames")
        measurement["frame_count"] = len(frames)
        measurement["phase_frames"] = dict(Counter(frame["phase"] for frame in frames))
        measurement.pop("idle", None)
        measurement.pop("load", None)
    compact["raw_samples"] = str(
        raw_path.relative_to(ROOT) if raw_path.is_relative_to(ROOT) else raw_path
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    host_metrics.atomic_write(output, render_evidence(compact))
    return compact


def render_evidence(report: dict[str, Any]) -> str:
    def table(rows: list[list[str]]) -> str:
        rows.insert(1, ["---", *["---:" for _ in rows[0][1:]]])
        return "\n".join("| " + " | ".join(row) + " |" for row in rows)

    def mb_cells(
        stats: dict[str, Any], keys: tuple[str, ...] = ("median", "p95", "max")
    ) -> str:
        return " / ".join(f"{megabytes(Decimal(stats[key])):.6f}" for key in keys)

    parts = [
        """# Phase 7 monitoring memory

Generated by measure_memory.py. Unknown measurements are null.
MB = 1,000,000 bytes; MiB = 1,048,576 bytes. p95 uses nearest rank.
Summed statistics add services at each timestamp before aggregation.
CPU is cumulative cgroup seconds. Scale 1 is the e2e workload default.
Includes native Alertmanager entrypoint overhead. Caps are unchanged.

Other stacks were up. Host pressure includes other stacks on the machine and
is an upper bound on pressure attributable to this fixture. Per-service memory
comes only from the measured project's six cgroups. Start/end image inventories
include test observers. Runtime container CPU/memory remains unavailable.
Shared-host swap growth or low available memory is a caveat, not proof of a
service memory problem. Actual VM totals and headroom flags are recorded below;
this run does not establish the intended 8 GB deployment envelope.
31-day retention is configured, not proven; a longer deployment soak is required.

Measured results in decimal MB (1,000,000 bytes), including idle and load frames."""
    ]
    measured = {name: w for name, w in report["warehouses"].items() if "summary" in w}
    if measured:
        headers = [
            "Service",
            *[
                ("DuckDB" if name == "duckdb" else "Postgres") + " median / p95 / max"
                for name in measured
            ],
        ]
        rows = []
        for service in SERVICES:
            values = [service]
            for w in measured.values():
                values.append(
                    mb_cells(w["summary"]["services"][service]["working_set_bytes"])
                )
            rows.append(values)
        parts += [
            table([headers, *rows]),
            "These are working-set figures. Total cgroup memory is separate:",
        ]
        rows = [
            [
                "Backend",
                "Summed working-set p95 / max MB",
                "Summed total cgroup p95 / max MB",
                "Estimate",
                "Outside containers start / end",
            ]
        ]
        for name, w in measured.items():
            summary = w["summary"]
            sums = summary["summed_per_timestamp"]
            estimate = (
                "Hit"
                if summary["estimate_hit"]
                else "Miss below 350 MB"
                if Decimal(summary["peak_mb"]) < 350
                else "Miss above 450 MB"
            )
            counts = " / ".join(
                str(w[key]["container_count"])
                for key in ("other_containers_start", "other_containers_end")
            )
            rows.append(
                [
                    name,
                    mb_cells(sums["working_set_bytes"], ("p95", "max")),
                    mb_cells(sums["total_bytes"], ("p95", "max")),
                    estimate,
                    counts,
                ]
            )
            total = Decimal(summary["host"]["total_bytes"]["median"])
            parts.append(
                f"{name}: safe_headroom={str(summary['safe_headroom']).lower()}. "
                f"Actual VM total: {int(total):,} bytes "
                f"({megabytes(total):,.6f} MB)."
            )
        parts.append(table(rows))
    duration = datetime.fromisoformat(report["finished_at"]) - datetime.fromisoformat(
        report["started_at"]
    )
    checks = [
        ["Run", "Status", "Seconds"],
        ["Full measurement", report["status"], f"{duration.total_seconds():.6f}"],
    ]
    checks += [
        [c["run"], c["status"], f"{Decimal(c['seconds']):.6f}"]
        for c in report.get("verification", [])
    ]
    for name, w in measured.items():
        counts, job = w["phase_frames"], w["workload"]
        checks.append(
            [
                name + " workload",
                job["status"],
                f"{Decimal(str(job['wall_seconds'])):.6f}",
            ]
        )
        parts.append(
            f"{name}: {counts.get('idle', 0)} idle frames and "
            f"{counts.get('load', 0)} load frames."
        )
    parts += [
        table(checks),
        "An estimate miss needs a maintainer's assessment.",
        "Raw frames are excluded from git. Each rerun writes its complete report "
        "under `.metrics_book/state/monitoring_memory/`.",
        f"This run's raw samples: `{report['raw_samples']}`.",
        "```json\n" + report_json(report).rstrip() + "\n```",
    ]
    return "\n\n".join(parts) + "\n"


def argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--warmup-seconds", type=int, default=300)
    parser.add_argument("--idle-seconds", type=int, default=900)
    parser.add_argument("--sample-seconds", type=int, default=5)
    parser.add_argument("--scale", default="1")
    parser.add_argument("--warehouses", default="duckdb,postgres")
    parser.add_argument("--json", action="store_true", help="Return one Result")
    return parser


def main() -> int:
    parser = argument_parser()
    arguments = parser.parse_args()
    # A script lacks pytest's pythonpath: the checkout, stack/e2e and testkit.
    for directory in (ROOT / "stack/testkit/src", ROOT / "stack/e2e", ROOT):
        if str(directory) not in sys.path:
            sys.path.insert(0, str(directory))
    from e2e_support import owned_run

    previous_sigterm = signal.signal(signal.SIGTERM, terminate)
    result: dict[str, Any] = {
        "command": "monitoring measure-memory",
        "ok": True,
        "changed": [],
        "checks": [],
        "refusals": [],
    }
    try:
        with owned_run():
            report = measure_memory(
                arguments.output,
                warmup_seconds=arguments.warmup_seconds,
                idle_seconds=arguments.idle_seconds,
                sample_seconds=arguments.sample_seconds,
                scale=Decimal(arguments.scale),
                warehouses=tuple(arguments.warehouses.split(",")),
            )
    except (ValueError, InvalidOperation) as error:
        parser.error(str(error))
    except MeasurementError as error:
        result.update(
            ok=False,
            refusals=[
                {
                    "code": "monitoring_memory_failed",
                    "field": "monitoring.memory",
                    "value": None,
                    "rule": str(error),
                    "suggestion": "Inspect the evidence failure code before rerunning",
                }
            ],
        )
        if arguments.json:
            print(json.dumps(result))
        else:
            print(str(error), file=sys.stderr)
        return 1
    finally:
        signal.signal(signal.SIGTERM, previous_sigterm)
    if arguments.json:
        result.update(
            changed=[str(arguments.output)],
            checks=[
                {
                    "name": "monitoring_memory",
                    "passed": True,
                    "value": report,
                }
            ],
        )
        print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
