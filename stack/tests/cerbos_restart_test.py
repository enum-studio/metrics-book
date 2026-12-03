"""Cerbos comes back by itself after the Docker daemon restarts, and serves only
the policies of the image it was last started from.

The stack runs in a Docker daemon of its own (docker:dind), so restarting that
daemon disturbs nothing else on the host. Its Cerbos is the cerbos service of
stack/compose.yml as compose resolves it, built by stack/project/cerbos.Dockerfile
with stack/cerbos/config.yaml. Only what a second daemon needs differs: the
image tag, where the config file is, and a loopback port to ask for decisions.
compose_security_test.py checks the same layout statically.

A stack from before 0.1 mounted the policies at /policies, from the image or,
earlier, as an anonymous volume. compose carries that mount over to a
recreated cerbos and fails, so mb dev up removes such a container first; the
last test upgrades each old layout the way mb dev up does.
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

from metrics_book.dev.stack import RETIRE_OLD_CERBOS, old_cerbos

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
# The cerbos service, image and config as main had them before the policies
# moved into the image's root, with this file's three changes (see stack()).
# "image" is the layout up to 0.1; "volume" is the one before it, where the
# upstream image's VOLUME /policies became an anonymous volume.
OLD_SERVICE = """\
ulimits:
  core: 1
security_opt: [no-new-privileges:true]
cap_drop: [ALL]
read_only: true
restart: unless-stopped
logging:
  driver: json-file
  options:
    max-size: 10m
    max-file: "3"
image: ${MB_CERBOS_IMAGE:?}
user: "10001:10001"
command: [server, --config=/config/config.yaml]
networks: [app]
tmpfs: [/tmp:size=16m, /.cache:size=16m]
ports: ["127.0.0.1:3592:3592"]
volumes:
  - type: bind
    source: /work/config.yaml
    target: /config/config.yaml
    read_only: true
    bind:
      create_host_path: false
healthcheck:
  test: [CMD, /cerbos, healthcheck, --config=/config/config.yaml, --kind=http]
  interval: 10s
  timeout: 5s
  retries: 3
  start_period: 10s
deploy:
  resources:
    limits: { memory: 256m, cpus: "0.5" }
"""
OLD_IMAGE_MOUNT = {
    "type": "image",
    "source": "${MB_CERBOS_IMAGE:?}",
    "target": "/policies",
    "image": {"subpath": "policies"},
}
OLD_DOCKERFILE = """\
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER 10001:10001
COPY access/policies/ /policies/
COPY .metrics_book/stack/cerbos/config.yaml /config/config.yaml
CMD ["server", "--config=/config/config.yaml"]
"""

Docker = Callable[..., str]


def old_config() -> str:
    """stack/cerbos/config.yaml as main had it: the policies in /policies."""
    config = (ROOT / "stack/cerbos/config.yaml").read_text()
    assert "directory: /config/policies\n" in config
    return config.replace("directory: /config/policies\n", "directory: /policies\n")


def policy_image(tmp_path: Path, role: str, *, old: bool = False) -> str:
    """The project's Cerbos image as mb build makes it, allowing only role.

    With old, as mb build made it before 0.1.
    """
    context = tmp_path / f"{'old-' if old else ''}{role}"
    (context / "access/policies").mkdir(parents=True)
    (context / "access/policies/restart_probe.yaml").write_text(
        POLICY.format(role=role)
    )
    config = context / ".metrics_book/stack/cerbos/config.yaml"
    config.parent.mkdir(parents=True)
    config.write_text(
        old_config() if old else (ROOT / "stack/cerbos/config.yaml").read_text()
    )
    base = yaml.safe_load(COMPOSE.read_text())["x-base-images"]["cerbos"]
    return testkit.image(
        OLD_DOCKERFILE
        if old
        else (ROOT / "stack/project/cerbos.Dockerfile").read_text(),
        context=context,
        base=base,
        build_args={"BASE_IMAGE": base},
        name="cerbos-restart-" + ("old-" if old else "") + role,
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


def cerbos_service() -> dict[str, object]:
    """The cerbos service compose would run, with this file's three changes:
    the image tag, where the config file is, and a loopback port."""
    service = yaml.safe_load(COMPOSE.read_text())["services"]["cerbos"]
    service["image"] = "${MB_CERBOS_IMAGE:?}"
    (config,) = [m for m in service["volumes"] if m["type"] == "bind"]
    config["source"] = "/work/config.yaml"
    service["ports"] = ["127.0.0.1:3592:3592"]
    return service


def project(
    daemon: Daemon, folder: Path, service: dict[str, object], config: str
) -> None:
    """Writes compose.yml and the config it binds into the daemon's /work."""
    work = folder / "project"
    work.mkdir(exist_ok=True)
    (work / "compose.yml").write_text(
        yaml.safe_dump(
            {
                "services": {"cerbos": service},
                "networks": {"app": {}},
            }
        )
    )
    (work / "config.yaml").write_text(config)
    for name in ("compose.yml", "config.yaml"):
        daemon.docker("cp", str(work / name), f"{daemon.name}:/work/{name}")


