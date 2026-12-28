#!/usr/bin/env python3
"""Run the test files a proof names, in the calls each needs, and say what ran.

    uv run --frozen python apps/cli/scripts/proof_tests.py \\
        [--areas apps/cli,stack/e2e | all] [--workers N] FILE...

stack/dev/test-vm.sh proof --tests starts this in the clone. It adds the security
test files of the areas it is given by release.py's own rule, and never leaves one
out. An area may also be one test folder of apps/cli, such as
apps/cli/tests/checks, because all of that area's security tests take hours. The
named files run first, and a failure there stops the proof before the security
files, which can take most of an hour. Each part runs in groups, one call each,
because some groups cannot share one pytest call: stack/e2e's conftest stops a
call that also collects stack/tests.

Python files run with pytest -v, two tests at once. That fits one slot of a test
server; a run that has the whole server (test-vm.sh proof --exclusive) takes more
with --workers. The log names every
test, and when a group is quiet for 180 seconds it says so, with the last line,
long before the proof's time limit.

It refuses, with exit 2 and before running anything, a file that is not a tracked
test file, an area it does not know and a run with nothing in it, so a green
proof never means that nothing ran. A skipped test fails the proof, as a skipped
test is a failed test.

It decides nothing about a release: release.py security-runs reads the logs
and says which security test files ran.
"""

import argparse
import importlib.util
import os
import re
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
QUIET_SECONDS = 180
WORKERS = 2
MOST_WORKERS = 16
CLI_TESTS = "apps/cli/tests/"
TS_TEST = (".test.ts", ".test.tsx", "_security_test.ts", "_security_test.tsx")
# A skip as pytest prints it alone, under xdist (the outcome comes first, after
# the worker's name) and in Vitest's summary.
SKIPPED = re.compile(
    r"^\S+::.* SKIPPED(?: \([^\n]*\))? \[\s*\d+%\]\s*$"
    r"|^\[gw\d+\]\s+(?:\[\s*\d+%\]\s+)?SKIPPED \S+::"
    r"|^\s*Tests\s.*\b[1-9]\d* (skipped|todo)\b"
)


class RefusedError(Exception):
    """A run this script will not start; its text says what to change."""


