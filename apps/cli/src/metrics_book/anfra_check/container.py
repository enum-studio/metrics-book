"""Run a pinned local anfra binary, or one container for all of a root's work.

`docker exec` runs the anfra binary directly. The container runs `anfra serve`
on loopback so every command after the first
answers from the warm server in a few milliseconds, with no network.
"""

import ctypes
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import uuid
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager, suppress
from pathlib import Path
from types import FrameType

# anfra unpacks its sidecars into ~/.anfra and runs them from there
# (templates/ecommerce/semantic/scripts/dev_anfra.py does the same).
SIDECARS = "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec"
LOOPBACK = "127.0.0.1:7878"
READY_SECONDS = 30
POLL_SECONDS = 0.2
LOG_LINES = 10
STOP_SECONDS = 5
# prctl(2): the signal the kernel sends a child when the thread that forked it dies.
PR_SET_PDEATHSIG = 1


class AnfraCheckError(Exception):
    """Something the check could not do, said in one sentence."""


def installed_binary(tool: str) -> str | None:
    binary = Path("/usr/local/bin") / tool
    try:
        manifest_path = Path("/opt/eval-cache/validators.sha256")
        if any(
            p.stat().st_uid != 0 or os.access(p, os.W_OK)
            for p in (manifest_path, binary)
        ):
            return None
        expected = json.loads(manifest_path.read_text())[str(binary)]
        info = binary.stat()
        if (
            info.st_mode & 0o7777 != 0o711
            or info.st_size != expected["size"]
            or not os.statvfs(binary).f_flag & os.ST_RDONLY
        ):
            return None
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return str(binary)


def require_image(image: str) -> None:
    """Require the matching local binary or Docker with the pinned image."""
    if installed_binary("anfra"):
        return
    if shutil.which("docker") is None:
        raise AnfraCheckError(
            f"no installed anfra matches {image}; docker is not installed; "
            "install Docker"
        )
    inspected = subprocess.run(
        ["docker", "image", "inspect", "--format", "{{.Id}}", image],
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
    )
    if inspected.returncode == 0:
        return
    if "No such image" in inspected.stderr:
        raise AnfraCheckError(
            f"no installed anfra matches {image}; the anfra image is not pulled; "
            f"network; run: docker pull {image}"
        )
    raise AnfraCheckError(
        f"no installed anfra matches {image}; "
        f"docker did not answer ({inspected.stderr.strip()}); start Docker"
    )


def stop_on_sigterm() -> None:
    """Make SIGTERM raise SystemExit, so serving() stops its server on the way out.

    The check runner stops a check with SIGTERM to its process group, which the
    installed server, in a session of its own, does not receive. A second SIGTERM
    is ignored so it cannot cut the cleanup short; SIGKILL still ends the check,
    and the server's parent-death signal then ends the server."""

    def stop(signum: int, frame: FrameType | None) -> None:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, stop)


def run_anfra(
    container: str, *words: str, timeout: float | None = None
) -> subprocess.CompletedProcess[str]:
    """`anfra words` in container, whatever its exit code."""
    argv = ["docker", "exec", container, "anfra", *words]
    if Path(container).is_absolute():
        binary = installed_binary("anfra")
        if binary is None:
            raise AnfraCheckError("the eval image's anfra hash does not match")
        argv = [binary, *words]
    return subprocess.run(
        argv,
        cwd=container if Path(container).is_absolute() else None,
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
        timeout=timeout,
    )


