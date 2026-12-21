#!/usr/bin/env python3
"""Run the test files a proof names, in the calls each needs, and say what ran.

    uv run --frozen python apps/cli/scripts/proof_tests.py \\
        [--areas apps/cli,stack/e2e | all] FILE...

stack/dev/test-vm.sh proof --tests starts this in the clone. It adds the
security test files of the areas it is given by release.py's own rule, and
never leaves one out. It then runs the files in groups, one call each, because
some groups cannot share one pytest call: stack/e2e's conftest stops a call
that also collects stack/tests. Output is streamed with pytest's -v, so the log
names every test as it starts; when a group is quiet for MB_PROOF_QUIET_SECONDS
(180) it says so, with the last line, long before the proof's time limit.

It decides nothing about a release: release.py security-runs reads the logs
and says which security test files ran.
"""

import argparse
import importlib.util
import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
QUIET_SECONDS = int(os.environ.get("MB_PROOF_QUIET_SECONDS", "180"))
TS_TEST = (".test.ts", ".test.tsx", "_security_test.ts", "_security_test.tsx")


def load(name: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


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
    return sorted(release.security_files_of(listed, wanted))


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
    return dict(sorted(found.items(), key=lambda item: (item[0][1], item[0][0])))


def command_of(kind: str, root: str, files: list[str]) -> list[str]:
    if kind == "pytest":
        run = ["uv", "run", "--frozen", "pytest", "-v", "-p", "no:cacheprovider"]
        return [*run, *files]
    return ["pnpm", "--dir", root, "exec", "vitest", "run", *files]


def run_group(
    command: list[str],
    say: Callable[[str], None],
    quiet: float = QUIET_SECONDS,
    tick: float = 1.0,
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
    parser.add_argument("files", nargs="*")
    options = parser.parse_args(argv)
    root = Path.cwd()
    extra = floor_files(root, options.areas) if options.areas else []
    wanted = sorted({*options.files, *extra})
    if not wanted:
        print("proof_tests: no test file named and no area given", file=sys.stderr)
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
    for (kind, where), files in groups(wanted).items():
        say(f"== {kind} {where}: {len(files)} files")
        started = time.monotonic()
        status = run_group(command_of(kind, where, files), say)
        seconds = int(time.monotonic() - started)
        report.append(f"{kind} {where}: exit {status}, {len(files)} files, {seconds} s")
        outcome = outcome or status
    say("groups: " + "; ".join(report))
    return outcome


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