def load(name: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def tracked_files(root: Path) -> set[str]:
    listed = subprocess.run(
        ["git", "ls-files"], cwd=root, check=True, capture_output=True, text=True
    )
    return set(listed.stdout.splitlines())


def needs_built_site(path: str) -> bool:
    """The site's Python tests read apps/site/dist, which no proof builds."""
    return path.startswith("apps/site/") and path.endswith(".py")


def check_files(files: Sequence[str], tracked: set[str]) -> None:
    """Refuse a name that is not a tracked test file, instead of dropping it."""
    bad = [
        path
        for path in files
        if path not in tracked or not path.endswith((".py", *TS_TEST))
    ]
    if bad:
        raise RefusedError(
            "not a tracked test file (a .py file, or a TypeScript .test or "
            "_security_test file): " + ", ".join(bad)
        )
    site = [path for path in files if needs_built_site(path)]
    if site:
        raise RefusedError(
            "these read the built site; mb check's site_pages builds it and runs "
            "them: " + ", ".join(site)
        )


def cli_folder(area: str) -> str | None:
    """The folder's name when an area is one test folder of apps/cli."""
    name = area.removeprefix(CLI_TESTS)
    return name if name and name != area and "/" not in name else None


def security_files_in(
    release: Any, files: Sequence[str], areas: set[str] | None
) -> list[str]:
    """The security test files of the areas, by release.py's rule; None is every
    area. A test folder of apps/cli brings its own files and the few that sit
    directly in apps/cli/tests."""
    found: set[str] = release.security_files_of(files, areas)
    folders = [area for area in areas or () if cli_folder(area)]
    if folders:
        found |= {
            path
            for path in files
            if path.startswith(tuple(f"{folder}/" for folder in folders))
            or path.rpartition("/")[0] == CLI_TESTS.rstrip("/")
        }
    return sorted(found)


def check_areas(root: Path, areas: str) -> None:
    """Refuse an area release.py cannot produce, which would match no test."""
    release = load("release")
    known = {f"stack/{name}" for name in release.OWN_STACK_AREAS}
    apps = root / "apps"
    known |= {f"apps/{path.name}" for path in apps.iterdir() if path.is_dir()}
    unknown = [
        area
        for area in filter(None, areas.split(","))
        if area not in {*known, "all"}
        and not (cli_folder(area) and (root / area).is_dir())
    ]
    if unknown:
        raise RefusedError(
            f"unknown area {', '.join(unknown)}; known: all, {', '.join(sorted(known))}"
            f" and the folders of {CLI_TESTS.rstrip('/')}"
        )


def floor_files(root: Path, areas: str) -> list[str]:
    """The security test files of the areas, by release.py's rule."""
    release = load("release")
    listed = subprocess.run(
        ["git", "ls-files", *release.SECURITY_PATHSPECS],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.splitlines()
    wanted = None if areas == "all" else set(filter(None, areas.split(",")))
    return security_files_in(release, listed, wanted)


def groups(files: Sequence[str]) -> dict[tuple[str, str], list[str]]:
    """Calls to make: a pytest call for each root, a vitest call for each app.

    A root is the first two folders (stack/e2e, stack/tests, apps/cli), so two
    suites with their own conftest never share a call."""
    found: dict[tuple[str, str], list[str]] = {}
    for path in files:
        root = "/".join(path.split("/")[:2])
        if path.endswith(TS_TEST):
            found.setdefault(("vitest", root), []).append(path.removeprefix(f"{root}/"))
        elif path.endswith(".py"):
            found.setdefault(("pytest", root), []).append(path)
        else:
            raise RefusedError(f"{path} is not a test file this proof can run")
    return dict(sorted(found.items(), key=lambda item: (item[0][1], item[0][0])))


def command_of(
    kind: str, root: str, files: list[str], workers: int = WORKERS
) -> list[str]:
    if kind == "pytest":
        run = [
            "uv",
            "run",
            "--frozen",
            "pytest",
            "-v",
            "-n",
            str(workers),
            # The end-to-end tests that go on from one another share a stack, and so
            # one worker (stack/e2e/conftest.py).
            "--dist",
            "loadgroup",
            "-p",
            "no:cacheprovider",
            # Each test's time, which release_parts.py splits the next release by.
            "--durations=0",
            "--durations-min=1",
        ]
        return [*run, *files]
    return ["pnpm", "--dir", root, "exec", "vitest", "run", *files]


def run_group(
    command: list[str],
    say: Callable[[str], None],
    quiet: float = QUIET_SECONDS,
    tick: float = 1.0,
    skipped: list[str] | None = None,
) -> int:
    """Run one call, streaming its output, and speak up when it goes quiet."""
    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )
    state: dict[str, Any] = {"last": "", "at": time.monotonic(), "told": 0.0}

    def read() -> None:
        assert process.stdout
        for line in process.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            if skipped is not None and SKIPPED.search(line):
                skipped.append(line.strip())
            state["last"] = line.strip() or state["last"]
            state["at"] = time.monotonic()
            state["told"] = 0.0

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    while process.poll() is None:
        time.sleep(tick)
        silent = time.monotonic() - state["at"]
        if silent >= quiet and silent - state["told"] >= quiet:
            state["told"] = silent
            say(f"quiet for {int(silent)} s; the last line was: {state['last']}")
    reader.join()
    return int(process.returncode)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--areas", default="")
    parser.add_argument(
        "--workers",
        type=int,
        default=WORKERS,
        choices=range(1, MOST_WORKERS + 1),
        metavar="N",
        help=f"tests pytest runs at once, 1 to {MOST_WORKERS} (default {WORKERS})",
    )
    parser.add_argument("files", nargs="*")
    options = parser.parse_args(argv)
    root = Path.cwd()
    try:
        check_files(options.files, tracked_files(root))
        if options.areas:
            check_areas(root, options.areas)
        extra = floor_files(root, options.areas) if options.areas else []
        named = sorted(set(options.files))
        floor = sorted(set(extra) - set(named))
        if not named and not floor:
            raise RefusedError(
                "no test file named and no security test file in the areas"
            )
    except RefusedError as error:
        print(f"proof_tests: refused: {error}", file=sys.stderr)
        return 2

    def say(text: str) -> None:
        print(f"proof_tests: {text}", flush=True)

    say(f"{len(options.files)} named test files, {len(extra)} security test files")
    say(
        "a branch proof is not the full security floor: only the release runs "
        "every required file"
    )
    outcome = 0
    report: list[str] = []
    skipped: list[str] = []
    for part in (named, floor):
        if part and (outcome or skipped):
            say(
                f"stopped before the {len(floor)} security test files of the "
                "areas: a named test failed or was skipped"
            )
            break
        for (kind, where), files in groups(part).items():
            say(f"== {kind} {where}: {len(files)} files")
            before = len(skipped)
            started = time.monotonic()
            command = command_of(kind, where, files, options.workers)
            status = run_group(command, say, skipped=skipped)
            seconds = int(time.monotonic() - started)
            report.append(
                f"{kind} {where}: exit {status}, {len(files)} files, "
                f"{len(skipped) - before} skipped, {seconds} s"
            )
            outcome = outcome or status
    say("groups: " + "; ".join(report))
    if skipped:
        say(f"{len(skipped)} skipped; a skipped test is a failed test:")
        for line in skipped[:10]:
            say(f"  {line}")
        outcome = outcome or 1
    return outcome


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
