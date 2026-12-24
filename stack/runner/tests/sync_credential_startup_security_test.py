"""Credential bounds refuse before startup and cannot terminate peer lanes."""

import json
import os
import signal
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict
from pathlib import Path
from types import FrameType

import pytest
from lane_environment_support import FIRST, SECOND, lane_project

from metrics_book.output.codes import SYNC_DELIVERY_REFUSALS
from metrics_book.project import load_project
from metrics_book_runner.cli import startup_refusal, stop_other_processes, supervise
from metrics_book_runner.descendants import Lane, LaneCleanup
from metrics_book_runner.identity import sync_credentials
from metrics_book_runner.lane_environment import lane_environment
from metrics_book_runner.sync_preview import SyncRefusedError
from metrics_book_runner.sync_startup import delivery_commands

pytestmark = pytest.mark.usefixtures("registered_sync_adapter")
LANES: list[tuple[Lane, str]] = [("sync", "sync-worker"), ("actions", "action-worker")]


@pytest.mark.parametrize("value", ["x" * 9000, "é" * 1500], ids=["ascii", "escaped"])
def test_startup_refuses_the_complete_encoded_worker_payload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str, registered_mbr: Path
) -> None:
    project = load_project(lane_project(tmp_path / "project"))
    source = {
        FIRST: value,
        SECOND: value,
        "DATABASE_URL": "synthetic",
        "PROJECT_ROOT": str(project.root),
        "GIT_SHA": "a" * 40,
    }
    expected_size = len(
        json.dumps(
            sync_credentials(lane_environment("sync", project, source), worker=True)
        ).encode()
    )
    assert expected_size > 16384
    with monkeypatch.context() as patched:
        patched.setattr(os, "environ", source)
        with pytest.raises(SyncRefusedError) as raised:
            delivery_commands(project)
    expected = {
        "stage": "sync_startup_refused",
        "code": "sync.credentials_too_large",
        "field": "sync.credentials.bytes",
        "value": expected_size,
        "rule": "At most 16384 encoded credential bytes per sync worker",
        "suggestion": "Reduce the combined sync credentials to at most "
        f"16384 encoded bytes. Largest credentials: {SECOND}, {FIRST}, DATABASE_URL.",
    }
    assert startup_refusal(raised.value) == expected
    result = subprocess.run(
        [
            str(registered_mbr.with_name("python")),
            "-I",
            str(registered_mbr),
            "worker",
            "--with-scheduler",
        ],
        env=source,
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == 1, result.stderr
    assert json.loads(result.stderr.strip().splitlines()[-1]) == expected
    assert value not in result.stdout + result.stderr


@pytest.mark.parametrize("code", sorted(SYNC_DELIVERY_REFUSALS))
def test_every_sync_startup_refusal_keeps_its_code(code: str) -> None:
    error = SyncRefusedError(code)
    assert startup_refusal(error) == {
        "stage": "sync_startup_refused",
        **asdict(error.refusals[0]),
    }


def test_console_preserves_sync_startup_code(
    tmp_path: Path, registered_mbr: Path
) -> None:
    project = lane_project(tmp_path / "project")
    command = [str(registered_mbr), "worker", "--with-scheduler"]
    result = subprocess.run(
        command,
        env={
            "PROJECT_ROOT": str(project),
            "GIT_SHA": "a" * 40,
            "DATABASE_URL": "synthetic",
        },
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == 1
    assert (
        json.loads(result.stderr.strip().splitlines()[-1])["code"]
        == "sync.state_insecure"
    )
    assert "synthetic" not in result.stdout + result.stderr


@pytest.mark.parametrize("failure", ["payload", "argv"])
def test_failed_sync_launch_keeps_build_and_scheduler_alive(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failure: str,
) -> None:
    project = load_project(lane_project(tmp_path / "project"))
    build, scheduler = tmp_path / "build", tmp_path / "scheduler"
    (tmp_path / "supercronic").symlink_to(sys.executable)
    probe = (
        "import os,signal,sys,time; from pathlib import Path\n"
        "Path(sys.argv[1]).touch()\n"
        f"while not (Path({str(build)!r}).exists() and "
        f"Path({str(scheduler)!r}).exists()): time.sleep(.01)\n"
        "while True:\n"
        "    time.sleep(.01)\n"
    )
    source = {
        FIRST: "x" * 17000 if failure == "payload" else "synthetic",
        "PATH": str(tmp_path) + os.pathsep + os.defpath,
    }
    sync = [
        sys.executable,
        "-I",
        "-c",
        "raise SystemExit(5)",
        "sync-worker",
    ]
    if failure == "argv":
        sync.append("\0synthetic")
    ticks = 0
    cleanup_attempts: list[str] = []

    def trace_calls(frame: FrameType, event: str, argument: object) -> None:
        if event == "call" and frame.f_code is stop_other_processes.__code__:
            cleanup_attempts.append("cleanup")

    def advance_clock() -> float:
        nonlocal ticks
        ticks += 1
        if ticks >= 8 and build.exists() and scheduler.exists():
            os.kill(os.getpid(), signal.SIGTERM)
        return ticks * 3.0

    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    previous_profile = sys.getprofile()
    try:
        sys.setprofile(trace_calls)
        signal.signal(signal.SIGTERM, lambda *_: None)
        with monkeypatch.context() as patched:
            patched.setattr(os, "environ", source)
            patched.setattr("metrics_book_runner.cli.time.monotonic", advance_clock)
            status = supervise(
                [
                    sync,
                    [sys.executable, "-I", "-c", probe, str(build), "worker"],
                    ["supercronic", "-I", "-c", probe, str(scheduler)],
                ],
                project=project,
            )
    finally:
        sys.setprofile(previous_profile)
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    assert status == 143
    assert ticks >= 8 and cleanup_attempts == []
    assert build.exists() and scheduler.exists()
    diagnostics = capsys.readouterr().err
    assert "sync_lane_stopped" in diagnostics
    cause = "sync_credentials_bound" if failure == "payload" else "ValueError"
    assert diagnostics.count(f"sync_lane_launch_refused ({cause})") == 1
    assert "synthetic" not in diagnostics
    assert "lane_restart_refused" not in diagnostics


@pytest.mark.parametrize("lane,command", LANES)
def test_a_lanes_restart_refusal_stays_parked(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    lane: Lane,
    command: str,
) -> None:
    from metrics_book_runner import cli

    launches, ticks = 0, 0
    start = cli.start_with_credentials

    def launch(
        command: Callable[[int], Sequence[str]],
        *,
        environment: Mapping[str, str],
        credentials: Mapping[str, str],
    ) -> subprocess.Popen[bytes]:
        nonlocal launches
        launches += 1
        if launches > 1:
            raise ValueError("invalid argv synthetic")
        return start(command, environment=environment, credentials=credentials)

    def advance_clock() -> float:
        nonlocal ticks
        ticks += 1
        if (ticks >= 8 and launches >= 2) or ticks > 200:
            os.kill(os.getpid(), signal.SIGTERM)
        return ticks * 3.0

    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        with monkeypatch.context() as patched:
            patched.setattr(os, "environ", {})
            patched.setattr(cli, "start_with_credentials", launch)
            # This tests the restart decision after cleanup, not Linux isolation.
            patched.setattr(
                cli, "stop_other_processes", lambda **_: LaneCleanup(lane, True, ())
            )
            patched.setattr(cli.time, "monotonic", advance_clock)
            status = supervise(
                [[sys.executable, "-I", "-c", "raise SystemExit(5)", command]]
            )
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    assert status == 143 and launches == 2 and ticks >= 8
    diagnostics = capsys.readouterr().err
    assert diagnostics.count(f"{lane}_lane_launch_refused (ValueError)") == 1
    assert f"{lane}_lane_stopped" in diagnostics
    assert "lane_restart_refused" not in diagnostics and "synthetic" not in diagnostics
