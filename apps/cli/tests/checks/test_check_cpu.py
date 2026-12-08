import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks import runner
from metrics_book.checks.registry import Check, Invocation, Outcome, register
from metrics_book.checks.semgrep import retry_dataflow
from metrics_book.cli import app


def test_subprocess_cpu_includes_waited_descendants(tmp_path: Path) -> None:
    burn = (
        "import time; end=time.process_time()+0.3\nwhile time.process_time()<end: pass"
    )
    source = f"import subprocess,sys; subprocess.run([sys.executable,'-c',{burn!r}])"
    outcome = runner._subprocess_runner((sys.executable, "-c", source), tmp_path)
    assert outcome.exit_code == 0
    assert outcome.cpu_ms is not None and outcome.cpu_ms >= 200


@pytest.mark.parametrize("clear", [b"\x1b[J", b""], ids=["v29", "older"])
def test_recorded_container_stream(
    clear: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks import container_cpu

    lookups: list[bool] = []

    def labels() -> dict[str, str]:
        lookups.append(True)
        return {"aaa": "labelled", "ccc": "departed", "ddd": "new"}

    stream = b"\x1b[Haaa\tservice\t50.00%\x1b[K\n"
    stream += b"bbb\tscanner\t125.00%\x1b[K\nccc\tother\t90.00%\x1b[K\n"
    stream += b"\x1b[K\n" + clear
    stream += b"\x1b[Haaa\tservice\t--\x1b[K\n"
    stream += b"bbb\tscanner\t50.00%\x1b[K\nddd\tnew\t200.00%\x1b[K\n" + clear
    timestamps = iter([12.0, 15.0])
    monkeypatch.setattr(time, "monotonic", lambda: next(timestamps))
    sampler = container_cpu.ContainerCPU(lookup=labels, started=10.0)
    sampler.register("scanner", "named")
    with subprocess.Popen(
        [sys.executable, "-c", f"import sys; sys.stdout.buffer.write({stream!r})"],
        stdout=subprocess.PIPE,
    ) as process:
        sampler.process = process
        sampler.stopping = True
        sampler._read()
        assert sampler.reason is None
        sampler.process = None
        assert sampler.total("labelled") == 1000
        assert sampler.total("named") == 4000
        assert sampler.total("departed") == 1800
        assert sampler.total("new") == 6000
        assert sampler.total("unknown") == 0
    assert len(lookups) == 2


@pytest.mark.parametrize("row", [b"broken", b"aaa\tservice\t50", b"aaa\tservice\tbad%"])
def test_invalid_container_stream_records_stop_reason(row: bytes) -> None:
    from metrics_book.checks.container_cpu import ContainerCPU

    stream = b"\x1b[H" + row + b"\x1b[K\n\x1b[J"
    sampler = ContainerCPU(lookup=lambda: {})
    with subprocess.Popen(
        [sys.executable, "-c", f"import sys; sys.stdout.buffer.write({stream!r})"],
        stdout=subprocess.PIPE,
    ) as process:
        sampler.process = process
        sampler._read()
        assert sampler.reason is not None
        assert sampler.total("check") is None


def test_stop_kills_a_sampler_that_ignores_term(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.checks import container_cpu

    monkeypatch.setattr(container_cpu, "STOP_GRACE_SECONDS", 0.2)
    ignore = (
        "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
        "print('ready', flush=True); time.sleep(60)"
    )
    sampler = container_cpu.ContainerCPU(lookup=lambda: {})
    with subprocess.Popen(
        [sys.executable, "-c", ignore], stdout=subprocess.PIPE
    ) as process:
        assert process.stdout is not None
        assert process.stdout.readline() == b"ready\n"
        sampler.process = process
        started = time.monotonic()
        sampler.stop()
        assert time.monotonic() - started < 10
        assert process.returncode is not None and process.returncode < 0


@pytest.mark.parametrize("second_cpu, expected", [(200, 300), (None, None)])
def test_retry_sums_both_scans(
    tmp_path: Path, second_cpu: int | None, expected: int | None
) -> None:
    first = Outcome(
        0,
        json.dumps(
            {
                "results": [],
                "errors": [],
                "time": {"fixpoint_timeouts": [{"location": {"path": "sample.py"}}]},
            }
        ),
        cpu_ms=100,
    )
    second = Outcome(0, '{"results": [], "errors": []}', cpu_ms=second_cpu)
    result = retry_dataflow(first, ["semgrep"], tmp_path, lambda *_: second)
    assert result.exit_code == 0
    assert result.cpu_ms == expected


def test_absent_docker_has_unknown_container_cpu(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _: None)
    invocation = Invocation("cpu", "test", (sys.executable, "-c", "pass"))
    [(index, result)] = runner.completed_checks(
        [invocation], runner.subprocess_runner, tmp_path
    )
    assert index == 0
    assert result.container_cpu_ms is None
    assert result.cpu_ms is not None
    from metrics_book.checks.container_cpu import current

    assert current.get() is None


def test_cpu_in_progress_and_json(
    repository: Repository, isolated_registry: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_CHECK_STATE_DIR", str(repository.root / "state"))
    monkeypatch.setattr(shutil, "which", lambda _: None)
    register(Check("cpu", "test", (sys.executable, "-c", "pass"), lambda _: True))
    result = CliRunner().invoke(app, ["check", "--all", "--json"])
    assert result.exit_code == 0, result.output
    entry = json.loads(result.stdout)["checks"][0]
    [progress] = (repository.root / "state").glob("progress-*.jsonl")
    finished = json.loads(progress.read_text().splitlines()[1])
    for key in ("cpu_ms", "container_cpu_ms"):
        assert finished[key] == entry[key]
    assert entry["cpu_ms"] is not None
    assert entry["container_cpu_ms"] is None
    final = json.loads(progress.read_text().splitlines()[-1])
    assert final["container_cpu"] == "unavailable: docker CLI not found"


def test_retry_failure_before_second_scan_keeps_cpu(tmp_path: Path) -> None:
    first = Outcome(0, '{"time": {"fixpoint_timeouts": [1]}}', cpu_ms=100)

    def unexpected_scan(*_: object) -> Outcome:
        pytest.fail("No retry should run for a malformed report")

    result = retry_dataflow(first, ["semgrep"], tmp_path, unexpected_scan)
    assert result.exit_code == 2
    assert result.cpu_ms == 100


def test_exited_stats_is_unavailable_and_reader_is_joined(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.container_cpu import ContainerCPU, current, progress_status

    docker = tmp_path / "docker"
    docker.write_text(f"#!{sys.executable}\nraise SystemExit(3)\n")
    docker.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    sampler = ContainerCPU()
    token = current.set(sampler)
    try:
        sampler.start()
        assert sampler.thread is not None
        sampler.thread.join(timeout=5)
        assert not sampler.thread.is_alive()
        assert sampler.total("check") is None
        assert progress_status(sampler.reason) == {
            "container_cpu": "unavailable: docker stats exited (3)"
        }
    finally:
        sampler.stop()
        current.reset(token)
    assert sampler.process is not None and sampler.process.returncode == 3
