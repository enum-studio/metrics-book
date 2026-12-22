#!/usr/bin/env python3
"""What a branch needs run: the test files for the diff, and the proof command.

    uv run --frozen python apps/cli/scripts/proof_plan.py [--base REF]

Reads git only and runs nothing. It lists the test files the diff touches (the
changed tests, the tests that import each changed Python module or TypeScript
file, the tests that name a changed script) and says which areas the diff
changes by release.py's own rule (`areas_of_paths`), because the security tests
of those areas belong in the run. A file it cannot place makes the plan every
area, never fewer. The security tests of apps/cli take hours, so there the plan
names the test folders the diff touches (`cli_folders`) and says how many files
it leaves to the release. proof_tests.py adds those security tests when the proof
starts. A branch proof is not the full security floor: only the release
runs every required file, and `release.py security-runs` demands each one. The
merge gate and the release run are unchanged.

The minutes are a rule of thumb, not a measurement: the ledgers hold checks,
not files. stack/dev/test-vm.sh plan runs this script.
"""

import argparse
import fnmatch
import importlib.util
import posixpath
import re
import shlex
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any


def load(name: str) -> Any:
    """A script beside this one: release.py works out the areas a change needs,
    proof_tests.py says which files a proof can run."""
    path = Path(__file__).resolve().with_name(f"{name}.py")
    spec = importlib.util.spec_from_file_location(name, path)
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


def is_markdown(path: str) -> bool:
    return path.endswith(".md")


class Tree:
    """The tracked files at one commit, read once."""

    def __init__(self, root: Path, sha: str) -> None:
        self.root = root
        self.sha = sha
        listing = git(root, "ls-tree", "-r", "--name-only", sha)
        self.files = [line for line in listing.splitlines() if line]
        self.tests = [path for path in self.files if is_test(path)]
        self.names = Counter(path.rpartition("/")[2] for path in self.files)
        self.text: dict[str, str] = {}
        self.security: list[str] | None = None

    def read(self, path: str) -> str:
        if not self.text:
            self.text = self.read_tests()
        if path not in self.text:
            shown = subprocess.run(
                ["git", "show", f"{self.sha}:{path}"],
                cwd=self.root,
                capture_output=True,
                check=False,
            )
            self.text[path] = shown.stdout.decode("utf-8", errors="replace")
        return self.text[path]

    def read_tests(self) -> dict[str, str]:
        """Every test file's text, from one git process."""
        request = "".join(f"{self.sha}:{path}\n" for path in self.tests)
        answer = subprocess.run(
            ["git", "cat-file", "--batch"],
            cwd=self.root,
            input=request.encode(),
            capture_output=True,
            check=True,
        ).stdout
        found: dict[str, str] = {}
        at = 0
        for path in self.tests:
            end = answer.index(b"\n", at)
            header = answer[at:end].split()
            at = end + 1
            if len(header) == 3 and header[1] == b"blob":
                size = int(header[2])
                found[path] = answer[at : at + size].decode("utf-8", errors="replace")
                at += size + 1
        return found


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
    # One line, or a parenthesised list over several: from pkg import (a, b).
    named = re.compile(
        rf"from\s+{re.escape(package)}\s+import\s*(?:\([^)]*|[^\n(]*)\b{re.escape(leaf)}\b"
    )
    for candidate in tree.tests:
        if not candidate.endswith(".py"):
            continue
        text = tree.read(candidate)
        # Both forms name the module's last part, so a test without it is out.
        if leaf not in text:
            continue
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


def mentioning_tests(tree: Tree, path: str, by_name: bool = True) -> dict[str, str]:
    """For a script, data or Markdown file, the tests that name its path, or its
    file name when by_name is set and the name is distinctive.

    Many Markdown files share a name (AGENTS.md, README.md), and tests write files
    of that name into projects of their own. For those, a test counts when it
    names this file's path or looks for the name everywhere ("*/AGENTS.md")."""
    name = path.rpartition("/")[2]
    named = [path]
    if is_markdown(path) and tree.names[name] > 1:
        named = [f"*/{name}", f'ROOT / "{name}"' if path == name else path]
    elif by_name and "." in name and len(name) >= 8:
        named.append(name)
    found: dict[str, str] = {}
    for candidate in tree.tests:
        text = tree.read(candidate)
        if any(form in text for form in named):
            found[candidate] = f"names {name}"
    return found


def conftest_tests(tree: Tree, path: str) -> dict[str, str]:
    """A conftest.py reaches every test under its folder."""
    folder = path.rpartition("/")[0]
    return {
        candidate: f"under {folder}/conftest.py"
        for candidate in tree.tests
        if candidate.startswith(f"{folder}/" if folder else "")
    }


def security_files(tree: Tree, release: Any) -> list[str]:
    """Every security test file at the commit, by release.py's own pathspecs."""
    if tree.security is None:
        tree.security = found_security(tree, release)
    return tree.security


