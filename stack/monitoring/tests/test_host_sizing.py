"""The host collector reports each service's memory limit and out-of-memory
kills, the host's memory and CPUs, and what mb sizing apply sized it from."""

import importlib
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1]))
host = importlib.import_module("host_metrics")
API = "a" * 64
ANFRA = ("d" * 64, "e" * 64)
SIZED = (
    "# Written by mb sizing apply.\n"
    "# Sized from 32000 MiB and 8 CPUs ({source}) for a budget of\n"
    "# 30976 MiB and 8 CPUs, CPU mode share. Never edit it: change a setting\n"
    "MB_HOST_JOBS_MEMORY=20000m\n"
)


def run(argv: list[str]) -> str:
    if argv[1:3] == ["image", "ls"]:
        return ""
    if argv[1] == "ps":
        return "\n".join([API, *ANFRA])
    if argv[1:3] == ["container", "inspect"]:
        return "\n".join(
            f"{each} {'api' if each == API else 'anfra'} 2026-10-28T12:00:00Z none"
            for each in argv[5:]
        )
    return "\n".join(
        f"{each} 1.00% {'900MiB / 1GiB' if each == API else '1GiB / 2GiB'}"
        for each in argv[6:]
    )


def events(path: Path, killed: int) -> None:
    path.mkdir(parents=True)
    (path / "memory.events").write_text(
        f"low 0\nhigh 0\nmax 12\noom {killed}\noom_kill {killed}\noom_group_kill 0\n"
    )


def samples(directory: Path, name: str) -> list[str]:
    return (directory / name).read_text().splitlines()


def test_limits_and_kills_are_reported_per_service(tmp_path: Path) -> None:
    cgroup = tmp_path / "cgroup"
    # Both cgroup layouts Docker uses: the systemd driver's and cgroupfs.
    events(cgroup / "system.slice" / f"docker-{API}.scope", 0)
    events(cgroup / "system.slice" / f"docker-{ANFRA[0]}.scope", 2)
    events(cgroup / "docker" / ANFRA[1], 1)

    assert host.collect(tmp_path, "host_sizing_probe", run, now=1, cgroup=cgroup)

    usage = samples(tmp_path, "metrics_book_host_usage.prom")
    assert 'metrics_book_container_memory_limit_bytes{service="api"} 1073741824' in (
        usage
    )
    assert (
        'metrics_book_container_memory_limit_bytes{service="anfra"} 4294967296' in usage
    )
    assert 'metrics_book_container_oom_kills{service="api"} 0' in usage
    assert 'metrics_book_container_oom_kills{service="anfra"} 3' in usage


def test_an_unreadable_count_is_absent_never_zero(tmp_path: Path) -> None:
    cgroup = tmp_path / "cgroup"
    events(cgroup / "system.slice" / f"docker-{ANFRA[0]}.scope", 0)

    assert host.collect(tmp_path, "host_sizing_probe", run, now=1, cgroup=cgroup)

    usage = "\n".join(samples(tmp_path, "metrics_book_host_usage.prom"))
    assert "metrics_book_container_oom_kills" not in usage


def test_invalid_memory_events_fail_the_inventory(tmp_path: Path) -> None:
    cgroup = tmp_path / "cgroup"
    path = cgroup / "system.slice" / f"docker-{API}.scope"
    path.mkdir(parents=True)
    (path / "memory.events").write_text("oom_kill many\n")

    assert not host.collect(tmp_path, "host_sizing_probe", run, cgroup=cgroup)
    assert samples(tmp_path, "metrics_book_host_status.prom") == [
        "metrics_book_host_inventory_failed 1"
    ]


@pytest.mark.parametrize(
    ("source", "reported"), [("docker info", True), ("flags", False)]
)
def test_the_host_and_what_it_was_sized_from(
    tmp_path: Path, source: str, reported: bool
) -> None:
    sized = tmp_path / "sizing.env"
    sized.write_text(SIZED.format(source=source))

    assert host.collect(
        tmp_path, "host_sizing_probe", run, now=1, cgroup=tmp_path, sized=sized
    )

    found = samples(tmp_path, "metrics_book_host.prom")
    memory = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
    assert f"metrics_book_host_memory_bytes {memory}" in found
    assert f"metrics_book_host_cpus {os.cpu_count()}" in found
    sized_from = [
        "metrics_book_host_sized_from_memory_bytes 33554432000",
        "metrics_book_host_sized_from_cpus 8",
    ]
    # A file sized by hand for another host says nothing about this one.
    assert all((line in found) is reported for line in sized_from)


def test_a_sized_file_not_written_by_apply_fails_the_inventory(
    tmp_path: Path,
) -> None:
    sized = tmp_path / "sizing.env"
    sized.write_text("POSTGRES_PASSWORD=x\n" + SIZED.format(source="docker info"))

    assert not host.collect(
        tmp_path, "host_sizing_probe", run, cgroup=tmp_path, sized=sized
    )
    assert not (tmp_path / "metrics_book_host.prom").exists()


def test_the_collector_reads_the_file_mb_sizing_apply_writes(tmp_path: Path) -> None:
    from metrics_book import sizing

    result = sizing.size(sizing.Host(memory_mib=32000, cpus=8, source="docker info"))
    sized = tmp_path / "acme.sizing.env"
    sized.write_text(result.env_file())

    assert host.host_samples(sized)[2:] == [
        "metrics_book_host_sized_from_memory_bytes 33554432000",
        "metrics_book_host_sized_from_cpus 8",
    ]
