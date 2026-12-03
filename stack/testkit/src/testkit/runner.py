"""The jobs image's console, started the way production starts it.

On Linux the runner's identity path begins as root inside the image: the
entrypoint drops to uid 1001 with only setuid, setgid and kill, and lanes run
as 1000, 1002 and 1003. No host user can take that path, so a test of a real
console runs it here, on macOS and Linux alike.

One container serves a module: tini is its first process and each console is a
docker exec of the image's own entrypoint. A small root launcher starts the
console in a session of its own, as the runner's tests start a host console,
and records the console's pid and its Popen-style exit status in the shared
folder. Signals and process checks go through the container, whose pids the
host cannot see on Docker Desktop.
"""

import json
import shutil
import subprocess
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from testkit.host import ADD_HOST
from testkit.postgres import docker

PYTHON = "/app/.venv/bin/python3"
OWNERSHIP = "org.metrics-book.test-runner-fixture"
# The jobs container's CPU limit, as stack/compose.yml gives jobs. mb check reads
# it to admit a suite by its workers' containers (architecture D13).
CPUS = 2
LAUNCHER = """
import subprocess, sys
status, command = sys.argv[1], sys.argv[2:]
console = subprocess.Popen(command, start_new_session=True)
with open(status + '.pid', 'w') as output:
    output.write(str(console.pid))
code = console.wait()
with open(status + '.part', 'w') as output:
    output.write(str(code))
import os
os.rename(status + '.part', status)
"""
INSPECT = """
import json, os, sys
action, pid = sys.argv[1], int(sys.argv[2])
def stat(process):
    with open(f'/proc/{process}/stat') as source:
        fields = source.read().rsplit(')', 1)[1].split()
    return fields[0], int(fields[1]), int(fields[3])
found = []
for name in os.listdir('/proc'):
    if not name.isdigit():
        continue
    try:
        state, parent, session = stat(name)
    except (FileNotFoundError, ProcessLookupError):
        continue
    if state == 'Z':
        continue
    if (action == 'children' and parent == pid) or (
        action == 'session' and session == pid
    ) or (action == 'alive' and int(name) == pid):
        found.append(int(name))
print(json.dumps(found))
"""
SIGNAL = "import os, sys; os.kill(int(sys.argv[1]), int(sys.argv[2]))"


def remove_containers(ownership: str) -> None:
    identifiers = docker(
        "container",
        "ls",
        "--all",
        "--quiet",
        "--no-trunc",
        f"--filter=label={ownership}",
    ).splitlines()
    if identifiers:
        docker("rm", "--force", "--volumes", *identifiers)


