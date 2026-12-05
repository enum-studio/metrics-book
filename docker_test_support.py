"""Record exact test-owned Docker objects and refuse leftovers after teardown."""

import ast
import fcntl
import json
import os
import subprocess
from itertools import product
from pathlib import Path
from typing import Protocol

import pytest
from _pytest.mark import MarkMatcher
from _pytest.mark.expression import Expression, Scanner
from _pytest.mark.expression import expression as parse_expression


class WorkerNode(Protocol):
    config: pytest.Config
    workerinput: dict[str, str]


ROOT = Path(__file__).resolve().parent

# Git 2.55.0: git rev-parse --local-env-vars, plus namespace isolation.
GIT_REPOSITORY_ENV = (
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
)
GIT_CONFIG_PAIRS = ("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_")


def run_directory() -> Path:
    return (
        ROOT / ".metrics_book/state/docker-runs" / os.environ["MB_TEST_DOCKER_RUN_ID"]
    )


def record_resource(kind: str, name: str) -> None:
    directory = run_directory()
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / f"{os.getpid()}.jsonl").open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        stream.write(json.dumps([kind, name]) + "\n")


def docker_output(*argv: str) -> str:
    return subprocess.check_output(["docker", *argv], text=True).strip()


def recorded_resources(directory: Path) -> dict[str, set[str]]:
    recorded: dict[str, set[str]] = {
        kind: set() for kind in ("image", "container", "volume", "network", "namespace")
    }
    for file in directory.glob("*.jsonl"):
        for line in file.read_text().splitlines(keepends=True):
            # Creation happens after a complete record, so a crashed final write
            # cannot describe an object the fixture went on to create.
            if not line.endswith("\n"):
                continue
            kind, name = json.loads(line)
            if kind == "image" and ":" not in name.rsplit("/", 1)[-1]:
                name += ":latest"
            recorded[kind].add(name)
    return recorded


def assert_no_run_resources(run_id: str, directory: Path) -> None:
    recorded = recorded_resources(directory)
    commands = {
        "image": ("image", "ls", "--format={{.Repository}}:{{.Tag}}"),
        "container": ("ps", "--all", "--format={{.Names}}"),
        "volume": ("volume", "ls", "--format={{.Name}}"),
        "network": ("network", "ls", "--format={{.Name}}"),
    }
    leftovers: list[str] = []
    for kind, command in commands.items():
        names = set(docker_output(*command).splitlines())
        owned = {
            name
            for name in names
            if run_id in name or any(prefix in name for prefix in recorded["namespace"])
        } | (names & recorded[kind])
        if kind != "image":
            labelled = docker_output(
                *command,
                "--filter=label=org.metrics-book.test-checkout="
                + os.environ.get("MB_TEST_DOCKER_CHECKOUT", str(ROOT)),
                f"--filter=label=org.metrics-book.test-run={run_id}",
                "--filter=label=org.metrics-book.test-owner",
            )
            owned.update(labelled.splitlines())
        leftovers.extend(f"{kind}: {name}" for name in sorted(owned))
    assert not leftovers, "Docker run leaked objects:\n" + "\n".join(leftovers)


def remove_run_images(run_id: str) -> None:
    """Untag this run's images, which carry no label a later cleanup could match.

    A worker stopped before its finalizers, as at a check's deadline, leaves its
    image tags; the leak report has named them by then. Only names holding the
    run's own id go. Removing a tag keeps an image that another tag names.
    """
    try:
        names = docker_output("image", "ls", "--format={{.Repository}}:{{.Tag}}")
        for name in sorted(set(names.splitlines())):
            if run_id in name:
                subprocess.run(
                    ["docker", "image", "rm", name],
                    capture_output=True,
                    check=False,
                    timeout=60,
                )
    except (OSError, subprocess.SubprocessError):
        # Best effort: the leak report has named what stays.
        pass


def remove_image_tags(*images: str, checkout: Path | None = None) -> None:
    template = '{{ index .Config.Labels "org.metrics-book.test-checkout" }}'
    for image in images:
        found = subprocess.run(
            ["docker", "image", "inspect", f"--format={template}", image],
            capture_output=True,
            text=True,
            check=False,
        )
        if found.returncode == 0:
            if checkout is not None and found.stdout.strip() != str(checkout.resolve()):
                continue
            docker_output("image", "rm", image)
        elif "No such image" not in found.stderr:
            raise RuntimeError(found.stderr)


def docker_deselected(config: pytest.Config) -> bool:
    source = config.option.markexpr
    if not source:
        return False
    compiled = Expression.compile(source)
    mentioned = {
        node.id[1:]
        for node in ast.walk(parse_expression(Scanner(source)))
        if isinstance(node, ast.Name)
    }
    registered = {
        marker.split(":", 1)[0].split("(", 1)[0].strip()
        for marker in config.getini("markers")
    }
    # Unmentioned markers cannot change the expression's result.
    optional = sorted((registered & mentioned) - {"docker"})
    for combination in product((False, True), repeat=len(optional)):
        names = {"docker"} | {
            name for name, present in zip(optional, combination, strict=True) if present
        }
        matcher = MarkMatcher.from_markers(
            getattr(pytest.mark, name).mark for name in names
        )
        if compiled.evaluate(matcher):
            return False
    return True
