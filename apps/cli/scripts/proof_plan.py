#!/usr/bin/env python3
"""What a branch needs run: the test files for the diff, and the proof command.

    uv run --frozen python apps/cli/scripts/proof_plan.py [--base REF] [--sha SHA]
        [--json]

Reads git only and runs nothing. It lists the test files the diff touches (the
changed tests, the tests that import each changed Python module or TypeScript
file, the tests that name a changed script) and says which areas the diff
changes by release.py's own rule (`areas_of_paths`), because every security
test of those areas belongs in the run. A file it cannot place makes the plan
every area, never fewer. proof_tests.py adds those security tests when the
proof starts. A branch proof is not the full security floor: only the release
runs every required file, and `release.py security-runs` demands each one. The
merge gate and the release run are unchanged.

The minutes are a rule of thumb, not a measurement: the ledgers hold checks,
not files. stack/dev/test-vm.sh plan runs this script.
"""

import argparse
import fnmatch
import importlib.util
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path
from typing import Any


def load_release() -> Any:
    """release.py, the one place the areas a change needs are worked out."""
    path = Path(__file__).resolve().with_name("release.py")
    spec = importlib.util.spec_from_file_location("release", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PY_TEST = re.compile(r"(^|/)(test_[^/]*|[^/]*_test)\.py$")
TS_TEST = re.compile(r"(^|/)[^/]*(\.test|_security_test)\.tsx?$")
SECURITY = re.compile(r"_security_test\.(py|tsx?)$")
DOCKER_MARK = re.compile(r"pytest\.mark\.docker|pytestmark\s*=.*docker")
DEFAULT_MINUTES = 10
DOCKER_MINUTES = 30
WHOLE_STACK_MINUTES = 60
WIDE = 40
# Files a branch plan treats as an area of their own, not as "every area". No
# security test exercises them (test_proof_plan checks that); the release rule
# in release.py is unchanged and still reads them as every area.
OWN_BRANCH_AREAS = ("stack/dev/test-vm.sh",)
NOT_THE_FLOOR = (
    "a branch proof runs these files and the security tests of the changed "
    "areas, not the full security floor: only the release runs every required "
    "file, and release.py security-runs demands each one"
)


def git(root: Path, *arguments: str) -> str:
    return subprocess.run(
        ["git", *arguments], cwd=root, check=True, capture_output=True, text=True
    ).stdout


def changed_files(root: Path, base: str, sha: str) -> list[str]:
    anchor = git(root, "merge-base", base, sha).strip()
    names = git(root, "diff", "--name-only", "--no-renames", f"{anchor}..{sha}")
    return sorted(name for name in names.splitlines() if name)


def is_test(path: str) -> bool:
    return bool(PY_TEST.search(path) or TS_TEST.search(path))


def is_docs(path: str) -> bool:
    top = path.split("/", 1)[0]
    return top == "docs" or path.endswith(".md")


class Tree:
    """The tracked files at one commit, read once."""

    def __init__(self, root: Path, sha: str) -> None:
        self.root = root
        self.sha = sha
        listing = git(root, "ls-tree", "-r", "--name-only", sha)
        self.files = [line for line in listing.splitlines() if line]
        self.tests = [path for path in self.files if is_test(path)]
        self.text: dict[str, str] = {}

    def read(self, path: str) -> str:
        if path not in self.text:
            shown = subprocess.run(
                ["git", "show", f"{self.sha}:{path}"],
                cwd=self.root,
                capture_output=True,
                check=False,
            )
            self.text[path] = shown.stdout.decode("utf-8", errors="replace")
        return self.text[path]


def python_location(path: str) -> tuple[str, str, list[str]] | None:
    """The tests folder, the dotted module and its folder parts for X/src/pkg/a/b.py."""
    parts = path.split("/")
    if "src" not in parts or not path.endswith(".py"):
        return None
    cut = parts.index("src")
    module = parts[cut + 1 :]
    if len(module) < 2:
        return None
    module[-1] = module[-1].removesuffix(".py")
    if module[-1] == "__init__":
        module.pop()
    return "/".join([*parts[:cut], "tests"]), ".".join(module), module[1:-1]


def python_tests(tree: Tree, path: str) -> dict[str, str]:
    found: dict[str, str] = {}
    location = python_location(path)
    if location is None:
        return found
    tests, dotted, folders = location
    package, _, leaf = dotted.rpartition(".")
    if not package:
        return found
    if path.endswith("/__init__.py"):
        direct = re.compile(
            rf"(from\s+{re.escape(dotted)}\s+import|import\s+{re.escape(dotted)}(?![\w.]))"
        )
    else:
        direct = re.compile(rf"\b{re.escape(dotted)}(?![\w])")
    named = re.compile(
        rf"from\s+{re.escape(package)}\s+import\s[^\n]*\b{re.escape(leaf)}\b"
    )
    for candidate in tree.tests:
        if not candidate.startswith(f"{tests}/") or not candidate.endswith(".py"):
            continue
        text = tree.read(candidate)
        if direct.search(text) or named.search(text):
            found[candidate] = f"imports {dotted}"
    mirror = f"{tests}/{'/'.join(folders)}/" if folders else f"{tests}/"
    for candidate in tree.tests:
        beside = candidate.startswith(mirror) and "/" not in candidate[len(mirror) :]
        if beside and SECURITY.search(candidate):
            found.setdefault(candidate, f"security test beside {mirror.rstrip('/')}")
    return found


RELATIVE_IMPORT = re.compile(r"""(?:from|import)\s*\(?\s*['"](\.[^'"]*)['"]""")


def imported(test: str, text: str) -> set[str]:
    """The files a TypeScript test imports by a relative path, without extension."""
    found: set[str] = set()
    for specifier in RELATIVE_IMPORT.findall(text):
        target = posixpath.normpath(posixpath.join(posixpath.dirname(test), specifier))
        target = re.sub(r"\.(js|ts|tsx)$", "", target)
        found.add(target)
        found.add(target.removesuffix("/index"))
    return found


def typescript_tests(tree: Tree, path: str) -> dict[str, str]:
    found: dict[str, str] = {}
    if not re.search(r"\.tsx?$", path) or is_test(path):
        return found
    folder, _, name = path.rpartition("/")
    stem = re.sub(r"\.tsx?$", "", name)
    app = "/".join(path.split("/")[:2])
    for candidate in tree.tests:
        if not candidate.startswith(f"{app}/") or not TS_TEST.search(candidate):
            continue
        beside = candidate.rpartition("/")[0] == folder and re.match(
            rf"{re.escape(stem)}(\.test|_security_test)\.tsx?$",
            candidate.rpartition("/")[2],
        )
        if beside:
            found[candidate] = f"beside {path}"
        elif f"{folder}/{stem}" in imported(candidate, tree.read(candidate)):
            found[candidate] = f"imports {stem}"
    return found


def mentioning_tests(tree: Tree, path: str) -> dict[str, str]:
    """For a script or data file, the tests that name its path or file name."""
    name = path.rpartition("/")[2]
    found: dict[str, str] = {}
    if "." not in name or len(name) < 8:
        return found
    for candidate in tree.tests:
        text = tree.read(candidate)
        if path in text or name in text:
            found[candidate] = f"names {name}"
    return found


def security_files(tree: Tree, release: Any) -> list[str]:
    """Every security test file at the commit, by release.py's own pathspecs."""
    specs = release.SECURITY_PATHSPECS
    return sorted(
        path
        for path in tree.files
        if any(fnmatch.fnmatchcase(path, spec) for spec in specs)
    )


def plan(root: Path, base: str, sha: str) -> dict[str, object]:
    release = load_release()
    changed = changed_files(root, base, sha)
    tree = Tree(root, sha)
    chosen: dict[str, str] = {}
    unmapped: list[str] = []
    skipped: list[str] = []
    for path in changed:
        if path not in tree.files:
            continue
        if is_test(path):
            chosen[path] = "changed"
            continue
        if is_docs(path):
            skipped.append(path)
            continue
        found = (
            python_tests(tree, path)
            or typescript_tests(tree, path)
            or mentioning_tests(tree, path)
        )
        if not found:
            unmapped.append(path)
        for candidate, why in found.items():
            chosen.setdefault(candidate, why)
    # The areas by the release's rule, from the paths alone: a proof clone has
    # no tags. A file the rule cannot place makes every area.
    own = [path for path in changed if path in OWN_BRANCH_AREAS]
    areas = release.areas_of_paths([path for path in changed if path not in own])
    floor = sorted(release.security_files_of(security_files(tree, release), areas))
    floor = [path for path in floor if path not in chosen]
    docker = [
        path
        for path in chosen
        if path.endswith(".py") and DOCKER_MARK.search(tree.read(path))
    ]
    whole_stack = any(path.startswith(("stack/e2e/", "stack/tests/")) for path in floor)
    minutes = WHOLE_STACK_MINUTES if whole_stack else DEFAULT_MINUTES
    if docker and minutes < DOCKER_MINUTES:
        minutes = DOCKER_MINUTES
    return dict(
        sha=sha,
        base=base,
        changed=len(changed),
        files={path: chosen[path] for path in sorted(chosen)},
        areas="all" if areas is None else sorted(areas),
        own_areas=own,
        security_floor=floor,
        unmapped=unmapped,
        docs_only=len(skipped),
        needs_docker=sorted(docker),
        minutes=minutes,
        command=proof_command(sha, minutes, areas, sorted(chosen)),
    )


def proof_command(
    sha: str, minutes: int, areas: set[str] | None, files: list[str]
) -> str | None:
    if not files and areas is not None and not areas:
        return None
    start = f"stack/dev/test-vm.sh proof --minutes {minutes} --tests {sha}"
    scope = "all" if areas is None else ",".join(sorted(areas))
    given = f" --areas {scope}" if scope else ""
    return f"{start}{given} {' '.join(files)}".rstrip()


def render(result: dict[str, object]) -> str:
    files = result["files"]
    assert isinstance(files, dict)
    floor = result["security_floor"]
    assert isinstance(floor, list)
    unmapped = result["unmapped"]
    assert isinstance(unmapped, list)
    areas = result["areas"]
    assert isinstance(areas, str | list)
    sha = str(result["sha"])
    lines = [
        f"plan for {sha[:12]} against {result['base']}: "
        f"{result['changed']} files changed, {len(files)} test files for the change"
    ]
    for path, why in files.items():
        lines.append(f"  {path}  ({why})")
    own = result["own_areas"]
    assert isinstance(own, list)
    if own:
        lines.append(
            f"{', '.join(own)} is an area of its own here: its tests are named above, "
            "and it does not widen the plan to every area"
        )
    if floor:
        scope = "every area" if areas == "all" else ", ".join(areas)
        lines.append(
            f"plus {len(floor)} more security test files of the changed areas "
            f"({scope}), by release.py's rule; the proof adds them and never drops one"
        )
    if unmapped:
        lines.append("no test found for these changed files; decide what proves them:")
        lines.extend(f"  {path}" for path in unmapped)
    if result["docs_only"]:
        lines.append(f"changed docs: {result['docs_only']}, no test file needed")
    if len(files) > WIDE:
        lines.append(
            f"a wide change ({len(files)} files): split it by area, one proof each"
        )
    command = result["command"]
    if command:
        lines.append(NOT_THE_FLOOR)
        lines.append(
            f"minutes: {result['minutes']}, a rule of thumb, not a measurement"
            + (" (a chosen file needs Docker)" if result["needs_docker"] else "")
            + "; the merge gate and the release run decide the rest, and never run"
            " mb check on a server"
        )
        lines.append(str(command))
    else:
        lines.append("nothing to run on a server for this diff")
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base", default="origin/main")
    parser.add_argument("--sha", default="HEAD")
    parser.add_argument("--json", action="store_true")
    options = parser.parse_args(argv)
    root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    sha = git(root, "rev-parse", options.sha).strip()
    result = plan(root, options.base, sha)
    print(json.dumps(result, indent=2) if options.json else render(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
