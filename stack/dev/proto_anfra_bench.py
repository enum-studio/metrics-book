"""PROTOTYPE, never merged: two measurements on one dev stack of
examples/ecommerce built from this checkout. Prints one JSON summary and takes
the stack down, pass or fail.

instances (PROTO_MODE=instances): does a page read get faster with several
anfra instances behind the api, at the same CPU? The api is sized for a large
host (2 GiB, 4 CPUs). Two arms alternate on the same warm instances:

- one: one anfra instance with all PROTO_ANFRA_CPUS; the api runs 3 queries at
  once, a page read's 3 lanes as on main.
- four: four instances with a quarter each; the api runs 16 at once and a page
  read uses every one, so a 13-query page has all 13 in flight.

The api finds the instances by resolving `anfra` at start, so an arm is the
set of instances connected to the query network plus an api restart. Each
round reads every page once cold (fresh api process) by one reader, then by
four readers at the same time.

small (PROTO_MODE=small): main's code (one anfra instance) on a stack sized
with MB_STACK_MEMORY=7168m and MB_STACK_CPUS=4, the budget of a 4 CPU, 8 GB
host, then eight cold
page reads at once per round. Passes when every read answers in full and no
container was OOM-killed or restarted.
"""

from __future__ import annotations

import json
import os
import statistics
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx

sys.path.insert(0, str(Path(__file__).parent))
import page_timing as pt

from metrics_book.commands.dev import executor
from metrics_book.dev import stack as dev_stack
from metrics_book.dev.workspace import locate

ROOT = Path(__file__).resolve().parents[2]
PROJECT = ROOT / "examples" / "ecommerce"
PAGES = os.environ.get("PROTO_PAGES", "management/overview,management/profit").split(
    ","
)
ROUNDS = int(os.environ.get("PROTO_ROUNDS", "6"))
CPUS = float(os.environ.get("PROTO_ANFRA_CPUS", "8"))
MODE = os.environ.get("PROTO_MODE", "instances")
INSTANCES = 4
BODY = {"filters": {}, "inline_complete": True, "defer_kpi_comparison_series": True}
# mb sizing show --host-memory 8g --host-cpus 4 on main.
SMALL = {
    "jobs": ("2760m", "3"),
    "anfra": ("2048m", "4"),
    "api": ("512m", "1"),
    "postgres": (None, "1"),
    "cerbos": (None, "1"),
}
UNITS = {"KiB": 1 / 1024, "MiB": 1.0, "GiB": 1024.0, "B": 1 / 1024 / 1024}


def sh(*argv: str) -> str:
    done = subprocess.run(argv, check=False, capture_output=True, text=True)
    if done.returncode != 0:
        raise SystemExit(f"{argv[:4]} failed: {done.stderr[-2000:]}")
    return done.stdout


def load() -> float:
    return round(os.getloadavg()[0], 2)


def main() -> int:
    os.chdir(PROJECT)
    print(f"dev up, load {load()}", flush=True)
    env = dict(os.environ)
    if MODE == "small":
        # The budget mb sizing takes on a 4 CPU, 8 GB host.
        env["MB_STACK_MEMORY"] = "7168m"
        env["MB_STACK_CPUS"] = "4"
    done = subprocess.run(
        ["uv", "run", "mb", "dev", "up", "--core", str(ROOT), "--json"],
        check=False,
        env=env,
        capture_output=True,
        text=True,
    )
    if done.returncode != 0:
        print(done.stdout[-3000:], done.stderr[-3000:], flush=True)
        raise SystemExit("mb dev up failed")
    stack = dev_stack.existing_stack(locate(PROJECT, ROOT), executor)
    project = stack.identity.project_name
    try:
        return small(stack, project) if MODE == "small" else bench(stack, project)
    finally:
        print("dev reset", flush=True)
        subprocess.run(["uv", "run", "mb", "dev", "reset", "--json"], check=False)


def service_containers(project: str, service: str) -> list[str]:
    return sorted(
        sh(
            "docker",
            "ps",
            "-aq",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--filter",
            f"label=com.docker.compose.service={service}",
        ).split()
    )


def arm(network: str, containers: list[str], count: int) -> None:
    for index, container in enumerate(containers):
        connected = container in sh(
            "docker",
            "network",
            "inspect",
            network,
            "-f",
            "{{range $k,$v := .Containers}}{{$k}} {{end}}",
        )
        if index < count:
            sh("docker", "update", "--cpus", str(CPUS / count), container)
            if not connected:
                sh(
                    "docker",
                    "network",
                    "connect",
                    "--alias",
                    "anfra",
                    network,
                    container,
                )
        elif connected:
            sh("docker", "network", "disconnect", network, container)


