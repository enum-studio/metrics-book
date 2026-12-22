"""A step the kernel kills for memory fails as step.out_of_memory."""

import json
import os
import platform
import re
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import pytest
from runner_support import steps
from testkit.postgres import TEST_WAIT_SECONDS, container_name

from metrics_book import sizing
from metrics_book.output import codes
from metrics_book_runner import step_memory
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.identity import CHOOM, launch_child, step_command
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import EngineLimit
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

MIB = 2**20
GIB = 2**30
ENGINE = EngineLimit("the engine's own limit", 1536)


def fake_cgroup(
    tmp_path: Path,
    *,
    limit: int | str = 2560 * MIB,
    oom: int = 3,
    kills: int = 0,
    peak: int = 0,
) -> Path:
    cgroup = tmp_path / "cgroup"
    cgroup.mkdir(exist_ok=True)
    (cgroup / "memory.max").write_text(f"{limit}\n")
    (cgroup / "memory.peak").write_text(f"{peak}\n")
    (cgroup / "memory.events").write_text(
        f"low 0\nhigh 0\nmax 12\noom {oom}\noom_kill {kills}\noom_group_kill 0\n"
    )
    return cgroup


def classify(
    cgroup: Path,
    exit_code: int,
    before: step_memory.MemoryEvents | None,
    engine: EngineLimit | None = ENGINE,
) -> StepRefusal | None:
    return step_memory.out_of_memory(
        "dbt build",
        exit_code,
        events_before=before,
        cgroup=cgroup,
        step_peak_bytes=1800 * MIB,
        engine_limit=lambda: engine,
    )


def test_a_sigkill_while_the_container_reached_its_limit_names_it_and_a_fit(
    tmp_path: Path,
) -> None:
    cgroup = fake_cgroup(tmp_path, oom=4, kills=5, peak=2559 * MIB)

    refusal = classify(cgroup, -9, before=step_memory.MemoryEvents(3, 4))

    assert refusal is not None
    refused = refusal.refused
    assert refused.code == codes.STEP_OUT_OF_MEMORY == "step.out_of_memory"
    assert (refused.field, refused.value) == ("MB_JOBS_MEMORY", 2560)
    assert "limit is 2560 MiB" in refused.rule
    assert "step's own peak was 1800 MiB" in refused.rule
    assert "container's peak was 2559 MiB" in refused.rule
    assert "the engine's own limit was 1536 MiB" in refused.rule
    # Twice 2,560 MiB is 5 GiB.
    assert "mb sizing set MB_JOBS_MEMORY 5g --env-file" in refused.suggestion
    assert "mb sizing apply --to <the sized file> --env-file" in refused.suggestion
    assert "dc up -d jobs anfra" in refused.suggestion
    assert "sizing.pins_exceed_budget" in refused.suggestion
    assert "MB_STACK_MEMORY" in refused.suggestion


def test_a_load_names_the_engine_limit_as_the_most_it_had(tmp_path: Path) -> None:
    cgroup = fake_cgroup(tmp_path, oom=4, kills=5)
    engine = EngineLimit("the engine's own limit", 1536, at_most=True)

    refusal = classify(cgroup, -9, step_memory.MemoryEvents(3, 4), engine)

    assert refusal is not None
    assert "the engine's own limit was at most 1536 MiB" in refusal.refused.rule


