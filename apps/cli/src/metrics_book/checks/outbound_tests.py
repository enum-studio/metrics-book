"""Run the tests of the project's connections and actions that a change touches.

`tests/connections/<name>.yml` and `tests/actions/<name>.yml` run through the same
functions as `mb connections test` and `mb actions test`, so nothing is sent and no
secret is read. A connection's change runs its own test and that of every action whose
handler calls it. A shared policy, `tests/people.yml` and `stack.yml` run those of every
action.

Who may run an action is asked of the api's own decision, in the core's images
(`checks/action_decisions.py`), with the cases nobody writes beside those that are
(`action_scenarios.py`).

An action's test runs its handler, which is the project's code, and a check runs
unasked. On Linux the kernel walls that code in. Elsewhere it runs in the jobs image
at the project's version, with no network, when Docker and that image are here;
otherwise the check says that it did not run, and never runs it on the computer.

What did not run is not proven: a warning, and a refusal with `--full`, which
`mb check --all` gives."""

import argparse
import contextlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from metrics_book.action_scenarios import Found, missing_sides, scenarios, verdicts
from metrics_book.checks.action_decisions import NotProvenError, decide
from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dev import DevError
from metrics_book.dev.images import ProofImage, proof_images
from metrics_book.dev.workspace import locate
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import STACK_FILE, ProjectError, as_refusal, validate
from metrics_book.project.action_handlers import FOLDER as HANDLERS
from metrics_book.project.action_handlers import TESTS as ACTION_TESTS
from metrics_book.project.action_kinds import action_connections
from metrics_book.project.action_policies import FOLDER as OWN_POLICIES
from metrics_book.project.action_tests import (
    PEOPLE,
    ActionTest,
    read_people,
    read_tests,
    run_action_tests,
)
from metrics_book.project.connection_tests import (
    TESTS as CONNECTION_TESTS,
)
from metrics_book.project.connection_tests import (
    ConnectionTest,
    run_connection_tests,
)
from metrics_book.project.domains import FILE as DOMAINS_FILE
from metrics_book.project.policy_reads import POLICIES
from metrics_book.project.writes import SCHEMAS, read_writes
from metrics_book.semantic_roots import SEMANTIC_FOLDER
from metrics_book.semantic_rules.aml import AmlReadError

_FOLDERS = {
    "actions": ".yml",
    "connections": ".yml",
    # An app's operation: where it is, and who holds its permission.
    "apps": ".yml",
    HANDLERS: ".py",
    ACTION_TESTS: ".yml",
    CONNECTION_TESTS: ".yml",
    OWN_POLICIES: ".yaml",
}
# What the tests of every action rest on: the people, who may read what, the policies
# they share, and the core's version, which stack.yml pins.
_SHARED_FILES = (PEOPLE, DOMAINS_FILE, STACK_FILE)
# The cases are made from the models, the metrics and the record types too.
_SHARED_FOLDERS = (SEMANTIC_FOLDER, "records")
_SHARED = "shared"
# All a handler's test reads. A link stays a link, so nothing outside is copied in.
_READ_BY_TESTS = ("actions", "connections", HANDLERS, ACTION_TESTS)
_IN_IMAGE = "/project"
_IMAGE_SECONDS = 600
# The kernel holds a handler's process here; elsewhere only its interpreter does.
_WALLED = sys.platform == "linux"
_NOT_PROVEN = "not proven"
_UNREADABLE = (
    AmlReadError,
    DevError,
    ProjectError,
    RefusalError,
    OSError,
    UnicodeError,
    yaml.YAMLError,
)


def _place(path: Path) -> tuple[Path, str] | None:
    """The project and the folder of a file that decides what a test gives."""
    home = project_root(path)
    if home is None or not path.is_relative_to(home):
        return None
    inside = path.relative_to(home)
    folder = inside.parent.as_posix()
    if _FOLDERS.get(folder) == path.suffix:
        return home, folder
    if inside.as_posix() in _SHARED_FILES or any(
        inside.is_relative_to(shared) for shared in (POLICIES, *_SHARED_FOLDERS)
    ):
        return home, _SHARED
    return None