def wait_until_readable(client: httpx.Client) -> None:
    deadline = time.monotonic() + 1800
    while time.monotonic() < deadline:
        try:
            answer = client.post(
                f"/api/v1/pages/{PAGES[0]}/read", json=BODY, timeout=120
            )
            if (
                answer.status_code == 200
                and '"error"' not in answer.text
                and '"done":true' in answer.text.replace(" ", "")
            ):
                return
        except httpx.TransportError as error:
            print(f"not readable yet: {error}", flush=True)
        time.sleep(10)
    raise SystemExit("sample data never became readable")


def reader(url: str, page: str) -> dict[str, Any]:
    with httpx.Client(
        base_url=url, headers={"Origin": url}, trust_env=False, timeout=180
    ) as client:
        pt.sign_in(client)
        return pt.read_page(client, page, BODY)


def api_proto_line(project: str) -> str:
    container = service_containers(project, "api")[0]
    logs = subprocess.run(
        ["docker", "logs", "--tail", "400", container],
        check=False,
        capture_output=True,
        text=True,
    )
    lines = [
        line for line in (logs.stdout + logs.stderr).splitlines() if "proto:" in line
    ]
    return lines[-1] if lines else "no proto line"


def bench(stack: dev_stack.Stack, project: str) -> int:
    url = stack.url
    network = f"{project}_query"
    sh(
        *stack.compose(
            "up", "-d", "--no-recreate", "--scale", f"anfra={INSTANCES}", "anfra"
        ).argv
    )
    time.sleep(20)
    containers = service_containers(project, "anfra")
    if len(containers) != INSTANCES:
        raise SystemExit(
            f"expected {INSTANCES} anfra containers, found {len(containers)}"
        )
    for container in containers:
        sh("docker", "update", "--memory", "4g", "--memory-swap", "4g", container)
    api = service_containers(project, "api")[0]
    sh("docker", "update", "--memory", "2g", "--memory-swap", "2g", "--cpus", "4", api)
    client = httpx.Client(
        base_url=url, headers={"Origin": url}, trust_env=False, timeout=180
    )
    pt.sign_in(client)
    print("waiting for sample data", flush=True)
    wait_until_readable(client)
    results: dict[str, dict[str, list[float]]] = {}
    queries: dict[str, int] = {}
    loads: list[dict[str, Any]] = []
    slots: dict[str, str] = {}

    def record(arm_name: str, metric: str, value: float) -> None:
        results.setdefault(arm_name, {}).setdefault(metric, []).append(value)

    # Warm every instance's compiled programs before measuring.
    arm(network, containers, INSTANCES)
    for _ in range(3):
        pt.restart_api(project, url, client)
        pt.sign_in(client)
        for page in PAGES:
            pt.read_page(client, page, BODY)
    for number in range(ROUNDS):
        order = [1, INSTANCES] if number % 2 == 0 else [INSTANCES, 1]
        for count in order:
            name = "one" if count == 1 else "four"
            arm(network, containers, count)
            before = load()
            for page in PAGES:
                pt.restart_api(project, url, client)
                pt.sign_in(client)
                slots[name] = api_proto_line(project)
                single = pt.read_page(client, page, BODY)
                queries[page] = single["queries"]
                if single["errors"]:
                    raise SystemExit(f"{name} {page}: {single['errors']} refused parts")
                record(name, f"{page} one reader client_ms", single["client_ms"])
                record(
                    name,
                    f"{page} one reader warehouse_ms",
                    single["server"]["warehouse_ms"],
                )
                pt.restart_api(project, url, client)
                with ThreadPoolExecutor(4) as pool:
                    reads = list(pool.map(reader, [url] * 4, [page] * 4))
                if any(r["errors"] for r in reads):
                    raise SystemExit(f"{name} {page}: refused parts with four readers")
                record(
                    name,
                    f"{page} four readers max client_ms",
                    max(r["client_ms"] for r in reads),
                )
                record(
                    name,
                    f"{page} four readers median client_ms",
                    statistics.median(r["client_ms"] for r in reads),
                )
            loads.append(
                {
                    "round": number,
                    "arm": name,
                    "load_before": before,
                    "load_after": load(),
                }
            )
            print(f"round {number} {name} done, {loads[-1]}", flush=True)
    summary: dict[str, Any] = {
        arm_name: {
            metric: {
                "median": statistics.median(v),
                "min": min(v),
                "max": max(v),
                "n": len(v),
            }
            for metric, v in metrics.items()
        }
        for arm_name, metrics in results.items()
    }
    summary["queries_per_page"] = queries
    summary["api_slots"] = slots
    summary["loads"] = loads
    print("SUMMARY " + json.dumps(summary), flush=True)
    return 0


