import shutil
import subprocess
from collections.abc import Callable, Sequence
from uuid import uuid4

from cli_support import Repository, resource_prefix

from metrics_book.checks.runner import remove_container as remove_container
from metrics_book.checks.tools import resolve
from metrics_book.dev.test_resources import owned_arguments

type Scanner = Callable[[Repository, Sequence[str]], subprocess.CompletedProcess[str]]
type ContainerRunner = Callable[
    [Repository, list[str]], subprocess.CompletedProcess[str]
]


def scan(
    repository: Repository, arguments: Sequence[str]
) -> subprocess.CompletedProcess[str]:
    command = resolve(
        arguments, repository.root, which={"docker": shutil.which("docker")}.get
    )
    return run_container(repository, command)


def run_container(
    repository: Repository, command: list[str]
) -> subprocess.CompletedProcess[str]:
    name = f"{resource_prefix()}-scanner-{uuid4().hex[:8]}"
    command[2:2] = ["--name", name, *owned_arguments((command[1],))[1:]]
    try:
        return subprocess.run(
            command,
            cwd=repository.root,
            capture_output=True,
            text=True,
            timeout=600,
            check=False,
        )
    except BaseException:
        remove_container(name)
        raise
