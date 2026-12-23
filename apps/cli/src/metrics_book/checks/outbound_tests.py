"""Run the tests of the project's connections and handlers that a change touches.

`tests/connections/<name>.yml` and `tests/actions/<name>.yml` run through the same
functions as `mb connections test` and `mb actions test`, so nothing is sent and no
secret is read. A connection's change runs its own test and that of every action whose
handler calls it. `semantic_rules` asks for a test where one must exist."""

import argparse
import json
import sys
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path

import yaml

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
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


def test_findings(home: Path, paths: Sequence[Path]) -> Iterator[dict[str, object]]:
    try:
        connections, actions = tests_to_run(home, paths)
    except (ProjectError, OSError, UnicodeError, yaml.YAMLError):
        return  # semantic_rules names the file that does not read.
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
    return int(bool(findings))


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
