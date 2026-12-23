"""Ask the api's own decision whether the people of a project's tests may press.

Two containers, each started once for all cases: the pinned Cerbos with the project's
policies and the core's config, and the core's api image running `node dist/decide.js`.
Cerbos has no network, and the api runs inside Cerbos's: a loopback with nothing else on
it. So the api reaches Cerbos and nothing more. It gets the cases on stdin, no file of
the project and no secret. Neither image is ever pulled here.
"""

import contextlib
import json
import os
import shutil
import subprocess
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any
from uuid import uuid4

from metrics_book.assets import ASSETS
from metrics_book.checks.cerbos import (
    ACCESS_FOLDER,
    MOUNTED,
    policy_layout_refusal,
    shipped_image_refusal,
)
from metrics_book.dev import DevError
from metrics_book.dev.images import COMPOSE_FILE, ProofImage, base_images
from metrics_book.dev.process import terminate_interrupts
from metrics_book.dev.test_resources import resource_labels

# What decide.js waits for Cerbos, and then for 32 questions at a time.
SECONDS = 240
CERBOS_CONFIG = ASSETS / "stack/cerbos/config.yaml"
# decide.js: a line is no case, and Cerbos did not answer.
_NO_CASE, _NO_CERBOS = 2, 3
# Docker's client config can give every container the proxies of this computer, with
# a password in their address. An empty value of our own stands in front of it.
_NO_PROXY = tuple(
    part
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY")
    for spelled in (name, name.lower())
    for part in ("--env", f"{spelled}=")
)
# As compose.yml runs both, with a health check left out: neither outlives one run.
_HARDENED = (
    *_NO_PROXY,
    *("--pull", "never", "--init", "--read-only", "--tmpfs", "/tmp:size=64m"),
    *("--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"),
    *("--pids-limit", "256", "--ulimit", "core=1"),
    *("--cpus", "2", "--no-healthcheck", "--log-opt", "max-size=10m"),
)


class NotProvenError(Exception):
    """Nothing was decided. The sentence says why, and what helps."""


def _docker(*arguments: str, given: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *arguments],
        input=given,
        capture_output=True,
        text=True,
        check=False,
        timeout=SECONDS,
    )


def require_here(image: str, pull: str) -> None:
    """Refuse where the image is not on this machine."""
    try:
        found = _docker("image", "inspect", "--format", "{{.Id}}", image)
    except (OSError, subprocess.TimeoutExpired):
        raise NotProvenError("Docker did not answer. Start it.") from None
    if found.returncode == 0:
        return
    if "no such image" in found.stderr.lower():
        raise NotProvenError(f"{image} is not on this computer. {pull}")
    raise NotProvenError(f"Docker did not answer: {found.stderr.strip()[:200]}")


def _mount(source: Path, target: str) -> str:
    """docker reads it as CSV, so the path is quoted."""
    quoted = str(source).replace('"', '""')
    return f'--mount=type=bind,"source={quoted}",target={target},readonly'


def _labels() -> list[str]:
    """What lets a stopped check's containers be found, where a session owns them."""
    return [
        part
        for name, value in resource_labels().items()
        for part in ("--label", f"{name}={value}")
    ]


def decide(
    project: Path, api: ProofImage, cases: Sequence[Mapping[str, Any]]
) -> dict[str, dict[str, Any]]:
    """The answer to each case, by its id. Raises NotProvenError where there is none."""
    if api.reference is None:
        raise NotProvenError(api.why)
    if shutil.which("docker") is None:
        raise NotProvenError("Docker is not installed. Install it.")
    access = project / ACCESS_FOLDER
    # Only the Cerbos mb pins is started, so no project names another image to run.
    if refused := (
        policy_layout_refusal(access, [access / name for name in MOUNTED])
        or shipped_image_refusal(project)
    ):
        raise NotProvenError(refused)
    try:
        cerbos = base_images(project / COMPOSE_FILE)["cerbos"]
    except DevError as error:
        raise NotProvenError(str(error)) from error
    require_here(cerbos, f"Run docker pull {cerbos}.")
    require_here(api.reference, api.pull())
    server = f"mb-decide-{uuid4().hex[:12]}"
    with tempfile.TemporaryDirectory(prefix="mb-decide-") as made:
        work = Path(made).resolve()
        shutil.copytree(access / "policies", work / "policies")
        shutil.copyfile(CERBOS_CONFIG, work / "config.yaml")
        try:
            with terminate_interrupts():
                said = _ask(server, cerbos, api.reference, work, cases)
        except (OSError, subprocess.TimeoutExpired):
            raise NotProvenError("Docker did not finish the run. Try again.") from None
        finally:
            for name in (f"{server}-api", server):
                with contextlib.suppress(OSError, subprocess.TimeoutExpired):
                    _docker("rm", "--force", "--volumes", name)
    return _answers(said, cases)


def _ask(
    server: str,
    cerbos: str,
    api: str,
    work: Path,
    cases: Sequence[Mapping[str, Any]],
) -> str:
    started = _docker(
        *("run", "--detach", "--name", server, "--network", "none"),
        # The caller's own, as for `cerbos compile`: only they can read the copy.
        *("--user", f"{os.getuid()}:{os.getgid()}"),
        *(*_HARDENED, "--memory", "512m", *_labels()),
        _mount(work / "policies", "/config/policies"),
        _mount(work / "config.yaml", "/config/config.yaml"),
        *(cerbos, "server", "--config=/config/config.yaml"),
    )
    if started.returncode != 0:
        raise NotProvenError(f"Cerbos did not start: {started.stderr.strip()[:500]}")
    ran = _docker(
        *("run", "--interactive", "--name", f"{server}-api"),
        # Cerbos's loopback, and no other way out.
        *("--network", f"container:{server}", "--user", "10001:10001"),
        *(*_HARDENED, "--memory", "1g", *_labels()),
        *("--env", "CERBOS_URL=http://127.0.0.1:3592"),
        *("--entrypoint", "node", api, "dist/decide.js"),
        given="".join(f"{json.dumps(each, default=str)}\n" for each in cases),
    )
    if ran.returncode == 0:
        return ran.stdout
    if ran.returncode == _NO_CASE:
        raise NotProvenError(
            f"The api image takes other cases than this mb writes: "
            f"{ran.stderr.strip()[:500]}. Use the image of the same version."
        )
    # Cerbos ends at once on a policy it cannot compile, and its network with it.
    if ran.returncode == _NO_CERBOS or "running container" in ran.stderr:
        raise NotProvenError(
            "Cerbos did not answer. Correct the policy that cerbos_compile names, or "
            "try again."
        )
    raise NotProvenError(f"The api image did not run: {ran.stderr.strip()[:500]}")


def _answers(
    said: str, cases: Sequence[Mapping[str, Any]]
) -> dict[str, dict[str, Any]]:
    try:
        # JSON leaves U+2028 and U+0085 inside a string as they are, and
        # splitlines would cut an answer at them.
        answers = [json.loads(line) for line in said.split("\n") if line.strip()]
        found = {str(each["id"]): each for each in answers}
    except (ValueError, TypeError, KeyError):
        found = {}
    # One missing answer could hide a yes, so then none of them counts.
    if found.keys() != {str(each["id"]) for each in cases}:
        raise NotProvenError("The api image did not answer every case. Try again.")
    return found
