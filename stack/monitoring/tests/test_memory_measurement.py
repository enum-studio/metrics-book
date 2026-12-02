from __future__ import annotations

import importlib
import json
import sys
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable

    from measure_memory import Frame

sys.path.insert(0, str(Path(__file__).parents[1]))
memory = importlib.import_module("measure_memory")


def frames() -> list[Frame]:
    return [
        memory.Frame(
            timestamp=f"2026-11-10T12:00:{index:02d}+00:00",
            offset_seconds=index * 5,
            phase="idle",
            services={
                name: memory.ServiceSample(
                    total_bytes=(100 if index == service_index else 10) * 1048576,
                    working_set_bytes=(90 if index == service_index else 5) * 1048576,
                    cpu_seconds=Decimal(index),
                    oom=0,
                    restarts=0,
                )
                for service_index, name in enumerate(memory.SERVICES)
            },
            host={
                "total_bytes": 8 * 1024**3,
                "available_bytes": 4 * 1024**3,
                "oom_kill": 0,
                "swap_used_bytes": 0,
            },
            telemetry={"active_series": 100, "disk_bytes": 1000},
        )
        for index in range(20)
    ]


def test_totals_are_summed_at_each_timestamp() -> None:
    result = memory.evaluate(frames(), expected_frames=20)
    total = result["summed_per_timestamp"]["total_bytes"]
    assert total["max"] == 150 * 1048576
    assert total["p95"] == 150 * 1048576
    individual_maxima = sum(
        value["total_bytes"]["max"] for value in result["services"].values()
    )
    assert individual_maxima == 600 * 1048576
    assert total["p95"] != individual_maxima
    assert total["max"] != individual_maxima
    assert result["summed_per_timestamp"]["working_set_bytes"]["max"] == 115 * 1048576
    assert memory.megabytes(1048576) == Decimal("1.048576")
    assert memory.mebibytes(1048576) == Decimal("1")
    assert memory.megabytes(1000000) == Decimal("1")
    assert memory.mebibytes(1000000) == Decimal("0.95367431640625")


@pytest.mark.parametrize(
    "failure", ["service", "timestamp", "oom", "restart", "host_oom", "duplicate"]
)
def test_missing_samples_or_oom_prevent_a_success_report(failure: str) -> None:
    samples = frames()
    if failure == "service":
        del samples[1].services[memory.SERVICES[0]]
    elif failure == "timestamp":
        samples.pop(1)
    elif failure == "host_oom":
        samples[1].host["oom_kill"] = 1
    elif failure == "duplicate":
        samples[1] = replace(samples[1], timestamp=samples[0].timestamp)
    else:
        name = memory.SERVICES[0]
        sample = samples[1].services[name]
        samples[1].services[name] = (
            replace(sample, oom=1) if failure == "oom" else replace(sample, restarts=1)
        )
    with pytest.raises(memory.MeasurementError):
        memory.evaluate(samples, expected_frames=20)


def test_estimate_miss_is_separate_from_headroom() -> None:
    samples = frames()
    result = memory.evaluate(samples, expected_frames=20)
    assert result["estimate_hit"] is False
    assert result["safe_headroom"] is True
    samples[5].host["available_bytes"] = 1000000
    assert memory.evaluate(samples, expected_frames=20)["safe_headroom"] is False
    samples[5].host["available_bytes"] = 4 * 1024**3
    samples[5].host["swap_used_bytes"] = 4096
    assert memory.evaluate(samples, expected_frames=20)["safe_headroom"] is False


def test_project_label_filter_excludes_other_projects_from_the_numbers() -> None:
    rows = [
        ("measured", name, f"{index:064x}")
        for index, name in enumerate(memory.SERVICES, 1)
    ]
    rows += [
        ("other", name, f"{index + 100:064x}")
        for index, name in enumerate(memory.SERVICES, 1)
    ]
    samples = {
        identifier: memory.ServiceSample(
            1 if project == "measured" else 999, 1, Decimal(0), 0, 0
        )
        for project, _, identifier in rows
    }
    selected = memory.select_inventory(rows, "measured")
    frame = replace(
        frames()[0],
        services={name: samples[identifier] for name, identifier in selected.items()},
    )
    result = memory.evaluate([frame], expected_frames=1)
    assert result["summed_per_timestamp"]["total_bytes"]["max"] == 6


def test_each_frame_rechecks_the_selected_project_inventory() -> None:
    rows = [("measured", "victoriametrics", "a" * 64)]
    expected = memory.select_inventory(rows, "measured")
    memory.select_inventory(rows, "measured", expected=expected)
    rows[0] = ("measured", "victoriametrics", "b" * 64)
    with pytest.raises(memory.MeasurementError) as failed:
        memory.select_inventory(rows, "measured", expected=expected)
    assert failed.value.code == "restart"