@contextmanager
def serving(image: str, repo: Path, volumes: Sequence[Path] = ()) -> Iterator[str]:
    """The name of a container serving repo (read-only, no network) from image.

    Each of volumes is mounted read-only at its own path, for a data source that
    names files there. The container is removed however the block ends, and
    however `docker run` does.
    """
    if binary := installed_binary("anfra"):
        yield from _serve_installed(binary, repo)
        return
    checkout = Path(__file__).resolve().parents[5].name
    worker = os.environ.get("PYTEST_XDIST_WORKER", "main")
    container = f"mb-{checkout}-{worker}-anfra-check-{uuid.uuid4().hex[:8]}"
    try:
        started = subprocess.run(
            [
                "docker",
                "run",
                "--detach",
                "--pids-limit",
                "512",
                "--init",
                "--env",
                "ANFRA_QUERY_CACHE_ENABLED=0",
                # As the stack serves (stack/project/anfra.Dockerfile).
                "--env",
                "ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust",
                "--env",
                "ANFRA_NODE_ENV_ANFRA_WORKERS=1",
                "--name",
                container,
                *("--network", "none", "--tmpfs", SIDECARS),
                *("--memory", "1536m", "--cpus", "2"),
                *("--volume", f"{repo}:/repo:ro", "--workdir", "/repo"),
                *(arg for path in volumes for arg in ("--volume", f"{path}:{path}:ro")),
                *(image, "serve", "--addr", LOOPBACK),
            ],
            capture_output=True,
            text=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        if started.returncode:
            raise AnfraCheckError(f"docker could not start {image}: {started.stderr}")
        _wait_until_healthy(container)
        yield container
    finally:
        # --volumes: any volume the image declares goes with it, not left anonymous.
        subprocess.run(
            ["docker", "rm", "--force", "--volumes", container],
            capture_output=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )


def _serve_installed(binary: str, repo: Path) -> Iterator[str]:
    """One `anfra serve` for repo on a loopback port of its own.

    The CLI finds a repo's server through the runtime file anfra keeps for that
    repo's path under ~/.anfra/repos, so blocks that overlap each serve their own
    staged repo. The block uses the server only once anfra status in repo names
    this child, alive, at this address."""
    address = _free_loopback()
    with tempfile.TemporaryFile(mode="w+") as logs:
        process = subprocess.Popen(
            [binary, "serve", "--addr", address],
            cwd=repo,
            # The eval image holds no Rust library, so evals check with ts.
            env={
                **os.environ,
                "ANFRA_QUERY_CACHE_ENABLED": "0",
                "ANFRA_NODE_ENV_ANFRA_WORKERS": "1",
            },
            stdin=subprocess.DEVNULL,
            stdout=logs,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
            # The check runs no other thread while it starts the server.
            preexec_fn=_parent_death_signal(),  # noqa: PLW1509
        )
        try:
            deadline = time.monotonic() + READY_SECONDS
            while (status := _status(repo, deadline)) is None or status.returncode:
                if process.poll() is not None or time.monotonic() > deadline:
                    logs.seek(0)
                    tail = "".join(logs.readlines()[-LOG_LINES:])
                    raise AnfraCheckError(f"could not start installed anfra: {tail}")
                time.sleep(POLL_SECONDS)
            served = _served_by(status.stdout)
            if process.poll() is not None or served != (
                process.pid,
                address,
                repo.resolve(),
            ):
                raise AnfraCheckError(
                    f"installed anfra in {repo} answered from {served}, "
                    f"not its own server ({process.pid}, {address})"
                )
            yield str(repo)
        finally:
            for sent in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(process.pid, sent)
                except ProcessLookupError:
                    break
                if sent == signal.SIGTERM:
                    # Escalate for descendants even if the leader exits first.
                    with suppress(subprocess.TimeoutExpired):
                        process.wait(timeout=STOP_SECONDS)
            process.wait()


def _free_loopback() -> str:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return f"127.0.0.1:{probe.getsockname()[1]}"


def _parent_death_signal() -> Callable[[], None]:
    """What the server's child runs before exec: SIGKILL it if the check dies."""
    if platform.system() != "Linux":
        raise AnfraCheckError("installed anfra runs only on Linux")
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    parent = os.getpid()

    def arm() -> None:
        if prctl(PR_SET_PDEATHSIG, signal.SIGKILL):
            raise OSError(ctypes.get_errno(), "prctl(PR_SET_PDEATHSIG) failed")
        if os.getppid() != parent:
            # The check died before the signal was armed.
            os._exit(1)

    return arm


def _status(repo: Path, deadline: float) -> subprocess.CompletedProcess[str] | None:
    try:
        return run_anfra(
            str(repo),
            "status",
            "--json",
            timeout=max(deadline - time.monotonic(), POLL_SECONDS),
        )
    except subprocess.TimeoutExpired:
        return None


def _served_by(said: str) -> tuple[object, object, Path] | None:
    """(pid, address, repo) of the server anfra status says this repo uses."""
    try:
        status = json.loads(said)
        url = status["server"]["url"]
        runtime = (
            Path.home() / ".anfra/repos" / status["repo"]["id"] / "runtime/serve.json"
        )
        serve = json.loads(runtime.read_text())
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if serve.get("url") != url or not isinstance(url, str):
        return None
    return (
        serve.get("pid"),
        url.removeprefix("http://"),
        Path(serve.get("repo_dir", "")).resolve(),
    )


def _wait_until_healthy(container: str) -> None:
    deadline = time.monotonic() + READY_SECONDS
    while (status := run_anfra(container, "status")).returncode:
        if "is not running" in status.stderr or time.monotonic() > deadline:
            logs = subprocess.run(
                ["docker", "logs", "--tail", str(LOG_LINES), container],
                capture_output=True,
                text=True,
                check=False,
                stdin=subprocess.DEVNULL,
            )
            raise AnfraCheckError(
                "docker could not start anfra in its container: "
                f"{logs.stdout}{logs.stderr}"
            )
        time.sleep(POLL_SECONDS)