def test_a_kill_by_the_host_while_the_container_stayed_under_its_limit_names_the_host(
    tmp_path: Path,
) -> None:
    # oom_kill counts the host's global killer too; oom only the container's.
    cgroup = fake_cgroup(tmp_path, oom=3, kills=5, peak=900 * MIB)
    engine_asked: list[str] = []

    def engine() -> EngineLimit:
        engine_asked.append("asked")
        return ENGINE

    refusal = step_memory.out_of_memory(
        "dbt build",
        -9,
        events_before=step_memory.MemoryEvents(3, 4),
        cgroup=cgroup,
        step_peak_bytes=800 * MIB,
        engine_limit=engine,
    )

    assert refusal is not None
    refused = refusal.refused
    assert refused.code == codes.STEP_HOST_OUT_OF_MEMORY == "step.host_out_of_memory"
    assert (refused.field, refused.value) == ("host.memory_mib", None)
    assert "host's out-of-memory killer" in refused.rule
    assert "stayed under its own limit of 2560 MiB" in refused.rule
    assert "container's peak was 900 MiB" in refused.rule
    assert "mb sizing set" not in refused.suggestion
    assert "mb sizing apply --to <the sized file>" in refused.suggestion
    assert "would make this worse" in refused.suggestion
    assert engine_asked == []


@pytest.mark.parametrize(
    ("limit", "fit"),
    [(256 * MIB, "1g"), (GIB, "2g"), (2560 * MIB, "5g"), (3 * GIB + MIB, "7g")],
)
def test_the_fit_is_twice_the_limit_rounded_up_to_a_whole_gib(
    limit: int, fit: str
) -> None:
    assert step_memory.fitting_jobs_memory(limit) == fit


@pytest.mark.parametrize("limit_mib", [256, 1024, 2560, 3073, 64 * 1024])
def test_the_suggested_commands_pass_mb_sizing_grammar_and_floors(
    tmp_path: Path, limit_mib: int
) -> None:
    cgroup = fake_cgroup(tmp_path, limit=limit_mib * MIB, oom=4, kills=5)
    refusal = classify(cgroup, -9, before=step_memory.MemoryEvents(3, 4))
    assert refusal is not None

    suggestion = refusal.refused.suggestion
    match = re.search(r"mb sizing set (MB_JOBS_MEMORY) (\S+) --env-file ", suggestion)
    assert match is not None
    name, value = match.groups()
    sizing.check_value(name, value)  # mb sizing set's own grammar
    assert sizing.memory_mib(value, field=name) >= sizing.JOBS.min_pin_mib
    assert sizing.memory_mib(value, field=name) >= 2 * limit_mib
    commands = re.findall(
        r"mb sizing (?:set|apply) [^,.]*--env-file [^,.]+", suggestion
    )
    assert [command.split()[2] for command in commands] == ["set", "apply"]
    for command in commands:
        assert "--env-file <the stack's env file>" in command
        assert "--project-name <the stack's compose project>" in command


@pytest.mark.parametrize(
    ("exit_code", "before", "oom", "kills"),
    [
        # SIGKILL, but no killer's count moved: a person's kill.
        (-9, step_memory.MemoryEvents(4, 5), 4, 5),
        (-9, None, 4, 5),  # no count before the step
        (1, step_memory.MemoryEvents(3, 4), 4, 5),  # it ended on its own
        (0, step_memory.MemoryEvents(3, 4), 4, 5),
        (-15, step_memory.MemoryEvents(3, 4), 4, 5),
    ],
)
def test_any_other_end_is_not_called_out_of_memory_or_asks_the_engine(
    tmp_path: Path,
    exit_code: int,
    before: step_memory.MemoryEvents | None,
    oom: int,
    kills: int,
) -> None:
    def engine() -> EngineLimit:
        raise AssertionError("the engine's limit is computed only after a kill")

    refusal = step_memory.out_of_memory(
        "dbt build",
        exit_code,
        events_before=before,
        cgroup=fake_cgroup(tmp_path, oom=oom, kills=kills),
        step_peak_bytes=0,
        engine_limit=engine,
    )

    assert refusal is None


def test_no_cgroup_or_no_limit_is_not_called_out_of_memory(tmp_path: Path) -> None:
    before = step_memory.MemoryEvents(3, 4)
    assert classify(tmp_path / "missing", -9, before) is None
    unlimited = fake_cgroup(tmp_path, limit="max", oom=4, kills=5)
    assert classify(unlimited, -9, before) is None