def test_failure_evidence_never_copies_exception_text() -> None:
    report: dict[str, object] = {}
    error = memory.MeasurementError(
        "synthetic-secret-text", code="restart", service="gatus"
    )
    memory.record_failure(report, error, stage="load", service=None)
    assert report == {
        "status": "failed",
        "failure": {"code": "restart", "stage": "load", "service": "gatus"},
    }
    assert "synthetic-secret-text" not in json.dumps(report)
    memory.record_failure(
        report, ValueError("synthetic-secret-text"), stage="scrape", service="api"
    )
    assert report["failure"] == {
        "code": "missing_sample",
        "stage": "scrape",
        "service": "api",
    }


def test_initial_empty_scrape_is_reported_as_readiness_failure() -> None:
    with pytest.raises(memory.MeasurementError) as failed:
        memory.require_scrapes({"active_series": None, "up": {}, "age": {}})
    assert failed.value.stage == "scrape_readiness"
    jobs = {name: 1 for name in ("node", "postgres", "api", "gatus")}
    memory.require_scrapes(
        {"active_series": 100, "up": jobs, "age": {name: 0 for name in jobs}}
    )


def test_evidence_is_generated_from_summaries_and_keeps_frames_local(
    tmp_path: Path,
) -> None:
    samples = frames()
    report = {
        "status": "measured",
        "started_at": "2026-11-10T12:00:00+00:00",
        "finished_at": "2026-11-10T12:01:35+00:00",
        "warehouses": {
            "duckdb": {
                "frames": samples,
                "summary": memory.evaluate(samples, expected_frames=20),
                "workload": {"status": "passed", "wall_seconds": 10},
                "other_containers_start": {"container_count": 2},
                "other_containers_end": {"container_count": 3},
            }
        },
    }
    output = tmp_path / "evidence.md"
    compact = memory.write_evidence(output, report, tmp_path / "state")
    assert "frames" not in compact["warehouses"]["duckdb"]
    raw = json.loads(Path(compact["raw_samples"]).read_text())
    assert len(raw["warehouses"]["duckdb"]["frames"]) == 20
    assert output.read_text() == memory.render_evidence(compact)
    assert "94.371840" in output.read_text()
    summary = compact["warehouses"]["duckdb"]["summary"]
    summary["services"]["victoriametrics"]["working_set_bytes"]["max"] = "1234567"
    assert "1.234567" in memory.render_evidence(compact)


@pytest.mark.parametrize("preset", [False, True])
def test_plain_script_owns_run_ids_and_removes_recorded_images(
    monkeypatch: pytest.MonkeyPatch, preset: bool, docker_output: Callable[..., str]
) -> None:
    import os
    from uuid import uuid4

    # The script puts stack/e2e on its path in main(); this test does the same.
    monkeypatch.syspath_prepend(str(memory.ROOT / "stack/e2e"))
    import e2e_support
    from docker_test_support import run_directory

    from metrics_book.dev.images import base_images
    from metrics_book.init import init_project

    chosen = {name: uuid4().hex for name in ("MB_TEST_DOCKER_RUN_ID", "MB_E2E_RUN_ID")}
    for name, value in chosen.items():
        if preset:
            monkeypatch.setenv(name, value)
        else:
            monkeypatch.delenv(name, raising=False)
    with e2e_support.owned_run():
        for name in chosen:
            assert len(os.environ[name]) == 32
            # An inherited id belongs to another run's manifest, so never reuse it.
            assert os.environ[name] != chosen[name]
        assert os.environ["MB_TEST_DOCKER_CHECKOUT"] == str(
            e2e_support.CORE_ROOT.resolve()
        )
        assert os.environ["MB_TEST_DOCKER_OWNER"] == str(os.getpid())
        assert os.environ["MB_TEST_DOCKER_RUN_ID"] in e2e_support.e2e_name("memory")
        root = e2e_support.prebuilt_root("sample", "duckdb")
        root.parent.mkdir(parents=True, exist_ok=True)
        init_project(root, "memory_cleanup_" + uuid4().hex[:12])
        e2e_support.run(["git", "init", "--quiet"], cwd=root)
        e2e_support.commit_project(root)
        images = e2e_support.record_project_images(root)
        base = base_images(e2e_support.CORE_ROOT / "stack/compose.yml")["cerbos"]
        for image in images:
            docker_output("tag", base, image)
        directory = run_directory()
        assert directory.exists()
    assert not directory.exists()
    assert not root.exists()
    for image in images:
        assert not docker_output(
            "image", "ls", "--quiet", "--filter", "reference=" + image
        )
