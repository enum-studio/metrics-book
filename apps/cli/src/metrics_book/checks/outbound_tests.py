"""Run the tests of the project's connections and handlers that a change touches.

`tests/connections/<name>.yml` and `tests/actions/<name>.yml` run through the same
functions as `mb connections test` and `mb actions test`, so nothing is sent and no
secret is read. A connection's change runs its own test and that of every action whose
handler calls it. `semantic_rules` asks for a test where one must exist.

An action's test runs its handler, which is the project's code, and a check runs
unasked. On Linux the kernel walls that code in. Elsewhere it runs in the jobs image
at the project's version, with no network, when Docker and that image are here;
otherwise the check says that it did not run, and never runs it on the computer."""

import argparse
import contextlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path

import yaml

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dev import DevError
from metrics_book.dev.images import core_images
from metrics_book.dev.workspace import locate
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, as_refusal
from metrics_book.project.action_handlers import FOLDER as HANDLERS
from metrics_book.project.action_handlers import TESTS as ACTION_TESTS
from metrics_book.project.action_kinds import action_connections
from metrics_book.project.action_tests import ActionTest, run_action_tests
from metrics_book.project.connection_tests import (
    TESTS as CONNECTION_TESTS,
)
from metrics_book.project.connection_tests import (
    ConnectionTest,
    run_connection_tests,
)
from metrics_book.project.writes import read_writes

_FOLDERS = {
    "actions": ".yml",
    "connections": ".yml",
    HANDLERS: ".py",
    ACTION_TESTS: ".yml",
    CONNECTION_TESTS: ".yml",
}
type _Run = Callable[[Path, str], Sequence[ActionTest | ConnectionTest]]
# All a handler's test reads. A link stays a link, so nothing outside is copied in.
_READ_BY_TESTS = ("actions", "connections", HANDLERS, ACTION_TESTS)
_IN_IMAGE = "/project"
_IMAGE_SECONDS = 600
# The kernel holds a handler's process here; elsewhere only its interpreter does.
_WALLED = sys.platform == "linux"


def _place(path: Path) -> tuple[Path, str] | None:
    """The project and the folder of a file that decides what a test gives."""
    home = project_root(path)
    if home is None or not path.is_relative_to(home):
        return None
    folder = path.relative_to(home).parent.as_posix()
    return (home, folder) if _FOLDERS.get(folder) == path.suffix else None


def tests_to_run(home: Path, paths: Sequence[Path]) -> tuple[list[str], list[str]]:
    """The connections and the actions whose test a change to `paths` can turn."""
    changed: dict[str, set[str]] = {folder: set() for folder in _FOLDERS}
    for path in paths:
        if (place := _place(path)) is not None and place[0] == home:
            changed[place[1]].add(path.stem)
    connections = changed["connections"] | changed[CONNECTION_TESTS]
    actions = changed["actions"] | changed[ACTION_TESTS]
    for each in read_writes(home, "actions"):
        document = each.document if isinstance(each.document, dict) else {}
        target = document.get("target")
        if not isinstance(target, dict) or "handler" not in target:
            continue
        if target["handler"] in changed[HANDLERS] or not changed[
            "connections"
        ].isdisjoint(map(str, action_connections(document))):
            actions.add(each.name)

    def written(folder: str, names: set[str]) -> list[str]:
        return sorted(
            name for name in names if (home / folder / f"{name}.yml").is_file()
        )

    return written(CONNECTION_TESTS, connections), written(ACTION_TESTS, actions)


def _finding(home: Path, refusal: Refusal, otherwise: str) -> dict[str, object]:
    named = home / refusal.field.split(":")[0]
    return {
        "file": str(named if named.is_file() else home / otherwise),
        "line": 0,
        "what": f"{refusal.field}: {refusal.rule}; it is {refusal.value}",
        "code": refusal.code,
        "field": refusal.field,
        "value": refusal.value,
        "rule": refusal.rule,
        "suggestion": refusal.suggestion,
    }


def _not_run(home: Path, names: list[str], why: str) -> Iterator[dict[str, object]]:
    for name in names:
        yield _finding(
            home,
            Refusal(
                codes.ACTIONS_TEST_NOT_RUN,
                f"{ACTION_TESTS}/{name}.yml",
                "not run here",
                "A handler's test runs only behind a wall, and this computer has none",
                f"{why} Or read the handler, then run mb actions test {name}.",
            ),
            f"{ACTION_TESTS}/{name}.yml",
        ) | {"severity": "warning"}


def _jobs_image(home: Path) -> str | None:
    try:
        return core_images(locate(home)).jobs
    except (
        DevError,
        ProjectError,
        RefusalError,
        OSError,
        UnicodeError,
        yaml.YAMLError,
    ):
        return None