@dataclass(frozen=True)
class _Touched:
    """What a change can turn: connections by name, and actions with their files."""

    connections: list[str]
    actions: dict[str, Mapping[str, Any]]
    # Tests of an action that is not there.
    orphans: list[str]


def _touched(home: Path, paths: Sequence[Path]) -> _Touched:
    changed: dict[str, set[str]] = {folder: set() for folder in (*_FOLDERS, _SHARED)}
    for path in paths:
        if (place := _place(path)) is not None and place[0] == home:
            changed[place[1]].add(path.stem)
    named = changed["actions"] | changed[ACTION_TESTS]
    actions = {}
    orphans = {name for name in named if _tested(home, ACTION_TESTS, name)}
    for each in read_writes(home, "actions"):
        orphans.discard(each.name)
        document = each.document if isinstance(each.document, dict) else {}
        target = document.get("target")
        if not isinstance(target, dict):
            continue
        if (
            changed[_SHARED]
            or each.name in named
            or document.get("policy") in changed[OWN_POLICIES]
            or target.get("handler") in changed[HANDLERS]
            or (
                _tested(home, ACTION_TESTS, each.name)
                and target.get("app") in changed["apps"]
            )
            or (
                ("handler" in target or _tested(home, ACTION_TESTS, each.name))
                and not changed["connections"].isdisjoint(
                    map(str, action_connections(document))
                )
            )
        ):
            actions[each.name] = document
    return _Touched(
        sorted(changed["connections"] | changed[CONNECTION_TESTS]),
        dict(sorted(actions.items())),
        sorted(orphans),
    )


def _tested(home: Path, folder: str, name: str) -> bool:
    return (home / folder / f"{name}.yml").is_file()


def tests_to_run(home: Path, paths: Sequence[Path]) -> tuple[list[str], list[str]]:
    """The connections and the actions whose test a change to `paths` can turn."""
    touched = _touched(home, paths)
    return (
        [each for each in touched.connections if _tested(home, CONNECTION_TESTS, each)],
        [each for each in touched.actions if _tested(home, ACTION_TESTS, each)],
    )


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


def _warning(finding: dict[str, object]) -> dict[str, object]:
    return finding | {"severity": "warning"}


def _not_run(home: Path, names: list[str], why: str) -> Iterator[dict[str, object]]:
    for name in names:
        yield _warning(
            _finding(
                home,
                Refusal(
                    codes.ACTIONS_TEST_NOT_RUN,
                    f"{ACTION_TESTS}/{name}.yml",
                    _NOT_PROVEN,
                    "A handler's test runs only behind a wall, and this computer has "
                    "none",
                    f"{why} Or read the handler, then run mb actions test {name}.",
                ),
                f"{ACTION_TESTS}/{name}.yml",
            )
        )


def _images(home: Path) -> dict[str, ProofImage]:
    try:
        return proof_images(locate(home))
    except _UNREADABLE:
        why = f"{STACK_FILE} does not read. Run mb check, and correct what it names."
        return {name: ProofImage(None, why) for name in ("api", "jobs")}


def _jobs_image(home: Path) -> str | None:
    return _images(home)["jobs"].reference


def _linked(home: Path) -> str | None:
    """A file or folder a test reads that is a link, so could lead anywhere."""
    for name in ("stack.yml", "tests", PEOPLE, *_READ_BY_TESTS):
        if (home / name).is_symlink():
            return name
    return None


