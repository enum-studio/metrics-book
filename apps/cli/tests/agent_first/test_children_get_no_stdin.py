"""A child process that waits for input fails at once instead of hanging an agent."""

import ast
import os
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest

from metrics_book.checks.changes import repository_root
from metrics_book.checks.runner import subprocess_runner
from metrics_book.dev import DevError
from metrics_book.dev.process import SubprocessExecutor

CALLS = {"subprocess.run", "subprocess.Popen", "subprocess.check_output"}
# Exits 1 when stdin is at end of file, 3 when nothing arrives for 5 seconds.
WAITS_FOR_INPUT = [
    sys.executable,
    "-c",
    "import select, sys; ready = select.select([sys.stdin], [], [], 5)[0]; "
    "sys.exit(1 if ready else 3)",
]


@pytest.fixture(autouse=True)
def stdin_that_never_ends() -> Iterator[None]:
    """File descriptor 0 is an open pipe, as a terminal is, that nobody writes to."""
    saved = os.dup(0)
    read_end, write_end = os.pipe()
    os.dup2(read_end, 0)
    yield
    os.dup2(saved, 0)
    for descriptor in (saved, read_end, write_end):
        os.close(descriptor)


def test_a_check_that_waits_for_input_fails_at_end_of_file(tmp_path: Path) -> None:
    assert subprocess_runner(WAITS_FOR_INPUT, tmp_path).exit_code == 1


def test_a_docker_or_git_call_that_waits_for_input_fails_at_end_of_file(
    tmp_path: Path,
) -> None:
    executor = SubprocessExecutor()

    with pytest.raises(DevError, match="exited with 1"):
        executor.run(WAITS_FOR_INPUT, tmp_path, {})
    with pytest.raises(DevError, match="failed"):
        executor.capture(WAITS_FOR_INPUT, tmp_path)


def test_every_subprocess_call_in_mb_names_its_stdin() -> None:
    source = Path(__file__).parents[2] / "src/metrics_book"
    unnamed = []
    for path in source.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if (
                isinstance(node, ast.Call)
                and ast.unparse(node.func) in CALLS
                and not {"stdin", "input"} & {kw.arg for kw in node.keywords}
            ):
                unnamed.append(f"{path.name}:{node.lineno}")
    assert unnamed == []


def test_a_git_call_of_mb_is_handed_no_stdin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: dict[str, object] = {}

    def run(command: list[str], **named: object) -> subprocess.CompletedProcess[str]:
        seen.update(named)
        return subprocess.CompletedProcess(command, 0, stdout=f"{tmp_path}\n")

    monkeypatch.setattr(subprocess, "run", run)

    assert repository_root(tmp_path) == tmp_path
    assert seen["stdin"] == subprocess.DEVNULL
