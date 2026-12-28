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
file no result names gets the middle time of the others, and its name is printed.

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
# A test that --durations does not list took less than the second it starts at.
QUICK_MINUTES = 0.5 / 60
# Two started stacks at once are what the memory of one slot holds.
STACKS_AT_ONCE = 2
# A test-vm.sh proof ends after an hour, so a part is planned well within it.
MOST_MINUTES = 60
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


def timings(folders: Iterable[Path]) -> dict[str, Timing]:
    """Each file's time in earlier results. A step seen twice counts once, slowest."""
    steps: dict[str, dict[tuple[str, str], float]] = defaultdict(dict)
    for folder in folders:
        text = ANSI.sub("", (folder / "log.txt").read_text(errors="replace"))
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
    return found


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
    middle = statistics.median(t.total for t in known.values()) if known else 1.0
    guess = Timing(middle, middle)
    left = set(files)
    units: list[Part] = []
    for wanted in [*together, *({path} for path in sorted(files))]:
        names = sorted(wanted & left)
        if not names:
            continue
        left -= set(names)
        each = [known.get(path, guess) for path in names]
        total = sum(timing.total for timing in each)
        # One stack serves them, so they run one after another.
        longest = total if len(names) > 1 else each[0].longest
        units.append(Part("/".join(names[0].split("/")[:2]), names, total, longest))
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


def python_files(root: Path, version: str, every: bool) -> list[str]:
    """The files to run: what release.py requires, or all that pytest names."""
    release = load("release")
    specs = release.PYTEST_PATHSPECS if every else release.SECURITY_PATHSPECS
    listed = release.execute(["git", "ls-files", *specs], root).splitlines()
    if not every:
        areas = release.changed_areas(root, version, release.execute)
        listed = [
            *(release.security_files_of(listed, areas) | {release.ALWAYS_RUN}),
        ]
    needs_site = load("proof_tests").needs_built_site
    return sorted(
        path
        for path in listed
        if path.endswith(".py")
        and not needs_site(path)
        and release.TEST_DEFINITION.search((root / path).read_text())
    )


def report(
    parts: Sequence[Part], known: dict[str, Timing], *, sha: str, workers: int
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
        without_a_time=sorted(path for path in files if path not in known),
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
    known = timings(options.timings)
    parts = split(
        python_files(root, options.version, options.every),
        known,
        shared_stacks(root),
        workers=options.workers,
        minutes=options.minutes,
    )
    sha = head.stdout.decode().strip()
    print(json.dumps(report(parts, known, sha=sha, workers=options.workers), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
