"""Runtime image builds cannot leave a readable sync-worker interpreter."""

import re
from uuid import uuid4

import pytest
from runner_support import REPOSITORY
from test_secret_reach_security_test import run_container
from testkit.postgres import container_name
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

__all__ = ["uid_image"]


def test_step_python_can_inspect_itself_without_exposing_worker(uid_image: str) -> None:
    controls = """
import ctypes, os, sys
from pathlib import Path
assert os.getuid() == os.getgid() == 1000
assert ctypes.CDLL(None).prctl(3,0,0,0,0) == 1
assert Path('/proc/self/environ').read_bytes()
with Path('/proc/self/mem').open('rb'): pass
status = Path('/proc/self/status').read_text().splitlines()
assert all(int(line.split()[1],16) == 0 for line in status if line.startswith('Cap'))
try: Path('/proc/'+sys.argv[1]+'/environ').read_bytes()
except PermissionError: pass
else: raise AssertionError('worker_environ_readable')
"""
    child = (
        controls
        + f"""
import subprocess
subprocess.run([sys.executable,'-I','-c',{controls!r},sys.argv[1]],check=True)
"""
    )
    worker = f"""
import os, subprocess, sys
from metrics_book_runner.identity import launch_child
from metrics_book_runner.protection import protect_process
protect_process()
process, _ = launch_child([sys.executable,'-I','-c',{child!r},str(os.getpid())],
    {{'PATH':os.defpath}},stdin=subprocess.DEVNULL)
output, _ = process.communicate(timeout=10)
assert process.returncode == 0, output
"""
    bootstrap = (
        "import os,sys; from metrics_book_runner.identity import worker_command; "
        f"os.execv('/usr/bin/setpriv',worker_command([sys.executable,'-I','-c',{worker!r}]))"
    )
    result = run_container(
        [
            "docker",
            "run",
            f"--name={container_name()}_step_{uuid4().hex}",
            "--pids-limit=512",
            "--init",
            *WORKER_OPTIONS,
            "--entrypoint=python",
            uid_image,
            "-I",
            "-c",
            bootstrap,
        ]
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "path,stage",
    [
        ("stack/runner/Dockerfile", "COPY --from=deps /app/.venv /app/.venv\n"),
        ("stack/project/jobs.Dockerfile", "FROM project AS packaged\n"),
        (
            "apps/cli/src/metrics_book/dev/shipped/project/jobs.Dockerfile",
            "FROM project AS packaged\n",
        ),
    ],
)
def test_sync_worker_interpreter_stays_execute_only_after_build(
    path: str, stage: str
) -> None:
    runtime = (REPOSITORY / path).read_text().rsplit(stage, 1)[1]
    hardening = (
        'RUN chmod 0711 "$(readlink -f /app/.venv/bin/python3)"\n'
        'RUN chmod 0711 "$(readlink -f /usr/bin/setpriv)"\n'
    )
    assert hardening in runtime, "sync worker interpreter must be 0711"
    before, after = runtime.split(hardening, 1)
    # The core runtime stage inherits root; the packaged project must select it.
    users = re.findall(r"^USER (\S+)$", before, re.MULTILINE)
    assert not users or users[-1] == "0:0"
    assert not re.search(r"^(RUN|ADD) ", after, re.MULTILINE)
    assert re.findall(r"^FROM (.*)$", after, re.MULTILINE) in (
        [],
        [
            "packaged AS project_with_infisical",
            "packaged AS project_without_infisical",
            "project_${INFISICAL}_infisical",
        ],
    )
    assert re.findall(r"^COPY .*$", after, re.MULTILINE) in (
        [],
        [
            "COPY --from=infisical_extracted --chmod=0755 "
            "/tmp/out/infisical /usr/local/bin/infisical"
        ],
    )
    assert "USER 1000:1000\n" in after
