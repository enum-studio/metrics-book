import importlib
import json
import sys
import time
from collections.abc import Callable
from pathlib import Path

import pytest
from test_monitoring_config import scoped_name

sys.path.insert(0, str(Path(__file__).parents[1]))
host = importlib.import_module("host_metrics")
CONTAINER = "b" * 64
STATS = "{{.ID}} {{.CPUPerc}} {{.MemUsage}}"


@pytest.mark.parametrize(
    ("container", "service", "stats", "passed"),
    [
        (CONTAINER, "api", f"{CONTAINER} 125.50% 12.5MiB / 1GiB", True),
        ("--help", "api", "", False),
        (CONTAINER, 'bad"label', "", False),
        (CONTAINER, "bad\nlabel", "", False),
        (CONTAINER, "api", "", False),
        (CONTAINER, "api", f"{CONTAINER} -- -- / --", False),
        (CONTAINER, "api", f"{CONTAINER} NaN% 12MiB / 1GiB", False),
        (CONTAINER, "api", f"{CONTAINER} 1% garbage / 1GiB", False),
        (CONTAINER, "api", f"{'c' * 64} 1% 12MiB / 1GiB", False),
    ],
)
def test_host_usage(
    tmp_path: Path, container: str, service: str, stats: str, passed: bool
) -> None:
    usage = tmp_path / "metrics_book_host_usage.prom"
    usage.write_text('metrics_book_container_cpu_percent{service="old"} 99\n')
    calls: list[list[str]] = []

    def run(argv: list[str]) -> str:
        calls.append(argv)
        if argv[1:3] == ["image", "ls"]:
            return ""
        if argv[1] == "ps":
            return container
        if argv[1] == "inspect" or argv[1:3] == ["container", "inspect"]:
            return f"{container} {service} 2026-10-28T12:00:00Z none"
        assert argv == [
            "docker",
            "stats",
            "--no-stream",
            "--no-trunc",
            "--format",
            STATS,
            CONTAINER,
        ]
        return stats

    assert host.collect(tmp_path, "host_usage_probe", run, now=1234) is passed
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        f"metrics_book_host_inventory_failed {0 if passed else 1}\n"
    )
    if passed:
        assert usage.read_text() == (
            'metrics_book_container_cpu_percent{service="api"} 125.50\n'
            'metrics_book_container_memory_bytes{service="api"} 13107200\n'
        )
    else:
        assert usage.read_text() == ""
    if container == "--help":
        assert len(calls) == 2


@pytest.mark.parametrize(
    ("health", "value"),
    [("healthy", 1), ("none", 1), ("starting", 0), ("unhealthy", 0)],
)
def test_container_health(tmp_path: Path, health: str, value: int) -> None:
    def run(argv: list[str]) -> str:
        if argv[1:3] == ["image", "ls"]:
            return ""
        if argv[1] == "ps":
            return CONTAINER
        if argv[1] == "inspect" or argv[1:3] == ["container", "inspect"]:
            return f"{CONTAINER} api 2026-10-28T12:00:00Z {health}"
        return f"{CONTAINER} 1% 12MiB / 1GiB"

    assert host.collect(tmp_path, "host_usage_probe", run, now=1234)
    assert (
        f'metrics_book_container_healthy{{service="api"}} {value}\n'
        in (tmp_path / "metrics_book_host.prom").read_text()
    )


def create_health_container(docker: Callable[..., str], state: str, name: str) -> None:
    pins = json.loads((Path(__file__).parents[1] / "pins.json").read_text())
    image = pins["images"]["node_exporter"]
    docker(
        "create",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "32m",
        "--cpus",
        "0.1",
        "--restart",
        "always",
        "--label",
        "com.docker.compose.service=jobs",
        "--entrypoint",
        "/bin/sh",
        *(
            [
                "--health-cmd",
                "true",
                "--health-interval",
                "1s",
                "--health-timeout",
                "1s",
            ]
            if state == "Healthy"
            else ["--no-healthcheck"]
        ),
        f"{image['candidate']}@{image['index']}",
        "-c",
        "exit 1" if state == "Restarting" else "sleep 3600",
    )


def test_real_container_health_projection(docker: Callable[..., str]) -> None:
    states = {
        "Running": "none",
        "Healthy": "healthy",
        "Paused": "unhealthy",
        "Restarting": "unhealthy",
    }
    names = {state: scoped_name("health") for state in states}
    created = []
    try:
        for state in states:
            create_health_container(docker, state, names[state])
            created.append(names[state])
        docker("start", *created)
        docker("pause", names["Paused"])
        deadline = time.monotonic() + 120
        pending = dict(names)
        while pending:
            for state, name in list(pending.items()):
                condition = (
                    "{{.State.Health.Status}}"
                    if state == "Healthy"
                    else "{{.State." + state + "}}"
                )
                expected = "healthy" if state == "Healthy" else "true"
                # Observe restarting and its projection in the same daemon reply.
                state_value, projection = docker(
                    "inspect",
                    "--format",
                    condition + "\n" + host.CONTAINER_FORMAT,
                    name,
                ).split("\n", 1)
                if state_value != expected:
                    continue
                fields = projection.split()
                assert len(fields) == 4
                assert fields[1] == "jobs" and fields[3] == states[state]
                del pending[state]
            assert not pending or time.monotonic() < deadline, pending
            if pending:
                time.sleep(0.05)
    finally:
        if created:
            docker("rm", "--force", *created)
