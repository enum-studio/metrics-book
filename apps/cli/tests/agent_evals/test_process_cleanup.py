import subprocess
import sys
import time
from pathlib import Path

import pytest

from metrics_book.agent_evals.process import run_command


@pytest.mark.parametrize("zombie", [True, False])
def test_completed_command_keeps_its_result_and_kills_live_descendants(
    tmp_path: Path, zombie: bool
) -> None:
    release = tmp_path / "release"
    script = f"""import os, subprocess, sys, time
from pathlib import Path
leader = os.getpid()
if {zombie!r} and os.fork() == 0:
    os.setpgid(0, 0)
    child = os.fork()
    if child == 0:
        os.setpgid(0, leader)
        os._exit(0)
    while 'Z' not in subprocess.run(['ps', '-o', 'stat=', '-p', str(child)],
                                   capture_output=True, text=True).stdout:
        time.sleep(0.01)
    Path("ready").touch()
    print(child, flush=True)
    os.close(1)
    os.close(2)
    while not Path({str(release)!r}).exists(): time.sleep(0.01)
    os.waitpid(child, 0)
    os._exit(0)
elif not {zombie!r}:
    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(child.pid, flush=True)
else:
    while not Path("ready").exists(): time.sleep(0.01)
os._exit(0)
"""
    try:
        result = run_command([sys.executable, "-c", script], tmp_path, timeout=15)
    finally:
        release.touch()
    assert result.returncode == 0
    deadline = time.monotonic() + 10
    while True:
        status = subprocess.run(
            ["ps", "-o", "stat=", "-p", result.stdout.strip()],
            capture_output=True,
            text=True,
            check=False,
        ).stdout.strip()
        if not status or status.startswith("Z"):
            break
        assert time.monotonic() < deadline, "live descendant survived cleanup"
        time.sleep(0.01)


def test_a_clean_environment_keeps_the_image_s_pinned_extensions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The eval image has no network: without the baked folder a check in a
    # fresh home would try to download ducklake and fail.
    from metrics_book import lake
    from metrics_book.agent_evals.process import clean_environment

    monkeypatch.delenv(lake.EXTENSION_DIRECTORY_SETTING, raising=False)
    assert lake.EXTENSION_DIRECTORY_SETTING not in clean_environment(tmp_path)
    monkeypatch.setenv(lake.EXTENSION_DIRECTORY_SETTING, "/opt/duckdb/extensions")
    environment = clean_environment(tmp_path)
    assert environment[lake.EXTENSION_DIRECTORY_SETTING] == "/opt/duckdb/extensions"
