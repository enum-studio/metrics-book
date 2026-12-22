"""A step the kernel kills for memory fails as step.out_of_memory."""

import json
import os
import platform
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import pytest
from runner_support import steps
from testkit.postgres import TEST_WAIT_SECONDS, container_name

from metrics_book.output import codes
from metrics_book_runner import step_memory
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.identity import launch_child
from metrics_book_runner.refusals import StepRefusal

MIB = 2**20
GIB = 2**30


def fake_cgroup(
    tmp_path: Path, *, limit: int | str = 2560 * MIB, kills: int = 0, peak: int = 0
) -> Path:
    cgroup = tmp_path / "cgroup"
    cgroup.mkdir(exist_ok=True)
    (cgroup / "memory.max").write_text(f"{limit}\n")
    (cgroup / "memory.peak").write_text(f"{peak}\n")
    (cgroup / "memory.events").write_text(
        f"low 0\nhigh 0\nmax 12\noom 3\noom_kill {kills}\noom_group_kill 0\n"
    )
    return cgroup


def classify(cgroup: Path, exit_code: int, before: int | None) -> StepRefusal | None:
    return step_memory.out_of_memory(
        "dbt build",
        exit_code,
        kills_before=before,
        cgroup=cgroup,
        step_peak_bytes=1800 * MIB,
        duckdb_limit_mib=1536,
    )


def test_a_sigkill_while_the_oom_kill_count_rose_names_the_limit_and_a_fit(
    tmp_path: Path,
) -> None:
    cgroup = fake_cgroup(tmp_path, kills=5, peak=2559 * MIB)

    refusal = classify(cgroup, -9, before=4)

    assert refusal is not None
    refused = refusal.refused
    assert refused.code == codes.STEP_OUT_OF_MEMORY == "step.out_of_memory"
    assert (refused.field, refused.value) == ("MB_JOBS_MEMORY", 2560)
    assert "limit is 2560 MiB" in refused.rule
    assert "step's own peak was 1800 MiB" in refused.rule
    assert "container's peak was 2559 MiB" in refused.rule
    assert "DuckDB's own limit was 1536 MiB" in refused.rule
    # Twice 2,560 MiB is 5 GiB.
    assert "mb sizing set MB_JOBS_MEMORY 5g --env-file" in refused.suggestion
    assert "mb sizing apply" in refused.suggestion
    assert "sizing.pins_exceed_budget" in refused.suggestion
    assert "MB_STACK_MEMORY" in refused.suggestion


@pytest.mark.parametrize(
    ("limit", "fit"),
    [(256 * MIB, "1g"), (GIB, "2g"), (2560 * MIB, "5g"), (3 * GIB + MIB, "7g")],
)
def test_the_fit_is_twice_the_limit_rounded_up_to_a_whole_gib(
    limit: int, fit: str
) -> None:
    assert step_memory.fitting_jobs_memory(limit) == fit


@pytest.mark.parametrize(
    ("exit_code", "before", "kills"),
    [
        (-9, 5, 5),  # SIGKILL, but the kernel's count did not move: a person's kill
        (-9, None, 5),  # no count before the step
        (1, 4, 5),  # the count moved, the step ended on its own
        (0, 4, 5),
        (-15, 4, 5),
    ],
)
def test_any_other_end_is_not_called_out_of_memory(
    tmp_path: Path, exit_code: int, before: int | None, kills: int
) -> None:
    assert classify(fake_cgroup(tmp_path, kills=kills), exit_code, before) is None


def test_no_cgroup_or_no_limit_is_not_called_out_of_memory(tmp_path: Path) -> None:
    assert classify(tmp_path / "missing", -9, before=0) is None
    assert classify(fake_cgroup(tmp_path, limit="max", kills=5), -9, before=4) is None


