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
            'metrics_book_container_memory_limit_bytes{service="api"} 1073741824\n'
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


@pytest.mark.parametrize("sick", [None, 0, 1, 2])
@pytest.mark.parametrize("newest", [0, 1, 2])
def test_a_service_with_several_containers_is_reported_once_from_all_of_them(
    tmp_path: Path, sick: int | None, newest: int
) -> None:
    # mb sizing runs several anfra processes on a larger host. One that is
    # unhealthy or has restarted must show, whichever of them it is.
    anfra = [character * 64 for character in "def"]
    listed = [*anfra, CONTAINER]

    def inspected(container: str) -> str:
        if container == CONTAINER:
            return f"{container} api 2026-10-28T12:00:00Z healthy"
        index = anfra.index(container)
        started = "2026-10-28T12:30:00Z" if index == newest else "2026-10-28T12:00:00Z"
        health = "unhealthy" if index == sick else "healthy"
        return f"{container} anfra {started} {health}"

    def used(container: str) -> str:
        if container == CONTAINER:
            return f"{container} 1.00% 12MiB / 1GiB"
        cpu = ("10.25", "100.50", "0.00")[anfra.index(container)]
        return f"{container} {cpu}% 512.5MiB / 2GiB"

    def run(argv: list[str]) -> str:
        if argv[1:3] == ["image", "ls"]:
            return ""
        if argv[1] == "ps":
            return "\n".join(listed)
        if argv[1:3] == ["container", "inspect"]:
            return "\n".join(map(inspected, argv[5:]))
        return "\n".join(map(used, argv[6:]))

    assert host.collect(tmp_path, "host_usage_probe", run, now=1234)
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        "metrics_book_host_inventory_failed 0\n"
    )
    host_samples = (tmp_path / "metrics_book_host.prom").read_text().splitlines()
    assert {
        line for line in host_samples if line.startswith("metrics_book_container_")
    } == {
        *(
            f'metrics_book_container_info{{container_id="{container}",'
            f'service="{"api" if container == CONTAINER else "anfra"}"}} 1'
            for container in listed
        ),
        'metrics_book_container_healthy{service="api"} 1',
        f'metrics_book_container_healthy{{service="anfra"}} {int(sick is None)}',
        'metrics_book_container_start_time_seconds{service="api"} 1793188800.000000000',
        "metrics_book_container_start_time_seconds"
        '{service="anfra"} 1793190600.000000000',
    }
    usage = (tmp_path / "metrics_book_host_usage.prom").read_text().splitlines()
    assert sorted(usage) == [
        'metrics_book_container_cpu_percent{service="anfra"} 110.75',
        'metrics_book_container_cpu_percent{service="api"} 1.00',
        'metrics_book_container_memory_bytes{service="anfra"} 1612185600',
        'metrics_book_container_memory_bytes{service="api"} 12582912',
        # Three anfra processes of 2 GiB each: the service's limit is their sum.
        'metrics_book_container_memory_limit_bytes{service="anfra"} 6442450944',
        'metrics_book_container_memory_limit_bytes{service="api"} 1073741824',
    ]
    # One series each: node_exporter refuses a textfile that repeats one.
    names = [line.rsplit(" ", 1)[0] for line in [*host_samples, *usage]]
    assert len(set(names)) == len(names)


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