def in_jobs_image(home: Path, names: list[str]) -> Iterator[dict[str, object]]:
    """The actions' tests in a Linux container that can reach nothing."""
    image = _jobs_image(home)
    if image is None:
        yield from _not_run(home, names, _images(home)["jobs"].why)
        return
    if shutil.which("docker") is None:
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
        if (home / PEOPLE).is_file():
            shutil.copyfile(home / PEOPLE, copy / PEOPLE)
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
            *("-I", "-m", "metrics_book.checks.outbound_tests", "--sent-only"),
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
        pull = ProofImage(image, own_build="@sha256:" not in image).pull()
        yield from _not_run(home, names, f"Docker could not run {image}. {pull}")
        return
    _name_own_build(ProofImage(image, own_build="@sha256:" not in image))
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


def _connection_refusals(home: Path, name: str) -> list[Refusal]:
    return _refusals(
        f"{CONNECTION_TESTS}/{name}.yml", lambda: run_connection_tests(home, name)
    )


def _action_refusals(home: Path, name: str) -> list[Refusal]:
    return _refusals(
        f"{ACTION_TESTS}/{name}.yml",
        lambda: run_action_tests(home, name, unwritten=True),
    )


def _refusals(
    file: str, run: Callable[[], Sequence[ActionTest | ConnectionTest]]
) -> list[Refusal]:
    try:
        return [refusal for test in run() for refusal in test.refusals]
    except RefusalError as error:
        return list(error.refusals)
    except (ProjectError, OSError) as error:
        return list(as_refusal(error, file).refusals)


def _valid(home: Path, touched: _Touched) -> dict[str, Mapping[str, Any]]:
    """The actions whose file holds to its schema. The others are named elsewhere."""
    found = {}
    for name, document in touched.actions.items():
        with contextlib.suppress(ProjectError):
            validate(f"actions/{name}.yml", document, SCHEMAS["actions"])
            found[name] = document
    return found


def decision_findings(
    home: Path, actions: Mapping[str, Mapping[str, Any]]
) -> Iterator[dict[str, object]]:
    """Who may run these actions: which of their tests are not there, and which end
    another way than they say."""
    found = [
        Found(name, refusal)
        for name, document in actions.items()
        for refusal in missing_sides(home, name, document)
    ]
    tested = [
        name for name, document in actions.items() if _asks_who(home, name, document)
    ]
    people_read = True
    try:
        if tested:
            read_people(home)
    except RefusalError as error:
        yield from (_finding(home, each, PEOPLE) for each in error.refusals)
        tested, people_read = [], False
    try:
        cases, faults, people = scenarios(home, tested) if tested else ([], [], [])
        found += faults
        # Whatever the reason, a policy that nothing asked about is not proven.
        judged = {case.action for case in cases} | {each.action for each in found}
        unjudged = [
            name
            for name, document in actions.items()
            if "policy" in document and name not in judged
        ]
        if unjudged and people_read:
            why = f"No test of it became a question. Add a who: from {PEOPLE} to one."
            yield _warning(_unasked(home, unjudged, why))
        found += [Found(tested[0], refusal) for refusal in people]
        if cases:
            api = _images(home)["api"]
            answers = decide(home, api, [each.case for each in cases])
            found += verdicts(cases, answers)
            _name_own_build(api)
    except NotProvenError as error:
        yield _warning(_unasked(home, tested, str(error)))
    except _UNREADABLE as error:
        why = f"The project does not read: {error}. Run mb check, and correct it."
        yield _warning(_unasked(home, tested, why))
    for each in found:
        finding = _finding(home, each.refusal, f"{ACTION_TESTS}/{each.action}.yml")
        yield _warning(finding) if each.warning else finding


def _name_own_build(image: ProofImage) -> None:
    if image.own_build:
        print(
            f"The action tests ran in your own build of the core, {image.reference}, "
            "which no release signed.",
            file=sys.stderr,
        )


def _asks_who(home: Path, name: str, document: Mapping[str, Any]) -> bool:
    """Whether a test says who presses, as any of an action on a record does. A file
    that does not read is asked too, so that what is wrong with it is said."""
    if not _tested(home, ACTION_TESTS, name):
        return False
    if "records" in document["target"]:
        return True
    try:
        return any("who" in test for test in read_tests(home, name))
    except _UNREADABLE:
        return True