def stack(
    daemon: Daemon,
    folder: Path,
    images: dict[str, str],
    service: dict[str, object] | None = None,
    config: str | None = None,
) -> None:
    """The cerbos service and config, the current ones unless given, and the
    images, in the daemon."""
    work = folder / "work"
    work.mkdir()
    for role, image in images.items():
        daemon.docker("image", "save", "--output", str(work / f"{role}.tar"), image)
    daemon.docker("cp", str(work), f"{daemon.name}:/work")
    project(
        daemon,
        folder,
        cerbos_service() if service is None else service,
        (ROOT / "stack/cerbos/config.yaml").read_text() if config is None else config,
    )
    for role, image in images.items():
        daemon.run("docker", "image", "load", "--input", f"/work/{role}.tar")
        daemon.run("docker", "image", "tag", image, f"policies:{role}")


def compose(daemon: Daemon, role: str, *arguments: str) -> str:
    return daemon.run(
        "env",
        f"MB_CERBOS_IMAGE=policies:{role}",
        "docker",
        "compose",
        "--file=/work/compose.yml",
        "--project-name=mb",
        *arguments,
    )


def up(daemon: Daemon, role: str) -> None:
    compose(daemon, role, "up", "--detach", "--wait", f"--wait-timeout={WAIT_SECONDS}")


class InDaemon:
    """mb dev up's executor, with every docker command sent to the daemon."""

    def __init__(self, daemon: Daemon) -> None:
        self.daemon = daemon

    def capture(self, argv: list[str], cwd: Path, *_: object, **__: object) -> str:
        return self.daemon.run(*argv)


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


@pytest.mark.parametrize("layout", ["image", "volume"])
def test_mb_dev_up_moves_a_cerbos_from_the_old_policies_mount(
    daemon: Daemon, tmp_path: Path, layout: str
) -> None:
    images = {
        "before": policy_image(tmp_path, "before", old=True),
        "after": policy_image(tmp_path, "after"),
    }
    service = yaml.safe_load(OLD_SERVICE)
    if layout == "image":
        service["volumes"].append(OLD_IMAGE_MOUNT)
    stack(daemon, tmp_path, images, service, old_config())
    up(daemon, "before")
    assert allowed(daemon) == {"before": True, "after": False}
    old = compose(daemon, "before", "ps", "--all", "--quiet", "cerbos").split()
    (mount,) = [m for m in mounts(daemon, *old) if m["Destination"] == "/policies"]
    assert mount["Type"] == layout

    # mb upgrade rewrites compose.yml and the config; mb build makes "after".
    project(
        daemon,
        tmp_path,
        cerbos_service(),
        (ROOT / "stack/cerbos/config.yaml").read_text(),
    )
    # What mb dev up does before its own up.
    assert old_cerbos(InDaemon(daemon), Path("/"), "mb")
    compose(daemon, "after", *RETIRE_OLD_CERBOS)
    up(daemon, "after")

    new = compose(daemon, "after", "ps", "--all", "--quiet", "cerbos").split()
    assert daemon.run("docker", "container", "ls", "--all", "--quiet").split() == [
        each[:12] for each in new
    ]
    assert not set(old) & set(new)
    assert [(m["Type"], m["Destination"]) for m in mounts(daemon, *new)] == [
        ("bind", "/config/config.yaml")
    ]
    assert "/policies" in json.loads(
        daemon.run(
            "docker",
            "container",
            "inspect",
            "--format={{json .HostConfig.Tmpfs}}",
            *new,
        )
    )
    assert allowed(daemon) == {"before": False, "after": True}
    # The oldest layout's anonymous volume went with its container.
    assert daemon.run("docker", "volume", "ls", "--quiet") == ""
    # And the next mb dev up leaves the new layout alone.
    assert not old_cerbos(InDaemon(daemon), Path("/"), "mb")


def mounts(daemon: Daemon, container: str) -> list[dict[str, str]]:
    return json.loads(
        daemon.run(
            "docker", "container", "inspect", "--format={{json .Mounts}}", container
        )
    )
