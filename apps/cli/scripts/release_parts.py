#!/usr/bin/env python3
"""Split a release's Python test files into server runs of about the same length.

    uv run --frozen python apps/cli/scripts/release_parts.py VERSION \\
        [--every] [--workers N] [--minutes N] --timings FOLDER [--timings FOLDER ...]

Reads git and the result folders of earlier runs, and runs nothing. It takes the
security test files the release needs by release.py's own rule, or every Python
test file with --every, and prints one `test-vm.sh proof` command for each part,
the longest first. Start them in that order, on as many servers as there are:
each server's own queue decides how many run at once.

A file's time is what its tests took in the results given with --timings, which may
be of any earlier commit: they only decide the split, never what counts as run. A
result is not read when one of its pytest calls did not print every test's time, such
as one that was stopped, and its name is printed. A file with no time gets the middle
time of the others of its test root, and its name is printed.

The two tests that spend money on a real account are never planned: only a maintainer
runs them, by hand (docs/agents/checking.md). What is left out is printed with why.

End-to-end files that share a started stack stay in one part. Split over two, each
part would start that stack and run its chain again.

It decides nothing about a release: release.py security-runs reads the logs of
the runs and says which security test files ran.
"""

import argparse
import importlib.util
import json
import re
import runpy
import shlex
import statistics
import subprocess
import sys
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ANSI = re.compile(r"\x1b\[[0-9;]*m")
# A line of pytest's --durations, and the group xdist adds to a test's name.
TIMED = re.compile(r"^\s*([\d.]+)s (call|setup|teardown)\s+(\S+?\.py)::(.+?)\s*$", re.M)
GROUP = re.compile(r"@[\w.:-]+$")
PASSED = re.compile(
    r"^\[gw\d+\]\s+(?:\[\s*\d+%\]\s+)?PASSED (\S+?\.py)::(.+?)\s*$", re.M
)
# The start of each pytest call. proof_tests.py makes one for each test root, one after
# another. A run put together by hand may make them side by side, their lines mixed.
CALL = re.compile(r"^=+ test session starts =+", re.M)
# Printed at the end of a call, over the time of every test, not only the slowest few.
ALL_TIMED = re.compile(r"^=+ slowest durations =+", re.M)
PAID = {
    "stack/e2e_real/test_build_and_copy.py",
    "stack/e2e_real/test_real_account.py",
}
# A test that --durations does not list took less than the second it starts at.
QUICK_MINUTES = 0.5 / 60
# Two started stacks at once are what the memory of one slot holds.
STACKS_AT_ONCE = 2
# A test-vm.sh proof ends after an hour, so a part is planned well within it.
MOST_MINUTES = 60
# An estimate this close to it may be stopped.
TIGHT_MINUTES = 50
# What a proof spends before its first test: the clone and the environment.
START_MINUTES = 2


