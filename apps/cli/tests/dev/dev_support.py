"""Helpers the dev tests share; the fixtures are in conftest.py."""

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from itertools import groupby
from pathlib import Path

import testkit

from metrics_book.dev import DevError
from metrics_book.dev.process import CaptureTimeoutError
from metrics_book.ops import CHAIN_PENDING
from metrics_book.output.refusal import Refusal, RefusalError

COMMIT = "0123456789abcdef0123456789abcdef01234567"
OTHER_COMMIT = "fedcba9876543210fedcba9876543210fedcba98"


# The project's images `mb build` builds at once, in the order it names them.
TOGETHER = ("api", "anfra", "cerbos", "postgres")


@dataclass(frozen=True)
class Call:
    kind: str
    argv: tuple[str, ...]
    cwd: Path
    env: Mapping[str, str]
    stdin: str | None = None
    timeout: float | None = None


def built_together(call: Call) -> int:
    """The place in TOGETHER of the project image call builds, or -1."""
    if call.argv[:2] != ("docker", "build"):
        return -1
    dockerfile = Path(call.argv[call.argv.index("--file") + 1]).name
    service = dockerfile.removesuffix(".Dockerfile")
    return TOGETHER.index(service) if service in TOGETHER else -1


class FakeExecutor:
    """Stands in for docker and git: records each command and answers a few.

    Nothing starts, so no test here needs a Docker engine.
    """

    def __init__(self) -> None:
        self.calls: list[Call] = []
        self.engine_version = "29.8.0"
        # docker info's MemTotal and NCPU: a 16 GiB Docker host with 8 CPUs.
        self.docker_info = f"{16 * 2**30} 8"
        self.commit_by_directory: dict[Path, str] = {}
        self.default_commit = COMMIT
        # The ids the build's commit names with Answers-question trailers.
        self.answered_questions: list[str] = []
        self.changed_files: list[str] = []
        self.image_ids: dict[str, str] = {}
        self.log = "api: listening\n"
        self.run_refusal: str | None = None
        self.docker_endpoint = "unix:///synthetic_local.sock"
        self.context_failure = False
        self.compose_failure = False
        self.status_timeout = False
        self.poll_failure = False
        self.request_output = "12345678-1234-4234-8234-123456789abc"
        self.run_row = (
            '{"run_id":"12345678-1234-4234-8234-123456789abc",'
            '"outcome":"passed","rows":23,"duration_ms":1500,"failed_step":""}'
        )
        self.sample_data_request_id = ""
        # A run fails when argv holds one of these words.
        self.failing: set[str] = set()
        # The project's cerbos containers and each one's Mounts, as Docker lists them.
        self.cerbos_mounts: dict[str, list[dict[str, str]]] = {}

    def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
        self.calls.append(Call("run", tuple(argv), cwd, dict(env)))
        if self.failing.intersection(argv):
            raise DevError(f"{argv[0]} exited with 1; its output is above")
        if argv[:2] == ["docker", "build"]:
            self.image_ids[argv[argv.index("--tag") + 1]] = "sha256:built"

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float | None = None,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        self.calls.append(
            Call("capture", tuple(argv), cwd, dict(env or {}), stdin, timeout)
        )
        if argv[:3] == ["docker", "context", "inspect"]:
            if self.context_failure:
                raise DevError("synthetic_environment_value")
            return self.docker_endpoint
        if "compose" in argv and self.compose_failure:
            raise DevError("synthetic_environment_value")
        if argv[:2] == ["git", "rev-parse"]:
            if self.default_commit == "":
                raise DevError("git rev-parse HEAD failed: no commit yet")
            return self.commit_by_directory.get(cwd, self.default_commit) + "\n"
        if argv[:2] == ["git", "rev-list"]:
            return self.commit_by_directory.get(cwd, self.default_commit) + "\n"
        if argv[:2] == ["git", "--literal-pathspecs"]:
            # What git lists as changed against the build's commit.
            return "\0".join(self.changed_files) if "diff" in argv else ""
        if argv[:2] == ["git", "log"]:
            return "".join(f"{each}\n" for each in self.answered_questions)
        if argv[:3] == ["docker", "container", "ls"]:
            return "".join(f"{each}\n" for each in self.cerbos_mounts)
        if argv[:3] == ["docker", "container", "inspect"]:
            return "".join(
                json.dumps(self.cerbos_mounts[each]) + "\n"
                for each in argv[argv.index("{{json .Mounts}}") + 1 :]
            )
        if argv[:2] == ["docker", "version"]:
            return self.engine_version + "\n"
        if argv[:2] == ["docker", "info"]:
            return self.docker_info + "\n"
        if argv[:3] == ["docker", "image", "inspect"]:
            if "--format={{.Id}}" in argv:
                if argv[-1] not in self.image_ids:
                    raise DevError("tag removed")
                return self.image_ids[argv[-1]] + "\n"
            return "[]\n"
        if "--unless-passed-or-running" in argv:
            return self.sample_data_request_id
        if "--status" in argv and self.run_refusal == "stack":
            return ""
        if "--status" in argv:
            return "postgres\njobs\napi\n"
        if argv[-3:] == ["mbr", "jobs", "--json"]:
            if self.run_refusal == "pipeline":
                return "[]\n"
            return '[{"job":"chain"}]\n'
        if "mbr" in argv and "request" in argv:
            if self.run_refusal == "chain":
                if CHAIN_PENDING in refusals:
                    raise RefusalError([CHAIN_PENDING])
                raise DevError("The local command exited with 1")
            if "--json" in argv:
                return json.dumps({"request_id": self.request_output})
            return self.request_output + "\n"
        if "node" in argv:
            if self.poll_failure:
                raise DevError("synthetic_poll_failure")
            if self.status_timeout:
                raise CaptureTimeoutError("synthetic_timeout")
            return self.run_row
        if "logs" in argv:
            return self.log
        raise AssertionError(f"unexpected capture: {argv}")

    def runs(self) -> list[Call]:
        """The commands run, in order. The project's images after the jobs image
        build side by side, so those are listed in mb build's own order."""
        listed: list[Call] = []
        runs = (call for call in self.calls if call.kind == "run")
        for together, grouped in groupby(runs, lambda call: built_together(call) >= 0):
            calls = list(grouped)
            listed += sorted(calls, key=built_together) if together else calls
        return listed


def make_core(root: Path) -> Path:
    """A folder shaped like the core's checkout, with its example project."""
    (root / "stack").mkdir(parents=True)
    (root / "stack" / "compose.yml").write_text("services: {}\n")
    (root / "apps").mkdir()
    runner = root / "stack/runner"
    runner.mkdir()
    (runner / "pyproject.toml").write_text("[project]\n")
    testkit.project(root / "examples" / "ecommerce", "ecommerce_example")
    (root / "examples/ecommerce/access/assignments.yml").write_text("[]")
    return root


def set_brand(project: Path, **settings: str) -> None:
    """Appends a brand: block to the project's stack.yml."""
    lines = "".join(f"  {key}: {value}\n" for key, value in settings.items())
    with (project / "stack.yml").open("a") as stack:
        stack.write(f"brand:\n{lines}")