def _unasked(home: Path, names: list[str], why: str) -> dict[str, object]:
    file = f"{ACTION_TESTS}/{names[0]}.yml"
    return _finding(
        home,
        Refusal(
            codes.ACTIONS_TEST_NOT_RUN,
            file,
            _NOT_PROVEN,
            "Who may run an action is answered by the core's api image and the pinned "
            f"Cerbos, and nobody asked them about {', '.join(names)}",
            why,
        ),
        file,
    )


def _sent_findings(
    home: Path, actions: Mapping[str, Mapping[str, Any]]
) -> Iterator[Any]:
    """What the actions on a connection send, and how they end."""
    tested = {
        name: "handler" in document["target"]
        for name, document in actions.items()
        if "records" not in document["target"] and _tested(home, ACTION_TESTS, name)
    }
    handlers = [name for name, handler in tested.items() if handler]
    if handlers and not _WALLED:
        yield from in_jobs_image(home, handlers)
    # Without a handler, no code of the project runs.
    here = [name for name, handler in tested.items() if _WALLED or not handler]
    # Each handler is a process of its own, so this waits more than it computes.
    with ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 1)) as pool:
        for name, refusals in zip(
            here, pool.map(lambda each: _action_refusals(home, each), here), strict=True
        ):
            for refusal in refusals:
                yield _finding(home, refusal, f"{ACTION_TESTS}/{name}.yml")


def _once(found: Iterable[dict[str, object]]) -> Iterator[dict[str, object]]:
    """The question who may run it and the run itself read the same file, so a name
    that is wrong there is found twice."""
    seen = set()
    for finding in found:
        key = (finding.get("code"), finding.get("field"), str(finding.get("value")))
        if key not in seen:
            seen.add(key)
            yield finding


def test_findings(
    home: Path, paths: Sequence[Path], *, full: bool = False, sent_only: bool = False
) -> Iterator[dict[str, object]]:
    for finding in _once(_findings(home, paths, sent_only=sent_only)):
        if full and finding.get("value") == _NOT_PROVEN:
            finding.pop("severity", None)
        yield finding


def _findings(
    home: Path, paths: Sequence[Path], *, sent_only: bool
) -> Iterator[dict[str, object]]:
    try:
        touched = _touched(home, paths)
    except (ProjectError, OSError, UnicodeError, yaml.YAMLError):
        return  # semantic_rules names the file that does not read.
    for name in touched.connections:
        if _tested(home, CONNECTION_TESTS, name):
            for refusal in _connection_refusals(home, name):
                yield _finding(home, refusal, f"{CONNECTION_TESTS}/{name}.yml")
    for name in touched.orphans:
        for refusal in _action_refusals(home, name):
            yield _finding(home, refusal, f"{ACTION_TESTS}/{name}.yml")
    actions = _valid(home, touched)
    if not sent_only:
        yield from decision_findings(home, actions)
    yield from _sent_findings(home, actions)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.outbound_tests", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    parser.add_argument(
        "--full", action="store_true", help="Refuse what could not be proven here."
    )
    parser.add_argument(
        "--sent-only",
        action="store_true",
        help="Leave out who may run an action, as in the jobs image, which has no "
        "Docker.",
    )
    given = parser.parse_args(argv)
    paths: list[Path] = given.paths
    homes = dict.fromkeys(place[0] for path in paths if (place := _place(path)))
    findings = [
        finding
        for home in homes
        for finding in test_findings(
            home, paths, full=given.full, sent_only=given.sent_only
        )
    ]
    for finding in findings:
        print(json.dumps(finding))
    return int(any(finding.get("severity") != "warning" for finding in findings))


register(
    Check(
        "outbound_tests",
        "semantic",
        words("{python} -m metrics_book.checks.outbound_tests {files}"),
        lambda path: _place(path) is not None,
        full_argv=words(
            "{python} -m metrics_book.checks.outbound_tests --full {files}"
        ),
    )
)


if __name__ == "__main__":
    sys.exit(main())
