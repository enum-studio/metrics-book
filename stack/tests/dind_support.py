"""A Docker daemon of a test's own (docker:dind), with a store of its own."""

import subprocess
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from uuid import uuid4

from testkit.postgres import container_name

from metrics_book.dev.test_resources import owned_arguments

# Privileged, as Docker in Docker needs, and limited in processes; it runs
# nothing but what the test starts in it.
DIND = (
    "docker:29.10.0-dind@sha256:"
    "4bbc7223f81db790097c6dea42fb93e05b8fead4f0431fbe6ccaba6e8473201c"
)
WAIT_SECONDS = 90

Docker = Callable[..., str]


def run_docker(*args: str) -> str:
    """One docker command. A failed one is an AssertionError, which `wait` retries."""
    result = subprocess.run(
        ["docker", *owned_arguments(args)],
        capture_output=True,
        text=True,
        check=False,
        timeout=90,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


class Daemon:
    def __init__(self, docker: Docker, name: str) -> None:
        self.docker = docker
        self.name = name

    def run(self, *command: str) -> str:
        return self.docker("exec", self.name, *command)

    def wait(self) -> None:
        deadline = time.monotonic() + WAIT_SECONDS
        while True:
            try:
                self.run("docker", "info", "--format", "{{.ServerVersion}}")
                return
            except AssertionError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(1)

    def restart(self) -> None:
        """Restarts the daemon and everything it ran, as a host reboot does."""
        self.docker("restart", self.name)
        self.wait()


@contextmanager
def own_daemon(docker: Docker, *dockerd: str) -> Iterator[Daemon]:
    """A daemon with the given dockerd options, removed with its store."""
    name = f"{container_name()}_dind_{uuid4().hex[:8]}"
    docker("volume", "create", name)
    try:
        docker(
            "run",
            "--detach",
            "--name",
            name,
            "--privileged",
            "--init",
            "--pids-limit=2048",
            "--env",
            "DOCKER_TLS_CERTDIR=",
            "--mount",
            f"type=volume,source={name},target=/var/lib/docker",
            DIND,
            *dockerd,
        )
        engine = Daemon(docker, name)
        engine.wait()
        yield engine
    finally:
        docker("rm", "--force", "--volumes", name)
        docker("volume", "rm", "--force", name)