def test_the_run_fails_as_out_of_memory_when_a_step_is_killed_while_the_count_rose(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cgroup = fake_cgroup(tmp_path, kills=2, peak=2500 * MIB)
    monkeypatch.setattr(step_memory, "CGROUP_ROOT", cgroup)
    script = (
        "import os, signal; "
        f"open({str(cgroup / 'memory.events')!r}, 'w').write('oom_kill 3\\n'); "
        "os.kill(os.getpid(), signal.SIGKILL)"
    )

    with pytest.raises(StepRefusal) as raised:
        context.run_step("transform", "dbt_build", [sys.executable, "-c", script])

    assert raised.value.code == "step.out_of_memory"
    (step,) = steps(context)
    assert step["status"] == "failed"
    detail = step["detail"]
    assert isinstance(detail, dict)
    assert detail["error"] == "step.out_of_memory"
    assert detail["exit_code"] == -9
    assert detail["refusal"]["field"] == "MB_JOBS_MEMORY"


def test_a_sigkill_without_a_kernel_kill_fails_as_before(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(step_memory, "CGROUP_ROOT", fake_cgroup(tmp_path, kills=2))
    script = "import os, signal; os.kill(os.getpid(), signal.SIGKILL)"

    with pytest.raises(StepFailed, match="step transform exited with code -9"):
        context.run_step("transform", "dbt_build", [sys.executable, "-c", script])

    assert steps(context)[0]["detail"] == {"exit_code": -9}


@pytest.mark.skipif(platform.system() != "Linux", reason="oom_score_adj is Linux's")
def test_a_step_starts_with_the_highest_oom_score_adj() -> None:
    process, _ = launch_child(
        [
            sys.executable,
            "-I",
            "-c",
            "print(open('/proc/self/oom_score_adj').read().strip())",
        ],
        {"PATH": os.defpath},
        stdin=subprocess.DEVNULL,
    )
    output, _ = process.communicate(timeout=TEST_WAIT_SECONDS)

    assert process.returncode == 0
    assert output.decode().strip() == "1000"


# Runs as the worker in a small container: it holds more than the step will, so
# the kernel picks the worker unless the step raised its own oom_score_adj.
PROBE = """
import json, os, subprocess, sys
from metrics_book_runner import step_memory
from metrics_book_runner.identity import launch_child
held = b"x" * (48 * 2**20)

def step(code):
    before = step_memory.oom_kill_count(step_memory.CGROUP_ROOT)
    process, _ = launch_child(
        [sys.executable, "-I", "-c", code],
        {"PATH": os.defpath},
        stdin=subprocess.DEVNULL,
    )
    process.communicate()
    refusal = step_memory.out_of_memory(
        "probe",
        process.returncode,
        kills_before=before,
        cgroup=step_memory.CGROUP_ROOT,
        step_peak_bytes=0,
        duckdb_limit_mib=None,
    )
    return {
        "returncode": process.returncode,
        "refusal": refusal.refused.__dict__ if refusal else None,
    }

grow = "chunks = []\\nwhile True: chunks.append(b'x' * 2**20)"
print(json.dumps({"over": step(grow), "next": step("print(1)"), "held": len(held)}))
"""


@pytest.mark.skipif(platform.system() != "Linux", reason="needs a Linux cgroup")
def test_a_step_over_a_small_limit_fails_out_of_memory_and_the_worker_goes_on(
    runner_image: str,
) -> None:
    name = f"{container_name()}_oom_{uuid4().hex}"
    try:
        result = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                f"--name={name}",
                "--memory=128m",
                "--memory-swap=128m",
                "--entrypoint=/app/.venv/bin/python-step",
                runner_image,
                "-I",
                "-c",
                PROBE,
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=TEST_WAIT_SECONDS,
        )
    finally:
        subprocess.run(
            ["docker", "rm", "--force", name],
            capture_output=True,
            check=False,
        )

    assert result.returncode == 0, result.stderr[-2000:]
    report = json.loads(result.stdout.splitlines()[-1])
    assert report["over"]["returncode"] == -9
    refused = report["over"]["refusal"]
    assert refused["code"] == "step.out_of_memory"
    assert refused["value"] == 128
    assert "MB_JOBS_MEMORY 1g" in refused["suggestion"]
    assert report["next"]["returncode"] == 0
    assert report["held"] == 48 * MIB