def found_security(tree: Tree, release: Any) -> list[str]:
    specs = release.SECURITY_PATHSPECS
    return sorted(
        path
        for path in tree.files
        if any(fnmatch.fnmatchcase(path, spec) for spec in specs)
    )


CLI_SOURCE = "apps/cli/src/metrics_book/"
CLI_SCRIPTS = "apps/cli/scripts/"
CLI_TESTS = "apps/cli/tests/"
# Source folders of data that code reads at run time, not by import.
CLI_DATA = ("assets", "schemas")
# A module this many apps/cli test files import directly is read all over the
# app. A test that reaches a module through another module is not seen, which is
# one more reason the limit is low.
SHARED_MODULE = 25


def cli_folders(
    tree: Tree, release: Any, changed: list[str], reached: dict[str, dict[str, str]]
) -> set[str] | None:
    """The test folders of apps/cli that the diff touches; None is all of them.

    Only three kinds of file narrow the plan, and only on what apps/cli's own
    tests show. A file under tests/<folder>/ touches that folder. A Python
    module under src/metrics_book/<package>/ that an apps/cli test imports
    touches the test folders named after its package or its own name:
    checks/lint.py touches tests/checks, commands/init.py touches tests/init. A
    script under scripts/ runs by its path, so it touches the folders of the
    apps/cli tests that name it. A security test in another folder that imports
    or names a changed file is planned by that rule.

    Anything else plans all of them, because nothing shows who reads it: a file
    no apps/cli test reaches, a module no apps/cli test imports (a test that
    names only its file name may mean another file of that name), a module
    whose package and name no test folder carries (commands/query.py), a file
    outside apps/cli that the release counts as apps/cli (templates/,
    examples/, secrets/), a data file of the source, a module directly in
    src/metrics_book, a package's __init__.py, a module SHARED_MODULE test
    files import, a helper
    directly in tests/ and a file that sets up the whole app (its
    pyproject.toml). A test that imports a package and reaches the module as an
    attribute (import metrics_book, then metrics_book.checks.lint.run, is seen;
    from metrics_book import checks, then checks.lint.run, is not) is not counted,
    so its folder is planned only when the module's own names match. Markdown at
    the top of apps/cli (README.md, the PyPI
    readme) plans nothing here: its own tests are named above."""
    known = {
        path.split("/")[3]
        for path in tree.files
        if path.startswith(CLI_TESTS) and path.count("/") > 3
    }
    touched: set[str] = set()
    for path in changed:
        if release.area_of(path) != {"apps/cli"}:
            continue
        if path.count("/") == 2 and is_markdown(path):
            # apps/cli/README.md, the PyPI readme: no module reads it.
            continue
        found = {
            test: why
            for test, why in reached.get(path, {}).items()
            if test.startswith(CLI_TESTS)
        }
        if not found:
            return None
        if path.startswith(CLI_TESTS):
            parts = path.removeprefix(CLI_TESTS).split("/")
            if len(parts) == 1:
                if not is_test(path):
                    return None
                continue
            touched.add(parts[0])
            continue
        if path.startswith(CLI_SCRIPTS) and path.count("/") == 3:
            folders = {
                test.removeprefix(CLI_TESTS).split("/")[0]
                for test in found
                if test.startswith(CLI_TESTS) and test.count("/") > 3
            }
            if not folders:
                return None
            touched |= folders
            continue
        parts = path.removeprefix(CLI_SOURCE).split("/")
        if (
            not path.startswith(CLI_SOURCE)
            or len(parts) == 1
            or parts[0] in CLI_DATA
            # Data, read at run time. The importer rule below would send it
            # to all as well, as only Python is imported; this says why.
            or not path.endswith(".py")
        ):
            return None
        if parts[-1] == "__init__.py":
            # Every import of a module in the package runs it first.
            return None
        importers = [why for why in found.values() if why.startswith("imports")]
        if not importers or len(importers) >= SHARED_MODULE:
            return None
        names = known & {parts[0], parts[-1].removesuffix(".py")}
        if not names:
            return None
        touched |= names
    return {f"{CLI_TESTS}{name}" for name in touched}


