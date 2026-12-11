"""PROTOTYPE, never merged: does a page read get faster with several anfra
instances behind the api, at the same CPU?

Brings up examples/ecommerce as a dev stack built from this checkout, scales
anfra to four instances, then alternates two arms on the same warm instances:

- one: one instance on the query network with all the CPUs (api: 3 slots)
- four: four instances with a quarter each (api: 12 slots, 13 page lanes)

The api finds the instances by resolving `anfra` at start, so an arm is the
set of instances connected to the query network plus an api restart. Each
round reads every page once cold (fresh api process, empty kept answers) by
one reader, then once by four readers at the same time. Prints one JSON
summary and takes the stack down, pass or fail.
"""

from __future__ import annotations

import json
import os
import statistics
import subprocess
import sys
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
PAGES = os.environ.get("PROTO_PAGES", "management/profit,management/overview").split(
    ","
)
ROUNDS = int(os.environ.get("PROTO_ROUNDS", "8"))
CPUS = float(os.environ.get("PROTO_ANFRA_CPUS", "8"))
INSTANCES = 4
BODY = {"filters": {}, "inline_complete": True, "defer_kpi_comparison_series": True}


def sh(*argv: str) -> str:
    done = subprocess.run(argv, check=False, capture_output=True, text=True)
    if done.returncode != 0:
        raise SystemExit(f"{argv[:4]} failed: {done.stderr[-2000:]}")
    return done.stdout


def main() -> int:
    os.chdir(PROJECT)
    print("dev up", flush=True)
    sh("uv", "run", "mb", "dev", "up", "--core", str(ROOT), "--json")
    stack = dev_stack.existing_stack(locate(PROJECT, ROOT), executor)
    project = stack.identity.project_name
    try:
        return bench(stack, project)
    finally:
        print("dev reset", flush=True)
        subprocess.run(["uv", "run", "mb", "dev", "reset", "--json"], check=False)


def anfra_containers(project: str) -> list[str]:
    return sorted(
        sh(
            "docker",
            "ps",
            "-q",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--filter",
            "label=com.docker.compose.service=anfra",
        ).split()
    )


def arm(project: str, network: str, containers: list[str], count: int) -> None:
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
            # The api is still starting or loading sample data: try again.
            print(f"not readable yet: {error}", flush=True)
        time.sleep(10)
    raise SystemExit("sample data never became readable")


def reader(url: str, page: str) -> dict[str, Any]:
    with httpx.Client(
        base_url=url, headers={"Origin": url}, trust_env=False, timeout=120
    ) as client:
        pt.sign_in(client)
        return pt.read_page(client, page, BODY)


def bench(stack: dev_stack.Stack, project: str) -> int:
    url = stack.url
    network = f"{project}_query"
    sh(
        *stack.compose(
            "up", "-d", "--no-recreate", "--scale", f"anfra={INSTANCES}", "anfra"
        ).argv
    )
    time.sleep(20)
    containers = anfra_containers(project)
    if len(containers) != INSTANCES:
        raise SystemExit(
            f"expected {INSTANCES} anfra containers, found {len(containers)}"
        )
    client = httpx.Client(
        base_url=url, headers={"Origin": url}, trust_env=False, timeout=120
    )
    pt.sign_in(client)
    print("waiting for sample data", flush=True)
    wait_until_readable(client)
    results: dict[str, dict[str, list[float]]] = {}

    def record(key: str, value: float) -> None:
        arm_name, metric = key.split("|", 1)
        results.setdefault(arm_name, {}).setdefault(metric, []).append(value)

    # Warm every instance's compiled program before measuring.
    arm(project, network, containers, INSTANCES)
    for _ in range(3):
        pt.restart_api(project, url, client)
        pt.sign_in(client)
        for page in PAGES:
            pt.read_page(client, page, BODY)
    load: list[float] = []
    for number in range(ROUNDS):
        order = [1, INSTANCES] if number % 2 == 0 else [INSTANCES, 1]
        for count in order:
            name = "one" if count == 1 else "four"
            arm(project, network, containers, count)
            for page in PAGES:
                pt.restart_api(project, url, client)
                pt.sign_in(client)
                single = pt.read_page(client, page, BODY)
                record(f"{name}|{page} one reader client_ms", single["client_ms"])
                record(
                    f"{name}|{page} one reader warehouse_ms",
                    single["server"]["warehouse_ms"],
                )
                pt.restart_api(project, url, client)
                with ThreadPoolExecutor(4) as pool:
                    reads = list(pool.map(reader, [url] * 4, [page] * 4))
                record(
                    f"{name}|{page} four readers max client_ms",
                    max(r["client_ms"] for r in reads),
                )
                record(
                    f"{name}|{page} four readers median client_ms",
                    statistics.median(r["client_ms"] for r in reads),
                )
            load.append(os.getloadavg()[0])
            print(f"round {number} {name} done, load {load[-1]:.1f}", flush=True)
    summary = {
        arm_name: {
            metric: {"median": statistics.median(v), "n": len(v)}
            for metric, v in metrics.items()
        }
        for arm_name, metrics in results.items()
    }
    summary["load_1m"] = {
        "min": min(load),
        "max": max(load),
        "median": statistics.median(load),
    }
    print("SUMMARY " + json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
