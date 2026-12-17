"""stack/dev/stop-run.sh against a real process tree, as test-vm.sh leaves one."""

import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[4] / "stack/dev/stop-run.sh"
# A run's processes: one that ignores SIGTERM, one in a session of its own and
# one whose parent exited, which leaves the tree and keeps only the mark. Beside
# them, the next run's process and an unmarked one, which must both live on.
RUN = """
echo $$ > "$1/run.pid"
(trap '' TERM; exec sleep 300) &
echo $! > "$1/stubborn.pid"
"$2" -c 'import os, time; os.setsid(); time.sleep(300)' &
echo $! > "$1/session.pid"
(sleep 300 & echo $! > "$1/orphan.pid")
wait
"""
NEIGHBOURS = """
MB_TEST_RUN="$2-2" sleep 300 &
echo $! > "$1/sibling.pid"
env -u MB_TEST_RUN sleep 300 &
echo $! > "$1/unmarked.pid"
"""


def alive(pid: int) -> bool:
    state = subprocess.run(
        ["ps", "-o", "stat=", "-p", str(pid)],
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()
    return bool(state) and not state.startswith("Z")


def test_a_stopped_run_loses_every_process_it_started(tmp_path: Path) -> None:
    mark = f"proof-{uuid.uuid4().hex}"
    run = subprocess.Popen(
        ["bash", "-c", RUN, "run", str(tmp_path), sys.executable],
        env={**os.environ, "MB_TEST_RUN": mark},
    )
    subprocess.run(
        ["bash", "-c", NEIGHBOURS, "neighbours", str(tmp_path), mark],
        env={k: v for k, v in os.environ.items() if k != "MB_TEST_RUN"},
        check=True,
    )
    names = ("run", "stubborn", "session", "orphan")
    neighbours = ("sibling", "unmarked")
    pids: dict[str, int] = {}
    try:
        deadline = time.monotonic() + 20
        while len(pids) < len(names) + len(neighbours):
            assert time.monotonic() < deadline, "the run never started"
            pids = {
                name: int(text)
                for name in names + neighbours
                if (text := _read(tmp_path / f"{name}.pid"))
            }
            time.sleep(0.05)

        stopped = subprocess.run(
            [str(SCRIPT), mark, str(tmp_path / "run.pid")],
            env={**os.environ, "MB_STOP_GRACE_SECONDS": "2"},
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
        run.wait(timeout=10)

        assert stopped.returncode == 0, stopped.stderr
        assert [name for name in names if alive(pids[name])] == []
        assert [name for name in neighbours if alive(pids[name])] == list(neighbours)
    finally:
        for pid in pids.values():
            if alive(pid):
                os.kill(pid, signal.SIGKILL)
        run.kill()


def test_a_run_that_already_ended_stops_nothing(tmp_path: Path) -> None:
    stopped = subprocess.run(
        [str(SCRIPT), f"proof-{uuid.uuid4().hex}", str(tmp_path / "missing.pid")],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )

    assert stopped.returncode == 0, stopped.stderr


def test_a_pid_file_naming_an_unmarked_process_stops_nothing(tmp_path: Path) -> None:
    # The kernel reuses pids: a stale pid file may name another run's process.
    other = subprocess.Popen(
        ["sleep", "300"],
        env={k: v for k, v in os.environ.items() if k != "MB_TEST_RUN"},
    )
    try:
        (tmp_path / "run.pid").write_text(f"{other.pid}\n")
        stopped = subprocess.run(
            [str(SCRIPT), f"proof-{uuid.uuid4().hex}", str(tmp_path / "run.pid")],
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )

        assert stopped.returncode == 0, stopped.stderr
        assert alive(other.pid)
    finally:
        other.kill()
        other.wait()


def _read(path: Path) -> str:
    try:
        return path.read_text().strip()
    except FileNotFoundError:
        return ""