def select(
    tree: Tree, release: Any, proof_tests: Any, changed: list[str]
) -> dict[str, Any]:
    """The tests and areas for a list of changed files; plan() reports them."""
    needs_built_site = proof_tests.needs_built_site
    chosen: dict[str, str] = {}
    unmapped: list[str] = []
    reached: dict[str, dict[str, str]] = {}
    skipped: list[str] = []
    deleted_tests: list[str] = []
    for path in changed:
        exists = path in tree.files
        if is_test(path):
            reached[path] = {path: "changed"}
            if exists:
                chosen[path] = "changed"
            else:
                deleted_tests.append(path)
            continue
        if path.endswith("conftest.py") and exists:
            found = conftest_tests(tree, path)
        elif is_markdown(path):
            # Shipped Markdown has tests; a doc under docs/ only when one names it.
            found = mentioning_tests(tree, path, by_name=not path.startswith("docs/"))
            if not found:
                skipped.append(path)
                continue
        else:
            found = (
                python_tests(tree, path)
                or typescript_tests(tree, path)
                or mentioning_tests(tree, path)
            )
        reached[path] = found
        if not found:
            unmapped.append(path if exists else f"{path} (deleted or renamed away)")
        for candidate, why in found.items():
            chosen.setdefault(candidate, why)
    site = [path for path in chosen if needs_built_site(path)]
    for path in site:
        del chosen[path]
    # The areas by the release's rule, from the paths alone: a proof clone has
    # no tags. A file the rule cannot place makes every area. The release also
    # adds the whole stack's areas for a change in an app or the stack; a branch
    # plan names them as an option instead.
    own = [path for path in changed if path in OWN_BRANCH_AREAS]
    others = [path for path in changed if path not in own]
    areas = release.areas_of_paths(others, whole_stack=False)
    release_areas = release.areas_of_paths(others)
    optional = [] if areas is None else sorted(release_areas - areas)
    security = security_files(tree, release)
    whole = set(proof_tests.security_files_in(release, security, areas))
    if areas is not None and "apps/cli" in areas:
        folders = cli_folders(tree, release, others, reached)
        if folders is not None:
            areas = areas - {"apps/cli"} | folders
    floor = proof_tests.security_files_in(release, security, areas)
    left = sorted(whole - set(floor) - set(chosen))
    floor = [path for path in floor if path not in chosen]
    return dict(
        chosen=chosen,
        unmapped=unmapped,
        skipped=skipped,
        deleted_tests=deleted_tests,
        site=site,
        own=own,
        areas=areas,
        optional=optional,
        floor=floor,
        left=left,
    )


def plan(root: Path, base: str, sha: str) -> dict[str, object]:
    release = load("release")
    proof_tests = load("proof_tests")
    changed = changed_files(root, base, sha)
    tree = Tree(root, sha)
    picked = select(tree, release, proof_tests, changed)
    chosen: dict[str, str] = picked["chosen"]
    areas: set[str] | None = picked["areas"]
    floor: list[str] = picked["floor"]
    docker = [
        path
        for path in chosen
        if path.endswith(".py") and DOCKER_MARK.search(tree.read(path))
    ]
    whole_stack = any(
        path.startswith(("stack/e2e/", "stack/tests/")) for path in [*floor, *chosen]
    )
    minutes = WHOLE_STACK_MINUTES if whole_stack else DEFAULT_MINUTES
    if docker and minutes < DOCKER_MINUTES:
        minutes = DOCKER_MINUTES
    return dict(
        sha=sha,
        base=base,
        changed=len(changed),
        files={path: chosen[path] for path in sorted(chosen)},
        areas="all" if areas is None else sorted(areas),
        own_areas=picked["own"],
        optional_areas=picked["optional"],
        deleted_tests=picked["deleted_tests"],
        uncommitted=len(git(root, "status", "--porcelain").splitlines()),
        security_floor=floor,
        left_to_release=len(picked["left"]),
        left_to_release_files=picked["left"],
        unmapped=picked["unmapped"],
        site_tests=sorted(picked["site"]),
        docs_only=len(picked["skipped"]),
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
    return f"{start}{given} {' '.join(map(shlex.quote, files))}".rstrip()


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
            f"({scope}); the proof adds them and never drops one"
        )
    if result["left_to_release"]:
        lines.append(
            f"{result['left_to_release']} security test files of apps/cli are in "
            "folders this diff does not touch, and neither import nor name what it "
            "changes: only the release runs them. Give --areas apps/cli to run them "
            "all, which takes hours:"
        )
        left = result["left_to_release_files"]
        assert isinstance(left, list)
        lines.extend(f"  {path}" for path in left)
    if unmapped:
        lines.append("no test found for these changed files; decide what proves them:")
        lines.extend(f"  {path}" for path in unmapped)
    site = result["site_tests"]
    assert isinstance(site, list)
    if site:
        lines.append(
            "these read the built site, so a proof cannot run them; mb check's "
            f"site_pages builds it and runs them: {', '.join(site)}"
        )
    optional = result["optional_areas"]
    assert isinstance(optional, list)
    if optional:
        lines.append(
            f"the release also runs the security tests of {', '.join(optional)} "
            "for a change here; add them to --areas (and give --minutes 60) when "
            "your change reaches across the stack"
        )
    deleted = result["deleted_tests"]
    assert isinstance(deleted, list)
    if deleted:
        lines.append(f"deleted test files, nothing to run: {', '.join(deleted)}")
    if result["uncommitted"]:
        lines.append(
            f"{result['uncommitted']} uncommitted files are not in this plan: "
            "commit first"
        )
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
    options = parser.parse_args(argv)
    root = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    sha = git(root, "rev-parse", "HEAD").strip()
    print(render(plan(root, options.base, sha)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