def mib(text: str) -> float:
    text = text.strip()
    for unit in ("KiB", "MiB", "GiB", "B"):
        if text.endswith(unit):
            return round(float(text[: -len(unit)]) * UNITS[unit], 1)
    return 0.0


def watch_memory(
    names: dict[str, str], peaks: dict[str, float], stop: threading.Event
) -> None:
    while not stop.is_set():
        out = subprocess.run(
            [
                "docker",
                "stats",
                "--no-stream",
                "--format",
                "{{.ID}} {{.MemUsage}}",
                *names,
            ],
            check=False,
            capture_output=True,
            text=True,
        ).stdout
        for line in out.splitlines():
            ident, usage = line.split(" ", 1)
            used = mib(usage.split("/")[0])
            service = next((s for c, s in names.items() if c.startswith(ident)), ident)
            peaks[service] = max(peaks.get(service, 0.0), used)


def container_state(container: str) -> dict[str, Any]:
    raw = json.loads(sh("docker", "inspect", container))[0]
    return {
        "oom_killed": raw["State"]["OOMKilled"],
        "restarts": raw["RestartCount"],
        "running": raw["State"]["Running"],
    }


def small(stack: dev_stack.Stack, project: str) -> int:
    url = stack.url
    names: dict[str, str] = {}
    limits: dict[str, dict[str, float]] = {}
    for service in SMALL:
        for container in service_containers(project, service):
            names[container] = service
            host = json.loads(sh("docker", "inspect", container))[0]["HostConfig"]
            limits[service] = {
                "memory_mib": host["Memory"] / 1024 / 1024,
                "cpus": host["NanoCpus"] / 1e9,
            }
    print(f"limits {json.dumps(limits)}", flush=True)
    client = httpx.Client(
        base_url=url, headers={"Origin": url}, trust_env=False, timeout=180
    )
    pt.restart_api(project, url, client)
    pt.sign_in(client)
    print(f"api: {api_proto_line(project)}", flush=True)
    print("waiting for sample data", flush=True)
    wait_until_readable(client)
    running = {c: s for c, s in names.items() if container_state(c)["running"]}
    before = {c: container_state(c) for c in running}
    peaks: dict[str, float] = {}
    stop = threading.Event()
    watcher = threading.Thread(
        target=watch_memory, args=(running, peaks, stop), daemon=True
    )
    watcher.start()
    reads: list[dict[str, Any]] = []
    loads: list[float] = []
    failures: list[str] = []
    try:
        for number in range(ROUNDS):
            pt.restart_api(project, url, client)
            # Eight readers at once: four on each page, all cold.
            jobs = [page for page in PAGES for _ in range(4)]
            with ThreadPoolExecutor(len(jobs)) as pool:
                futures = [pool.submit(reader, url, page) for page in jobs]
                for future in futures:
                    try:
                        reads.append(future.result())
                    except BaseException as error:  # recorded, not raised
                        failures.append(repr(error)[:300])
            loads.append(load())
            print(
                f"small round {number}: {len(reads)} reads, load {loads[-1]}",
                flush=True,
            )
    finally:
        stop.set()
        watcher.join(timeout=30)
    after = {c: container_state(c) for c in running}
    killed = [
        running[c]
        for c in running
        if after[c]["oom_killed"]
        or after[c]["restarts"] != before[c]["restarts"]
        or not after[c]["running"]
    ]
    refused = sum(1 for r in reads if r["errors"])
    summary = {
        "mode": "small",
        "limits": limits,
        "sizing_expected": SMALL,
        "reads": len(reads),
        "failed_reads": failures,
        "reads_with_refused_parts": refused,
        "oom_or_restarted": killed,
        "peak_mib": peaks,
        "client_ms": {
            "median": statistics.median(r["client_ms"] for r in reads)
            if reads
            else None,
            "max": max(r["client_ms"] for r in reads) if reads else None,
        },
        "queries_per_page": sorted({r["queries"] for r in reads}),
        "load_1m": loads,
        "passed": not failures and not refused and not killed,
    }
    print("SUMMARY " + json.dumps(summary), flush=True)
    return 0 if summary["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