@dataclass
class Runner:
    """A running jobs container whose consoles see Postgres and the host."""

    container: str
    share: Path
    """Mounted at its own host path, writable by every lane uid. Sticky, so a
    lane cannot replace the launcher's status files."""
    project: Path
    """Mounted read only at /project; load() copies a project here."""
    entrypoint: tuple[str, ...]
    environment: Mapping[str, str]
    ownership: str

    def load(self, project: Path) -> None:
        """Replace /project with a copy of project, for the consoles after it."""
        for entry in self.project.iterdir():
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()
        shutil.copytree(project, self.project, dirs_exist_ok=True)

    def folder(self) -> Path:
        """A new folder at the same path on the host and in the container,
        writable by every lane uid, for marks a job writes and a test reads."""
        folder = self.share / uuid4().hex
        folder.mkdir()
        folder.chmod(0o777)
        return folder

    def console(
        self, *arguments: str, environment: Mapping[str, str] | None = None
    ) -> "Console":
        """mbr <arguments> on the loaded project, its output merged into stdout."""
        status = self.share / f".console-{uuid4().hex}"
        settings = {**self.environment, **(environment or {})}
        process = subprocess.Popen(
            [
                "docker",
                "exec",
                "--interactive",
                "--user=0:0",
                *(f"--env={key}={value}" for key, value in settings.items()),
                self.container,
                PYTHON,
                "-I",
                "-c",
                LAUNCHER,
                str(status),
                *self.entrypoint,
                "mbr",
                *arguments,
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        return Console(self, process, status)

    def processes(self, action: str, pid: int) -> list[int]:
        found: list[int] = json.loads(
            docker(
                "exec", self.container, PYTHON, "-I", "-c", INSPECT, action, str(pid)
            )
        )
        return found

    def signal(self, pid: int, number: int) -> None:
        docker(
            "exec",
            "--user=0:0",
            self.container,
            PYTHON,
            "-I",
            "-c",
            SIGNAL,
            str(pid),
            str(number),
        )

    def identity(
        self, *argv: str, input: str, timeout: float
    ) -> "subprocess.CompletedProcess[str]":
        """argv as uid 1001, through the image's identity entry the way root
        starts it, with input on stdin. A caller reads the result itself."""
        return subprocess.run(
            [
                "docker",
                "exec",
                "--interactive",
                "--user=0:0",
                self.container,
                PYTHON,
                "-I",
                "-m",
                "metrics_book_runner.identity",
                *argv,
            ],
            input=input,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    def exec(self, *argv: str, user: str = "0:0") -> str:
        """argv in the container with its capabilities, for state a test keeps
        in the container's own filesystems."""
        return docker("exec", f"--user={user}", self.container, *argv)

    def wait_gone(self, pid: int, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while self.processes("alive", pid):
            if time.monotonic() >= deadline:
                raise TimeoutError(f"process {pid} still runs in {self.container}")
            time.sleep(0.05)


class Console:
    """One console in a Runner, with the parts of Popen the runner tests use."""

    def __init__(
        self, runner: Runner, process: "subprocess.Popen[str]", status: Path
    ) -> None:
        self.runner = runner
        self.process = process
        self.status = status
        self.returncode: int | None = None

    @property
    def pid(self) -> int:
        """The console's pid inside the container."""
        recorded = Path(str(self.status) + ".pid")
        deadline = time.monotonic() + 60
        while not recorded.exists() or not recorded.read_text():
            if self.process.poll() is not None:
                raise RuntimeError(self.process.communicate(timeout=5)[0])
            if time.monotonic() >= deadline:
                raise TimeoutError("the console launcher recorded no pid")
            time.sleep(0.05)
        return int(recorded.read_text())

    def send_signal(self, number: int) -> None:
        self.runner.signal(self.pid, number)

    def kill(self) -> None:
        self.send_signal(9)

    def terminate(self) -> None:
        self.send_signal(15)

    def stop(self, timeout: float) -> None:
        """Drain a console or remove its fixture if the worker cannot stop."""
        if self.process.poll() is not None:
            return
        try:
            self.terminate()
            self.communicate(timeout=timeout)
        except (RuntimeError, OSError, subprocess.TimeoutExpired):
            # Descendants can keep docker exec's pipes open after the console
            # exits. The fixture owns the container and its private PID namespace.
            try:
                remove_containers(self.runner.ownership)
            finally:
                if self.process.poll() is None:
                    self.process.kill()
                try:
                    self.process.wait(timeout=5)
                finally:
                    if self.process.stdout is not None:
                        self.process.stdout.close()

    def poll(self) -> int | None:
        if self.process.poll() is None:
            return None
        return self._finish()

    def children(self) -> list[int]:
        return self.runner.processes("children", self.pid)

    def session(self) -> list[int]:
        """Live processes left in the console's session."""
        return self.runner.processes("session", self.pid)

    def _finish(self) -> int:
        launcher = self.process.returncode
        if not self.status.exists():
            raise RuntimeError(f"the console launcher exited {launcher} with no status")
        self.returncode = int(self.status.read_text())
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        self.process.wait(timeout=timeout)
        return self._finish()

    def communicate(self, timeout: float | None = None) -> tuple[str, None]:
        output, _ = self.process.communicate(timeout=timeout)
        self._finish()
        return output, None


@contextmanager
def runner(
    image: str,
    share: Path,
    *,
    name: str,
    network: str,
    environment: Mapping[str, str],
    host_names: Sequence[str] = (),
    sync_state: bool = False,
) -> Iterator[Runner]:
    """A jobs container with production's user, capabilities and limits.

    share is mounted at its own path, so a test hands a console the same path
    it reads. Pass Postgres URLs from Database.container_url on network, and
    host listeners at host.docker.internal on testkit_host_address. Each of
    host_names also names this host, for a service production reaches by its
    compose name, such as victoriametrics.
    """
    share.mkdir(parents=True, exist_ok=True)
    share.chmod(0o1777)
    project = share / "project"
    project.mkdir(exist_ok=True)
    entrypoint = tuple(
        json.loads(
            docker("image", "inspect", "--format={{json .Config.Entrypoint}}", image)
        )
    )
    ownership = f"{OWNERSHIP}={uuid4().hex}"
    try:
        docker(
            "run",
            "--detach",
            f"--name={name}",
            f"--label={ownership}",
            "--init",
            f"--network={network}",
            ADD_HOST,
            *(f"--add-host={host}:host-gateway" for host in host_names),
            "--read-only",
            "--cap-drop=ALL",
            "--user=0:0",
            *(
                f"--cap-add={cap}"
                for cap in ("CHOWN", "SETUID", "SETGID", "KILL", "SETPCAP")
            ),
            "--security-opt=no-new-privileges:true",
            "--ulimit=core=1",
            "--pids-limit=2048",
            "--memory=2560m",
            f"--cpus={CPUS}",
            "--tmpfs=/tmp:size=512m",
            *(
                ["--tmpfs=/data/sync:size=16m,uid=1003,gid=1003,mode=0700"]
                if sync_state
                else []
            ),
            "--mount=type=volume,target=/data/marts",
            "--mount=type=volume,target=/data/build",
            f"--volume={share}:{share}",
            f"--volume={project}:/project:ro",
            "--entrypoint=sleep",
            image,
            "infinity",
        )
        yield Runner(name, share, project, entrypoint, environment, ownership)
    finally:
        remove_containers(ownership)
