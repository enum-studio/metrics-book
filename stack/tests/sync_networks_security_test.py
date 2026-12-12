"""Activation preserves network membership and keeps state private to jobs."""

from pathlib import Path

import yaml
from testkit.compose_memory import API_CPUS, API_MEMORY

from metrics_book.sizing import API, API_MAX_CPUS, API_MEMORY_MAX_MIB

ROOT = Path(__file__).resolve().parents[2]


def test_sync_reuses_exact_networks_and_api_limits() -> None:
    services = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"]
    assert services["api"]["networks"] == [
        "edge",
        "app",
        "query",
        "monitoring",
        "report_preview",
    ]
    assert services["jobs"]["networks"] == [
        "data",
        "egress",
        "monitoring_ingest",
        "report_preview",
    ]
    # The api is always limited: the operator's pin, else what mb sizing wrote
    # for this host, else the floor an unsized 8 GiB host keeps, 512m and 1 CPU.
    assert services["api"]["deploy"]["resources"]["limits"] == {
        "memory": API_MEMORY,
        "cpus": API_CPUS,
    }
    assert API_MEMORY == "${MB_API_MEMORY:-${MB_HOST_API_MEMORY:-512m}}"
    assert API_CPUS == "${MB_API_CPUS:-${MB_HOST_API_CPUS:-1}}"
    assert (API.floor_memory_mib, API.floor_cpus) == (512, 1)
    assert (API_MEMORY_MAX_MIB, API_MAX_CPUS) == (2048, 4)
    assert services["jobs"]["cap_add"] == [
        "CHOWN",
        "SETUID",
        "SETGID",
        "KILL",
        "SETPCAP",
    ]


def test_sync_state_mount_belongs_only_to_jobs() -> None:
    document = yaml.safe_load((ROOT / "stack/compose.yml").read_text())
    owners = [
        name
        for name, service in document["services"].items()
        for mount in service.get("volumes", [])
        if mount.get("source") == "sync_state"
    ]
    assert owners == ["jobs"]
    jobs = document["services"]["jobs"]
    assert jobs["environment"]["SYNC_STATE_URI"] == "file:///data/sync"
    assert {"type": "volume", "source": "sync_state", "target": "/data/sync"} in jobs[
        "volumes"
    ]
    assert "sync_state" in document["volumes"]