def _linked(home: Path) -> str | None:
    """A file or folder a test reads that is a link, so could lead anywhere."""
    for name in ("stack.yml", "tests", *_READ_BY_TESTS):
        if (home / name).is_symlink():
            return name
    return None


def in_jobs_image(home: Path, names: list[str]) -> Iterator[dict[str, object]]:
    """The actions' tests in a Linux container that can reach nothing."""
    image = _jobs_image(home)
    if shutil.which("docker") is None or image is None:
        yield from _not_run(home, names, "Install Docker and pull the jobs image.")
        return
    if (linked := _linked(home)) is not None:
        yield from _not_run(home, names, f"{linked} is a link: make it a real one.")
        return
    with tempfile.TemporaryDirectory(prefix="mb-handlers-") as work:
        copy = Path(work).resolve() / "project"
        copy.mkdir()
        shutil.copyfile(home / "stack.yml", copy / "stack.yml")
        for folder in _READ_BY_TESTS:
            if (home / folder).is_dir():
                shutil.copytree(home / folder, copy / folder, symlinks=True)
        source = '"source=' + str(copy).replace('"', '""') + '"'
        container = Path(work).name
        command = [
            *("docker", "run", "--rm", "--name", container),
            *("--pull", "never", "--network", "none"),
            *("--pids-limit", "256", "--init", "--memory", "1g"),
            *("--user", f"{os.getuid()}:{os.getgid()}"),
            *("--read-only", "--cap-drop", "ALL"),
            *("--security-opt", "no-new-privileges:true"),
            f"--mount=type=bind,{source},target={_IN_IMAGE},readonly",
            *("--entrypoint", "/app/.venv/bin/python3", image),
            *("-I", "-m", "metrics_book.checks.outbound_tests"),
            *(f"{_IN_IMAGE}/{ACTION_TESTS}/{name}.yml" for name in names),
        ]
        try:
            ran = subprocess.run(
                command,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                check=False,
                timeout=_IMAGE_SECONDS,
            )
        except (OSError, subprocess.TimeoutExpired):
            # Ending the docker client leaves its container running.
            _remove(container)
            yield from _not_run(home, names, "Docker did not finish the run.")
            return
    found = _read_findings(ran.stdout)
    # 0 and 1 are the check's own answers; anything else never got that far.
    if ran.returncode not in (0, 1) or found is None or (ran.returncode and not found):
        why = f"Docker could not run {image}: run docker pull {image}."
        yield from _not_run(home, names, why)
        return
    for finding in found:
        inside = str(finding.get("file", ""))
        if inside.startswith(f"{_IN_IMAGE}/"):
            finding["file"] = str(home / inside.removeprefix(f"{_IN_IMAGE}/"))
        yield finding


def _remove(container: str) -> None:
    with contextlib.suppress(OSError, subprocess.TimeoutExpired):
        subprocess.run(
            ["docker", "rm", "--force", container],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=60,
        )


def _read_findings(output: str) -> list[dict[str, object]] | None:
    try:
        found = [json.loads(line) for line in output.splitlines() if line.strip()]
    except ValueError:
        return None
    return found if all(isinstance(each, dict) for each in found) else None


def test_findings(home: Path, paths: Sequence[Path]) -> Iterator[dict[str, object]]:
    try:
        connections, actions = tests_to_run(home, paths)
    except (ProjectError, OSError, UnicodeError, yaml.YAMLError):
        return  # semantic_rules names the file that does not read.
    if actions and not _WALLED:
        yield from in_jobs_image(home, actions)
        actions = []
    runs: tuple[tuple[str, list[str], _Run], ...] = (
        (CONNECTION_TESTS, connections, run_connection_tests),
        (ACTION_TESTS, actions, run_action_tests),
    )
    for folder, names, run in runs:
        for name in names:
            file = f"{folder}/{name}.yml"
            try:
                refusals = [
                    refusal for test in run(home, name) for refusal in test.refusals
                ]
            except RefusalError as error:
                refusals = list(error.refusals)
            except (ProjectError, OSError) as error:
                refusals = list(as_refusal(error, file).refusals)
            for refusal in refusals:
                yield _finding(home, refusal, file)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.outbound_tests", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    paths: list[Path] = parser.parse_args(argv).paths
    homes = dict.fromkeys(place[0] for path in paths if (place := _place(path)))
    findings = [finding for home in homes for finding in test_findings(home, paths)]
    for finding in findings:
        print(json.dumps(finding))
    return int(any(finding.get("severity") != "warning" for finding in findings))


register(
    Check(
        "outbound_tests",
        "semantic",
        words("{python} -m metrics_book.checks.outbound_tests {files}"),
        lambda path: _place(path) is not None,
    )
)


if __name__ == "__main__":
    sys.exit(main())
