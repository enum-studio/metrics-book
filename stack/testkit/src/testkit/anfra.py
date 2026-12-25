"""anfra containers for tests: the only place a test starts one."""

import os
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import httpx

from testkit.postgres import docker

READY_SECONDS = 60
# The tool container's CPU limit. mb check reads it to admit a suite by its
# workers' containers (architecture D13).
TOOL_CPUS = 1
# The engine and worker the stack serves with. The engine loads its library from the
# temp folder, so that has to allow execution; a project image holds it instead.
ENGINE = (
    *("--env", "ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust"),
    *("--env", "ANFRA_NODE_ENV_ANFRA_WORKERS=1"),
)


def remove(name: str) -> None:
    docker("rm", "--force", "--volumes", name)


@contextmanager
def tool(
    image: str, mounts: Sequence[Path], prefix: str, *, workdir: Path | None = None
) -> Iterator[str]:
    """An idle anfra container to `docker exec` into, with no network, as the
    caller (as mb runs every tool: on a Linux engine root without capabilities
    cannot read the caller's private folders). Yields its name."""
    name = f"{prefix}-tool-{uuid4().hex[:8]}"
    uid, gid = os.getuid(), os.getgid()
    docker(
        "create",
        "--name",
        name,
        "--network",
        "none",
        "--user",
        f"{uid}:{gid}",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=1g",
        f"--cpus={TOOL_CPUS}",
        "--tmpfs",
        "/tmp:exec,size=512m",
        "--tmpfs",
        f"/home/anfra/.anfra:exec,uid={uid},gid={gid},size=512m",
        *(arg for path in mounts for arg in ("--volume", f"{path}:{path}:ro")),
        *(("--workdir", str(workdir)) if workdir is not None else ()),
        "--env",
        "HOME=/tmp",
        *ENGINE,
        "--entrypoint",
        "/bin/sh",
        image,
        "-c",
        "exec tail -f /dev/null",
    )
    try:
        docker("start", name)
        yield name
    finally:
        remove(name)


@contextmanager
def server(
    image: str, repo: Path, mounts: Sequence[Path], name: str, *, memory: str = "768m"
) -> Iterator[str]:
    """`anfra serve` on a random local port with `repo` at /repo, once it
    answers core.status. Yields the base URL. `memory` is the container's limit:
    a server asked hundreds of compiles needs more than the default."""
    docker(
        "create",
        "--rm",
        "--name",
        name,
        "--publish",
        "127.0.0.1::7878",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs=/tmp:rw,noexec,nosuid,size=128m",
        "--memory",
        memory,
        "--cpus",
        "2",
        "--tmpfs",
        "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
        *ENGINE,
        *("--env", "ANFRA_NODE_ENV_TMPDIR=/home/anfra/.anfra"),
        "--volume",
        f"{repo}:/repo:ro",
        *(f"--volume={path}:{path}:ro" for path in mounts),
        "--workdir",
        "/repo",
        image,
        "serve",
        "--addr",
        "0.0.0.0:7878",
    )
    try:
        docker("start", name)
        port = docker("port", name, "7878/tcp").strip().rsplit(":", 1)[1]
        url = f"http://127.0.0.1:{port}"
        deadline = time.monotonic() + READY_SECONDS
        with httpx.Client(base_url=url, timeout=30, trust_env=False) as client:
            while True:
                try:
                    if client.post("/api/core.status", json={}).status_code == 200:
                        break
                except httpx.TransportError:
                    if time.monotonic() >= deadline:
                        raise
                if time.monotonic() >= deadline:
                    raise TimeoutError("anfra did not become ready")
                time.sleep(0.2)
        yield url
    finally:
        remove(name)
