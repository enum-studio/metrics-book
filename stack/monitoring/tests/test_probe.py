import importlib
import json
import sys
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).parents[1]))
probe = importlib.import_module("probe")


def sentinel_scrape(sentinel: str) -> str:
    return "\n".join(
        f'{metric}{{id="{sentinel}"}} 1'
        for metric in (
            "container_cpu_usage_seconds_total",
            "container_memory_working_set_bytes",
            "container_start_time_seconds",
        )
    )


def test_empty_container_scrape_is_failed_evidence() -> None:
    # A successful HTTP response from cAdvisor can contain only its own metrics.
    scrape = """# HELP cadvisor_version_info A metric with a constant '1' value.
# TYPE cadvisor_version_info gauge
cadvisor_version_info{cadvisorVersion="v0.60.6",kernelVersion="6.12.0"} 1
# HELP container_last_seen Last time a container was seen by the exporter
# TYPE container_last_seen gauge
container_last_seen{id="/"} 1793188800
"""
    assert not probe.evaluate_scrape(200, scrape, "/docker/" + "a" * 64)
    sentinel = "/system.slice/docker-" + "a" * 64 + ".scope"
    scrape = sentinel_scrape(sentinel)
    assert probe.evaluate_scrape(200, scrape, sentinel)
    assert not probe.evaluate_scrape(503, scrape, sentinel)
    assert not probe.evaluate_scrape(200, scrape.replace(" 1", " 0"), sentinel)
    assert not probe.evaluate_scrape(200, scrape, "/docker/" + "b" * 64)


def test_restarts_only_is_selected_after_both_collection_modes_fail() -> None:
    selected = probe.select_mode({"docker_only": [False, False], "raw": [False, False]})
    assert selected == {"mode": "restarts_only", "flags": [], "mounts": []}
    assert "socket" not in str(selected)
    assert "privileged" not in str(selected)
    assert (
        probe.select_mode({"docker_only": [True, False], "raw": [True, True]})["mode"]
        == "raw"
    )
    assert (
        probe.select_mode({"docker_only": [True, True], "raw": [True, True]})["mode"]
        == "docker_only"
    )


def test_check_rejects_an_unmeasured_architecture() -> None:
    with pytest.raises(probe.ProbeError, match=r"arm64.*round.trip"):
        probe.check_round_trips({"amd64": {"round_trip": True}, "arm64": None})
    probe.check_round_trips(
        {"amd64": {"round_trip": True}, "arm64": {"round_trip": True}}
    )
    with pytest.raises(probe.ProbeError, match="exact seven"):
        probe.check(
            {
                "restore": {
                    architecture: {"round_trip": True}
                    for architecture in probe.ARCHITECTURES
                },
                "source_hashes": probe.source_hashes(),
                "images": {},
            }
        )


def test_nested_evidence_rejects_boolean_claims() -> None:
    for section in ("age", "runtime", "restore", "memory", "cadvisor"):
        with pytest.raises(probe.ProbeError, match=section):
            probe.validate_measurement(section, True)


@pytest.mark.parametrize("architecture", probe.ARCHITECTURES)
def test_restore_requires_psql_closure_and_version(architecture: str) -> None:
    evidence = json.loads((probe.HERE / "pins.json").read_text())["restore"][
        architecture
    ]
    evidence["libraries"] = [
        path for path in evidence["libraries"] if path != "/usr/local/bin/psql"
    ]
    evidence["versions"] = [
        v for v in evidence["versions"] if not v.startswith("psql ")
    ]
    with pytest.raises(probe.ProbeError, match="restore"):
        probe.validate_measurement("restore", evidence)
    evidence["versions"].insert(2, evidence["versions"][0].replace("pg_dump", "psql"))
    with pytest.raises(probe.ProbeError, match="restore"):
        probe.validate_measurement("restore", evidence)
    evidence["libraries"].append("/usr/local/bin/psql")
    probe.validate_measurement("restore", evidence)


def test_layout_fixture_never_proves_host_portability() -> None:
    records = [
        {
            "mode": mode,
            "layout": layout,
            "architecture": architecture,
            "source": "fixture",
            "worker_architecture": architecture,
            "sentinel": layout.format(id="a" * 64),
            "http_status": 200,
            "scrape": sentinel_scrape(layout.format(id="a" * 64)),
        }
        for mode in ("docker_only", "raw")
        for layout in probe.LAYOUTS
        for architecture in probe.ARCHITECTURES
    ]
    assert probe.collection_selection(records)["mode"] == "restarts_only"


def test_measurement_sources_exclude_tests_and_unrelated_services() -> None:
    hashes = probe.source_hashes()
    assert set(hashes) == {
        "stack/monitoring/probe.py",
        "stack/monitoring/probe.yml",
        "stack/monitoring/host_metrics.py",
        "stack/compose.yml#services.postgres.image",
    }


def test_the_evidence_names_the_images_compose_starts() -> None:
    """Most monitoring tests start the images in pins.json, not those in compose.

    This reads two files and needs no Docker, so every pull request runs it.
    """
    compose = yaml.safe_load((probe.ROOT / "stack/compose.yml").read_text())
    started = {
        name: service["image"]
        for name, service in compose["services"].items()
        if service.get("profiles") == ["restarts_only"]
    }
    pins = json.loads((probe.HERE / "pins.json").read_text())["images"]
    # The probe measures cAdvisor too, which the stack does not start.
    recorded = {
        {"victoria_metrics": "victoriametrics"}.get(name, name): (
            f"{pin['candidate']}@{pin['index']}"
        )
        for name, pin in pins.items()
        if name != "cadvisor"
    }
    assert started == recorded, (
        "stack/compose.yml starts other monitoring images than pins.json records. "
        "Run stack/monitoring/probe.py on a server and commit the two files it "
        "writes in the same pull request"
    )


def test_check_names_stale_measurement_inputs_and_repair_command() -> None:
    pins = json.loads((probe.HERE / "pins.json").read_text())
    pins["source_hashes"] = probe.source_hashes()
    pins["source_hashes"]["stack/monitoring/probe.yml"] = "0" * 64
    with pytest.raises(
        probe.ProbeError,
        match=r"stale inputs: stack/monitoring/probe.yml;.*"
        r"uv run python stack/monitoring/probe.py",
    ):
        probe.check(pins)
