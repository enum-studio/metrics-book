"""Cerbos comes back by itself after the Docker daemon restarts, and serves only
the policies of the image it was last started from.

The stack runs in a Docker daemon of its own (docker:dind), so restarting that
daemon disturbs nothing else on the host. Its Cerbos is the cerbos service of
stack/compose.yml as compose resolves it, built by stack/project/cerbos.Dockerfile
with stack/cerbos/config.yaml. Only what a second daemon needs differs: the
image tag, where the config file is, and a loopback port to ask for decisions.
compose_security_test.py checks the same layout statically.
"""

import json
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from uuid import uuid4

import pytest
import testkit
import yaml
from testkit.postgres import container_name

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "stack/compose.yml"
# The daemon the stack runs in. Privileged, as Docker in Docker needs, and
# limited in processes; it runs nothing but this file's Cerbos.
DIND = (
    "docker:29.10.0-dind@sha256:"
    "4bbc7223f81db790097c6dea42fb93e05b8fead4f0431fbe6ccaba6e8473201c"
)
POLICY = """\
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  version: default
  resource: restart_probe
  rules:
    - actions: [read]
      effect: EFFECT_ALLOW
      roles: [{role}]
"""
WAIT_SECONDS = 90
ROLES = ("before", "after")

Docker = Callable[..., str]


def policy_image(tmp_path: Path, role: str) -> str:
    """The project's Cerbos image as mb build makes it, allowing only role."""
    context = tmp_path / role
    (context / "access/policies").mkdir(parents=True)
    (context / "access/policies/restart_probe.yaml").write_text(
        POLICY.format(role=role)
    )
    config = context / ".metrics_book/stack/cerbos/config.yaml"
    config.parent.mkdir(parents=True)
    config.write_bytes((ROOT / "stack/cerbos/config.yaml").read_bytes())
    base = yaml.safe_load(COMPOSE.read_text())["x-base-images"]["cerbos"]
    return testkit.image(
        (ROOT / "stack/project/cerbos.Dockerfile").read_text(),
        context=context,
        base=base,
        build_args={"BASE_IMAGE": base},
        name="cerbos-restart-" + role,
    )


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


@pytest.fixture
def daemon(docker: Docker) -> Iterator[Daemon]:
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
        )
        engine = Daemon(docker, name)
        engine.wait()
        yield engine
    finally:
        docker("rm", "--force", "--volumes", name)
        docker("volume", "rm", "--force", name)


def stack(daemon: Daemon, folder: Path, images: dict[str, str]) -> None:
    """The cerbos service compose would run and its images, in the daemon."""
    service = yaml.safe_load(COMPOSE.read_text())["services"]["cerbos"]
    service["image"] = "${MB_CERBOS_IMAGE:?}"
    (config,) = [m for m in service["volumes"] if m["type"] == "bind"]
    config["source"] = "/work/config.yaml"
    service["ports"] = ["127.0.0.1:3592:3592"]
    work = folder / "work"
    work.mkdir()
    (work / "compose.yml").write_text(
        yaml.safe_dump(
            {
                "services": {"cerbos": service},
                "networks": {network: {} for network in service["networks"]},
            }
        )
    )
    (work / "config.yaml").write_bytes((ROOT / "stack/cerbos/config.yaml").read_bytes())
    for role, image in images.items():
        daemon.docker("image", "save", "--output", str(work / f"{role}.tar"), image)
    daemon.docker("cp", str(work), f"{daemon.name}:/work")
    for role, image in images.items():
        daemon.run("docker", "image", "load", "--input", f"/work/{role}.tar")
        daemon.run("docker", "image", "tag", image, f"policies:{role}")


def up(daemon: Daemon, role: str) -> None:
    daemon.run(
        "env",
        f"MB_CERBOS_IMAGE=policies:{role}",
        "docker",
        "compose",
        "--file=/work/compose.yml",
        "--project-name=mb",
        "up",
        "--detach",
        "--wait",
        f"--wait-timeout={WAIT_SECONDS}",
    )


def healthy(daemon: Daemon) -> None:
    """Waits for the daemon to start cerbos again by its restart policy alone."""
    deadline = time.monotonic() + WAIT_SECONDS
    while True:
        state = json.loads(
            daemon.run("docker", "inspect", "--format={{json .State}}", "mb-cerbos-1")
        )
        if state.get("Health", {}).get("Status") == "healthy":
            return
        # An image mount ends here: exited, "cannot access path .../policies".
        assert not state["Error"], state["Error"]
        assert time.monotonic() < deadline, state
        time.sleep(1)


def allowed(daemon: Daemon) -> dict[str, bool]:
    """Which of the two roles Cerbos lets read the probe resource."""
    answers = {}
    for role in ROLES:
        body = json.dumps(
            {
                "requestId": role,
                "principal": {"id": "probe", "roles": [role]},
                "resources": [
                    {
                        "resource": {"kind": "restart_probe", "id": "one"},
                        "actions": ["read"],
                    }
                ],
            }
        )
        answer = json.loads(
            daemon.run(
                "wget",
                "-qO-",
                f"--post-data={body}",
                "http://127.0.0.1:3592/api/check/resources",
            )
        )
        answers[role] = answer["results"][0]["actions"]["read"] == "EFFECT_ALLOW"
    return answers


def test_cerbos_survives_a_daemon_restart_and_serves_only_its_image(
    daemon: Daemon, tmp_path: Path
) -> None:
    images = {role: policy_image(tmp_path, role) for role in ROLES}
    stack(daemon, tmp_path, images)

    up(daemon, "before")
    assert allowed(daemon) == {"before": True, "after": False}

    # No `up`, no `start`: the restart policy alone brings it back.
    daemon.restart()
    healthy(daemon)
    assert allowed(daemon) == {"before": True, "after": False}

    # A new policy image replaces the old policies; none are carried over.
    up(daemon, "after")
    assert allowed(daemon) == {"before": False, "after": True}
    daemon.restart()
    healthy(daemon)
    assert allowed(daemon) == {"before": False, "after": True}

    # And back: a rolled-back image serves its own policies again.
    up(daemon, "before")
    assert allowed(daemon) == {"before": True, "after": False}

    # Nothing a recreate could carry over: no volume, anonymous or named.
    assert daemon.run("docker", "volume", "ls", "--quiet") == ""