def test_duckdb_names_no_engine_limit_where_1_gib_leaves_it_no_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    warehouse = DuckdbWarehouse(build_path=tmp_path / "build.duckdb", marts=marts)
    monkeypatch.delenv("DUCKDB_HEADROOM_BYTES", raising=False)

    monkeypatch.setattr(duckdb_module, "CGROUP_ROOT", fake_cgroup(tmp_path, limit=GIB))
    assert warehouse.engine_limit_mib("dbt_build") is None

    monkeypatch.setattr(
        duckdb_module, "CGROUP_ROOT", fake_cgroup(tmp_path, limit=2560 * MIB)
    )
    assert warehouse.engine_limit_mib("dbt_build") == EngineLimit(
        "DuckDB's own limit", 1536
    )
    assert warehouse.engine_limit_mib("dlt_pipeline") == EngineLimit(
        "DuckDB's own limit", 1536, at_most=True
    )


def test_the_run_fails_as_out_of_memory_when_a_step_is_killed_at_the_limit(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cgroup = fake_cgroup(tmp_path, oom=1, kills=2, peak=2500 * MIB)
    monkeypatch.setattr(step_memory, "CGROUP_ROOT", cgroup)
    script = (
        "import os, signal; "
        f"open({str(cgroup / 'memory.events')!r}, 'w')"
        ".write('oom 2\\noom_kill 3\\n'); "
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


def test_a_sigkill_without_a_kernel_kill_fails_as_before_and_asks_no_engine(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(step_memory, "CGROUP_ROOT", fake_cgroup(tmp_path, kills=2))

    def engine(kind: str) -> EngineLimit:
        raise AssertionError("the engine's limit is computed only after a kill")

    monkeypatch.setattr(context.warehouse, "engine_limit_mib", engine)
    script = "import os, signal; os.kill(os.getpid(), signal.SIGKILL)"

    with pytest.raises(StepFailed, match="step transform exited with code -9"):
        context.run_step("transform", "dbt_build", [sys.executable, "-c", script])

    assert steps(context)[0]["detail"] == {"exit_code": -9}


@pytest.mark.parametrize("maintenance", [False, True])
def test_choom_runs_after_the_identity_switch(
    maintenance: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Linux")
    wrapped = [
        "/usr/bin/setpriv",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        *([] if maintenance else ["--reuid=1000", "--regid=1000", "--clear-groups"]),
        "--",
        "dbt",
        "build",
    ]

    command = step_command(wrapped)

    split = wrapped.index("--") + 1
    assert command == [
        *wrapped[:split],
        CHOOM,
        "-n",
        "1000",
        "--",
        *wrapped[split:],
    ]


@pytest.mark.skipif(platform.system() != "Linux", reason="oom_score_adj is Linux's")
def test_a_step_starts_with_the_highest_oom_score_adj_and_no_new_names() -> None:
    process, _ = launch_child(
        [
            sys.executable,
            "-I",
            "-c",
            # The environment as exec'd: Python's own locale coercion adds
            # LC_CTYPE to os.environ after that.
            "import json; names = open('/proc/self/environ', 'rb').read(); "
            "print(json.dumps([sorted(each.split(b'=')[0].decode() "
            "for each in names.split(b'\\0') if each), "
            "open('/proc/self/oom_score_adj').read().strip()]))",
        ],
        {"PATH": os.defpath, "MB_GIVEN": "child"},
        stdin=subprocess.DEVNULL,
    )
    output, _ = process.communicate(timeout=TEST_WAIT_SECONDS)

    assert process.returncode == 0
    names, score = json.loads(output.decode().splitlines()[-1])
    assert names == ["MB_GIVEN", "PATH"]
    assert score == "1000"


# Runs as the worker, uid 1001, which the image's entrypoint reaches from root
# with the jobs service's capabilities, as in stack/compose.yml: Docker clears a
# non-root --user's capabilities, so --user 1001:1000 could not switch a step to
# uid 1000. The kernel takes the process with the most resident pages, mapped
# files included, plus oom_score_adj thousandths of the limit. The container
# runs at jobs' 500 and its smallest MB_JOBS_MEMORY pin, 512 MiB, so a step at
# 1000 leads the worker by 256 MiB. The worker holds 224 MiB on top of its own
# imports, about 300 MiB resident in all, so a step can reach about 200 MiB
# before the limit: the worker holds more than the step will, and the kernel
# picks the worker unless the step raised its own oom_score_adj after setpriv.
# At 128 MiB the imports alone outscored the step's lead and the worker died.
PROBE = """
import json, os, subprocess, sys
from metrics_book_runner import step_memory
from metrics_book_runner.identity import launch_child
assert (os.getuid(), os.getgid()) == (1001, 1000), (os.getuid(), os.getgid())
held = b"x" * (224 * 2**20)

def step(code):
    before = step_memory.memory_events(step_memory.CGROUP_ROOT)
    process, _ = launch_child(
        [sys.executable, "-I", "-c", code],
        {"PATH": os.defpath},
        stdin=subprocess.DEVNULL,
    )
    output, _ = process.communicate()
    refusal = step_memory.out_of_memory(
        "probe",
        process.returncode,
        events_before=before,
        cgroup=step_memory.CGROUP_ROOT,
        step_peak_bytes=0,
        engine_limit=lambda: None,
    )
    return {
        "returncode": process.returncode,
        "output": output.decode().strip(),
        "refusal": refusal.refused.__dict__ if refusal else None,
    }

grow = "chunks = []\\nwhile True: chunks.append(b'x' * 2**20)"
who = (
    "import os; print(os.getuid(), os.getgid(), "
    "open('/proc/self/oom_score_adj').read().strip())"
)
print(json.dumps({
    "over": step(grow),
    "next": step(who),
    "worker": open("/proc/self/oom_score_adj").read().strip(),
    "held": len(held),
    "resident": next(
        int(line.split()[1]) * 1024
        for line in open("/proc/self/status")
        if line.startswith("VmRSS:")
    ),
}))
"""
# The jobs service's user, capabilities and oom_score_adj (stack/compose.yml).
JOBS_OPTIONS = (
    "--user=0:0",
    "--cap-drop=ALL",
    "--cap-add=CHOWN",
    "--cap-add=SETUID",
    "--cap-add=SETGID",
    "--cap-add=KILL",
    "--cap-add=SETPCAP",
    "--security-opt=no-new-privileges:true",
    "--ulimit=core=1",
    "--pids-limit=256",
    "--init",
    "--oom-score-adj=500",
)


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
                *JOBS_OPTIONS,
                f"--memory={sizing.JOBS.min_pin_mib}m",
                f"--memory-swap={sizing.JOBS.min_pin_mib}m",
                "--env=MB_SECRETS_PROVIDER=env",
                runner_image,
                "python",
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

    assert result.returncode == 0, (result.stdout[-2000:], result.stderr[-2000:])
    report = json.loads(result.stdout.splitlines()[-1])
    assert report["over"]["returncode"] == -9
    refused = report["over"]["refusal"]
    assert refused["code"] == "step.out_of_memory"
    assert refused["value"] == sizing.JOBS.min_pin_mib == 512
    assert "MB_JOBS_MEMORY 1g" in refused["suggestion"]
    # The step ran as uid 1000 and kept 1000 across the uid change; the
    # worker's own value is untouched.
    assert report["next"] == {
        "returncode": 0,
        "output": "1000 1000 1000",
        "refusal": None,
    }
    assert report["worker"] == "500"
    assert report["held"] == 224 * MIB
    # More than half the limit: the step, which had the rest, held less.
    assert report["resident"] > sizing.JOBS.min_pin_mib * MIB // 2