def load(name: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@dataclass(frozen=True)
class Timing:
    """The minutes of one file: all its tests together, and the longest that must run
    one after another: a test, or the tests of one xdist group."""

    total: float
    longest: float


def timings(folders: Iterable[Path]) -> tuple[dict[str, Timing], list[str]]:
    """Each file's time in earlier results, and the results that do not say every one. A
    step seen twice counts once, slowest."""
    steps: dict[str, dict[tuple[str, str], float]] = defaultdict(dict)
    unread: list[str] = []
    for folder in folders:
        text = ANSI.sub("", (folder / "log.txt").read_text(errors="replace"))
        ended = len(ALL_TIMED.findall(text))
        if ended == 0 or ended < len(CALL.findall(text)):
            unread.append(str(folder))
            continue
        for path, test in PASSED.findall(text):
            steps[path].setdefault((test, "quick"), QUICK_MINUTES)
        for seconds, kind, path, test in TIMED.findall(text):
            step = (test, kind)
            steps[path][step] = max(float(seconds) / 60, steps[path].get(step, 0.0))
    found: dict[str, Timing] = {}
    for path, taken in steps.items():
        in_turn: dict[str, float] = defaultdict(float)
        for (test, _), minutes in taken.items():
            group = GROUP.search(test)
            in_turn[group[0] if group else test] += minutes
        found[path] = Timing(sum(in_turn.values()), max(in_turn.values()))
    return found, unread


def test_root(path: str) -> str:
    return "/".join(path.split("/")[:2])


def guesses(known: dict[str, Timing]) -> dict[str, Timing]:
    """The middle time of each test root, and of all under the name ""."""
    totals: dict[str, list[float]] = defaultdict(list)
    for path, timing in known.items():
        totals[test_root(path)].append(timing.total)
        totals[""].append(timing.total)
    middles = {name: statistics.median(each) for name, each in totals.items()}
    return {"": Timing(1.0, 1.0)} | {n: Timing(m, m) for n, m in middles.items()}


def shared_stacks(root: Path) -> list[set[str]]:
    """The end-to-end files that share one stack, from stack/e2e/e2e_selection.py."""
    selection = runpy.run_path(str(root / "stack/e2e/e2e_selection.py"))
    return [
        {f"stack/e2e/{module}.py" for module in modules}
        for modules in selection["SHARED_STACKS"]
    ]


@dataclass
class Part:
    root: str
    files: list[str]
    total: float
    longest: float

    def minutes(self, workers: int) -> float:
        """How long it takes at least: no part ends before its longest test does."""
        spread = self.workers(workers)
        return START_MINUTES + max(self.total / spread, self.longest)

    def workers(self, most: int) -> int:
        return min(most, STACKS_AT_ONCE) if self.root == "stack/e2e" else most


def split(
    files: Sequence[str],
    known: dict[str, Timing],
    together: Sequence[set[str]],
    *,
    workers: int,
    minutes: int,
) -> list[Part]:
    """Parts of one test root each, filled longest file first."""
    guessed = guesses(known)
    left = set(files)
    units: list[Part] = []
    for wanted in [*together, *({path} for path in sorted(files))]:
        names = sorted(wanted & left)
        if not names:
            continue
        left -= set(names)
        middle = guessed.get(test_root(names[0]), guessed[""])
        each = [known.get(path, middle) for path in names]
        total = sum(timing.total for timing in each)
        # One stack serves them, so they run one after another.
        longest = total if len(names) > 1 else each[0].longest
        units.append(Part(test_root(names[0]), names, total, longest))
    parts: list[Part] = []
    for unit in sorted(units, key=lambda unit: (-unit.total, unit.files)):
        room = [
            part
            for part in parts
            if part.root == unit.root
            and Part(
                part.root,
                [],
                part.total + unit.total,
                max(part.longest, unit.longest),
            ).minutes(workers)
            <= minutes
        ]
        if not room:
            parts.append(Part(unit.root, [*unit.files], unit.total, unit.longest))
            continue
        part = min(room, key=lambda part: part.total)
        part.files += unit.files
        part.total += unit.total
        part.longest = max(part.longest, unit.longest)
    return sorted(parts, key=lambda part: (-part.minutes(workers), part.files))


def python_files(
    root: Path, version: str, every: bool
) -> tuple[list[str], dict[str, str]]:
    """The files to run: what release.py requires, or all that pytest names. And the
    files left out, each with why."""
    release = load("release")
    specs = release.PYTEST_PATHSPECS if every else release.SECURITY_PATHSPECS
    listed = release.execute(["git", "ls-files", *specs], root).splitlines()
    if not every:
        areas = release.changed_areas(root, version, release.execute)
        listed = [
            *(release.security_files_of(listed, areas) | {release.ALWAYS_RUN}),
        ]
    needs_site = load("proof_tests").needs_built_site
    left_out: dict[str, str] = {}
    files = sorted(path for path in listed if path.endswith(".py"))
    for path in files:
        if path in PAID:
            left_out[path] = "it spends money: a maintainer runs it by hand"
        elif needs_site(path):
            left_out[path] = "it reads the built site, which no proof builds"
        elif not path.endswith("_security_test.py") and not (
            release.TEST_DEFINITION.search((root / path).read_text())
        ):
            left_out[path] = "it defines no test"
    return [path for path in files if path not in left_out], left_out


def report(
    parts: Sequence[Part],
    known: dict[str, Timing],
    *,
    sha: str,
    workers: int,
    left_out: dict[str, str],
    unread: Sequence[str],
) -> dict[str, object]:
    planned = []
    for part in parts:
        used = part.workers(workers)
        limit = min(MOST_MINUTES, round(part.minutes(workers) * 1.5) + 10)
        planned.append(
            dict(
                minutes=round(part.minutes(workers)),
                files=len(part.files),
                command=f"stack/dev/test-vm.sh proof --minutes {limit} --tests {sha} "
                f"--workers {used} {shlex.join(sorted(part.files))}",
            )
        )
    files = [path for part in parts for path in part.files]
    return dict(
        ok=True,
        sha=sha,
        parts=planned,
        files=len(files),
        test_minutes=round(sum(part.total for part in parts)),
        longest_part_minutes=round(max((p.minutes(workers) for p in parts), default=0)),
        # Their proof may be stopped before it ends.
        may_not_fit=[
            sorted(part.files)
            for part in parts
            if part.minutes(workers) >= TIGHT_MINUTES
        ],
        without_a_time=sorted(path for path in files if path not in known),
        results_without_times=list(unread),
        left_out=left_out,
    )


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("version")
    parser.add_argument("--every", action="store_true")
    parser.add_argument("--workers", type=int, default=4, choices=range(1, 17))
    parser.add_argument(
        "--minutes", type=int, default=30, choices=range(5, 41), metavar="5..40"
    )
    parser.add_argument("--timings", type=Path, action="append", default=[])
    options = parser.parse_args(argv)
    root = HERE.parents[2]
    head = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=root, check=True, capture_output=True
    )
    known, unread = timings(options.timings)
    files, left_out = python_files(root, options.version, options.every)
    parts = split(
        files,
        known,
        shared_stacks(root),
        workers=options.workers,
        minutes=options.minutes,
    )
    sha = head.stdout.decode().strip()
    said = report(
        parts,
        known,
        sha=sha,
        workers=options.workers,
        left_out=left_out,
        unread=unread,
    )
    print(json.dumps(said, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
