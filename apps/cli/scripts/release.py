"""Prepare on a branch, merge it, run verify and the targeted VM proofs, then tag.

verify checks the version sources; --heavy adds the full suites, on request.

security-runs reads the result folders of those proofs and refuses while a
security test file the release needs has not run whole and green. pytest-runs
reads the same folders and names every Python test file, security or not, that
pytest finds and no run passed whole. It refuses nothing: a release does not need
them all.

checks-run is a step before tagging: it asks GitHub whether the release check
set (release-checks.yml: lint, types and the fast suites) has a green newest run
on this commit, so a lint or type error costs a minute before the tag and not a
lost version after it. Nothing in release.yml calls it.

Add docs-entry in a later pull request after the release exists.
"""

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tarfile
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from datetime import date as calendar_date
from pathlib import Path
from typing import NoReturn, Protocol, TypedDict

import yaml

from metrics_book.checks.e2e_proofs import release_proof_environment
from metrics_book.output.codes import RELEASE_IO_FAILED, RELEASE_TOOL_FAILED

VERSION_INVALID = "release.version_invalid"
VERSION_MISMATCH = "release.version_mismatch"
NO_UNRELEASED_ENTRY = "release.no_unreleased_entry"
CHANGELOG_MISSING = "release.changelog_missing"
NOT_ON_MAIN = "release.not_on_main"
FORMAT_NEEDS_MAJOR = "release.format_needs_major"
FORMAT_NEEDS_MIGRATION = "release.format_needs_migration"
PROMISE_NEEDS_MAJOR = "release.promise_needs_major"
DOCS_BUILD_MISSING = "release.docs_build_missing"
DUPLICATE_DOCS_ENTRY = "release.duplicate_docs_entry"
SECURITY_RUNS_MISSING = "release.security_runs_missing"
NO_PREVIOUS_TAG = "release.no_previous_tag"
CHECKS_NOT_GREEN = "release.checks_not_green"
# Run before every release, whatever changed (docs/decisions/release.md).
ALWAYS_RUN = "stack/runner/tests/jobs/incremental_chain_security_test.py"
# These prove the whole stack, so a change to any part of it needs them.
WHOLE_STACK = {"stack/e2e", "stack/tests"}
# The folders of stack/ whose own security tests guard them. Tests of other areas
# guard the rest (database roles, Cerbos settings, the shared test setup).
OWN_STACK_AREAS = {"runner", "monitoring", "e2e", "tests"}
FULL_SHA = re.compile(r"[0-9a-f]{40}")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
# The names pytest collects by default: they give the areas to ask it about, and
# the files it left out.
PYTEST_PATHSPECS = ("*_test.py", "*/test_*.py")
TEST_DEFINITION = re.compile(r"^ *(async )?def test_", re.MULTILINE)
# Test sources only: a Vitest snapshot sits beside them under the same stem.
SECURITY_PATHSPECS = tuple(f"*_security_test*.{end}" for end in ("py", "ts", "tsx"))
# The files a version bump rewrites (prepare and its commands).
BUMPED = ("uv.lock", "apps/api/openapi.json")
BUMPED_NAMES = ("jobs_constraints.txt",)
OUTCOME = r"(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)"
# Any Python file: the list of files a count asks about decides which it reads.
PYTEST_ID = r"(\S+?\.py)::(.+?)"
# A result line under xdist, without it, and in the short summary.
XDIST_LINE = re.compile(rf"^\[gw\d+\]\s+(?:\[\s*\d+%\]\s+)?{OUTCOME} {PYTEST_ID}\s*$")
PLAIN_LINE = re.compile(rf"^{PYTEST_ID} {OUTCOME}(?:\s+\(.*\))?(?:\s+\[\s*\d+%\])?\s*$")
BROKEN_LINE = re.compile(r"^(?:FAILED|ERROR|SKIPPED \[\d+\]) (\S+?\.py)(?::|\s|$)")
# The xdist group pytest appends to a test id; a parameter's own "@" ends in "]".
GROUP = re.compile(r"@[\w.\-]+$")
VITEST_FILE = r"(\S+_security_test\S*?\.tsx?)"
# Vitest's marks: passed, failed, skipped and a failed test.
VITEST_PASSED = "\u2713"
VITEST_LINE = re.compile(
    rf"^\s*([\u2713\u276f\u2193\u00d7])\s.*?{VITEST_FILE} \((\d+) tests?([^)]*)\)"
)
VITEST_FAIL = re.compile(rf'(?:^\s*FAIL\s.*?|originated in "?){VITEST_FILE}')
CHANGELOG = "apps/docs/src/content/docs/changelog.md"
FORMAT_FILE = "apps/cli/src/metrics_book/project/__init__.py"
MIGRATIONS = "apps/cli/src/metrics_book/upgrade/migrations.py"
PROMISE_FILE = "packages/kit/promise.yml"
DOCS_VERSIONS = "apps/site/docs-versions.json"
# The changelog links the docs by path; the GitHub release needs the full address.
DOCS_URL = "https://metricsbook.io/docs/"
REPOSITORY_URL = "https://github.com/enum-studio/metrics-book"
# A line that starts its own block; any other line continues the one above.
BLOCK_START = re.compile(r"(#{1,6} |[-*+] |\d+\. |\||>|```)")
VERSION_SOURCES = {
    "apps/cli/pyproject.toml": r'^version = "([^"]+)"',
    "apps/cli/src/metrics_book/__init__.py": r'^__version__ = "([^"]+)"',
    "stack/runner/pyproject.toml": r'^version = "([^"]+)"',
    "apps/api/package.json": r'"version":\s*"([^"]+)"',
    # Published to npm at the release's version (docs/decisions/release.md).
    "packages/app/package.json": r'"version":\s*"([^"]+)"',
    "packages/client/package.json": r'"version":\s*"([^"]+)"',
    "packages/tokens/package.json": r'"version":\s*"([^"]+)"',
    "examples/ecommerce/stack.yml": r"^core: ([^\s]+)",
}
PREPARE_COMMANDS = [
    ["pnpm", "--filter", "@metrics-book/api", "openapi"],
    ["pnpm", "--filter", "@metrics-book/client", "gen:api"],
    ["uv", "lock"],
    ["uv", "run", "python", "apps/cli/scripts/sync_assets.py"],
    ["uv", "run", "python", "apps/cli/scripts/sync_pypi_readme.py"],
]


class PullRequest(TypedDict):
    number: int
    title: str
    url: str
    mergedAt: str


class Runner(Protocol):
    def __call__(
        self,
        argv: list[str],
        cwd: Path,
        *,
        env: Mapping[str, str] | None = None,
        stream: bool = False,
    ) -> str: ...


RULES = {
    RELEASE_TOOL_FAILED: (
        "Release tools must exit 0.",
        "Fix the tool failure and rerun the release command.",
    ),
    RELEASE_IO_FAILED: (
        "Release files must be readable and writable.",
        "Fix the file path or permissions and rerun the release command.",
    ),
    VERSION_INVALID: ("Use a numeric semantic version.", "Use 1.2.3 or tag v1.2.3."),
    VERSION_MISMATCH: ("Versions must match the tag.", "Run prepare and merge it."),
    NO_UNRELEASED_ENTRY: ("An Unreleased heading is required.", "Add ## Unreleased."),
    CHANGELOG_MISSING: ("The release needs an entry.", "Run prepare and merge it."),
    NOT_ON_MAIN: ("The commit must be on main.", "Tag a merge commit on main."),
    FORMAT_NEEDS_MAJOR: (
        "A format change needs a major bump, or a minor one below 1.0.",
        "Increase the major, or below 1.0 the minor.",
    ),
    FORMAT_NEEDS_MIGRATION: ("A format change needs a migration.", "Add from_format."),
    PROMISE_NEEDS_MAJOR: (
        "A name app.css promises goes only with a major bump, or a minor one below "
        "1.0.",
        "Keep the names in value, or increase the major, or below 1.0 the minor.",
    ),
    DOCS_BUILD_MISSING: ("Docs build or manifest is missing.", "Build or restore it."),
    DUPLICATE_DOCS_ENTRY: ("Each docs version is listed once.", "Use a new version."),
    SECURITY_RUNS_MISSING: (
        "Every test of every security file of a changed area passes on the release "
        "commit, or on a commit with exactly the same files that was not made after "
        "it.",
        "Run the files in value.required with pytest -v or Vitest on this commit, "
        "and pass each result folder as --results. Fetch a commit that "
        "value.ignored_results calls unknown here.",
    ),
    NO_PREVIOUS_TAG: ("A release has a previous tag.", "Fetch the tags."),
    CHECKS_NOT_GREEN: (
        "The release check set passes on the commit to be tagged before the tag "
        "is pushed.",
        "Run release-checks on this commit (Actions, release-checks, Run workflow, "
        "on main when HEAD is its tip, or gh workflow run release-checks.yml), wait "
        "for green, then rerun checks-run. A run of another commit does not count.",
    ),
}


class RefusedError(Exception):
    def __init__(self, code: str, field: str, value: object):
        rule, suggestion = RULES[code]
        if code == FORMAT_NEEDS_MIGRATION:
            suggestion = f"Add a tested migration with from_format={value}."
        self.result = dict(
            ok=False,
            code=code,
            field=field,
            value=value,
            rule=rule,
            suggestion=suggestion,
        )
        super().__init__(rule)


def valid(version: str, tag: bool = False) -> None:
    if not re.fullmatch(r"v\d+\.\d+\.\d+" if tag else r"\d+\.\d+\.\d+", version):
        raise RefusedError(VERSION_INVALID, "tag" if tag else "version", version)


def success(
    command: str, version: str, changed: list[str], **values: object
) -> dict[str, object]:
    return dict(ok=True, command=command, version=version, changed=changed, **values)


def read_version(root: Path, path: str) -> str:
    match = re.search(VERSION_SOURCES[path], (root / path).read_text(), re.MULTILINE)
    return match[1] if match else ""


def project_format(text: str) -> int:
    match = re.search(r"^FORMAT = (\d+)", text, re.MULTILINE)
    if not match:
        raise ValueError(f"{FORMAT_FILE}: FORMAT is missing")
    return int(match[1])


def previous_tag(root: Path, revision: str, run: Runner) -> str:
    try:
        return run(
            ["git", "describe", "--tags", "--abbrev=0", "--match", "v*", revision], root
        ).strip()
    except subprocess.CalledProcessError as error:
        if error.returncode != 128:
            raise
        return ""


def merged_prs(root: Path, run: Runner) -> list[PullRequest]:
    argv = [
        "gh",
        "pr",
        "list",
        "--state",
        "merged",
        "--base",
        "main",
        "--limit",
        "1000",
        "--json",
    ]
    prs: list[PullRequest] = json.loads(run([*argv, "number,title,url,mergedAt"], root))
    previous = previous_tag(root, "HEAD", run)
    if previous:
        cutoff = datetime.fromisoformat(
            run(["git", "log", "-1", "--format=%cI", previous], root).strip()
        )
        prs = [pr for pr in prs if datetime.fromisoformat(pr["mergedAt"]) > cutoff]
    return prs


def prepare(
    root: Path,
    version: str,
    pull_requests: list[PullRequest],
    date: str,
    *,
    run: Runner,
    dry_run: bool = False,
) -> dict[str, object]:
    valid(version)
    text = (root / CHANGELOG).read_text()
    section = re.search(
        r"^## Unreleased[^\n]*\n.*?(?=^## |\Z)", text, re.MULTILINE | re.DOTALL
    )
    if not section:
        raise RefusedError(NO_UNRELEASED_ENTRY, CHANGELOG, None)
    prs = sorted(pull_requests, key=lambda pr: pr["number"], reverse=True)
    number = project_format((root / FORMAT_FILE).read_text())
    entry = f"## {version} ({date})\n\nProject format {number}. "
    entry += f"To upgrade: `mb upgrade {version}`.\n\n"
    entry += "".join(
        f"- {pr['title']} ([#{pr['number']}]({pr['url']}))\n" for pr in prs
    )
    planned = {
        CHANGELOG: text[: section.start()]
        + "## Unreleased\n\nNothing yet.\n\n"
        + entry
        + "\n"
        + text[section.end() :]
    }
    for path, pattern in VERSION_SOURCES.items():
        source = (root / path).read_text()
        match = re.search(pattern, source, re.MULTILINE)
        if not match:
            raise RefusedError(VERSION_MISMATCH, path, None)
        planned[path] = source[: match.start(1)] + version + source[match.end(1) :]
    changed = [
        path
        for path, content in planned.items()
        if (root / path).read_text() != content
    ]
    if not dry_run:
        for path in changed:
            (root / path).write_text(planned[path])
        for argv in PREPARE_COMMANDS:
            run(argv, root)
    return success("prepare", version, changed, entry=entry, pull_requests=prs)


def verify_heavy_proofs(root: Path, *, run: Runner) -> None:
    # Release validation must also cover unchanged pinned inputs.
    run(
        ["uv", "run", "--frozen", "mb", "check", "--all", "--json"],
        root,
        env=release_proof_environment(),
        stream=True,
    )
    e2e = ["uv", "run", "--frozen", "pytest", "stack/e2e"]
    run(
        [*e2e, "-q", "-n", "4", "--dist", "loadgroup"],
        root,
        env=release_proof_environment(),
        stream=True,
    )


def verify(
    root: Path, version: str, *, run: Runner, heavy: bool = False
) -> dict[str, object]:
    valid(version)
    check_versions(root, version)
    if heavy:
        verify_heavy_proofs(root, run=run)
    return success("verify", version, [], heavy_proofs=heavy)


def check_versions(root: Path, version: str) -> None:
    for path in VERSION_SOURCES:
        actual = read_version(root, path)
        if actual != version:
            raise RefusedError(VERSION_MISMATCH, path, actual)


def breaking_part(version: str) -> tuple[int, ...]:
    """The part of a version a breaking change raises: the major, or below 1.0
    the minor, as semantic versioning allows (0.1.3 to 0.2.0)."""
    major, minor = (int(part) for part in version.split(".")[:2])
    return (major,) if major else (0, minor)


def promised(text: str) -> dict[str, set[str]]:
    """What a promise.yml holds, by the way an app may rely on it."""
    found = yaml.safe_load(text) or {}

    def names(*keys: str) -> set[str]:
        return {name for key in keys for name in found.get(key) or []}

    return {
        # A class may move between these lists: an app names it the same.
        "classes": names("classes", "modifiers", "trend"),
        "attributes": names("attributes"),
        "tokens": names("tokens"),
        # A token that is always there also serves as one there when chosen.
        "tokens_when_chosen": names("tokens_when_chosen", "tokens"),
    }


def names_gone(root: Path, previous: str, run: Runner) -> list[str]:
    """The names the last release promised that this checkout does not. A release
    without the file promised nothing."""
    if not run(["git", "ls-tree", "--name-only", previous, PROMISE_FILE], root).strip():
        return []
    text = run(["git", "show", f"{previous}:{PROMISE_FILE}"], root)
    listed = yaml.safe_load(text) or {}
    file = root / PROMISE_FILE
    now = promised(file.read_text() if file.is_file() else "")
    was = promised(text)
    # What was only there when chosen need not be always there now.
    was["tokens_when_chosen"] = set(listed.get("tokens_when_chosen") or [])
    return sorted({name for key in was for name in was[key] - now[key]})


def check_tag(root: Path, tag: str, *, run: Runner) -> dict[str, object]:
    valid(tag, tag=True)
    version = tag[1:]
    check_versions(root, version)
    notes(root, version)
    try:
        run(["git", "merge-base", "--is-ancestor", "HEAD", "origin/main"], root)
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        raise RefusedError(NOT_ON_MAIN, "HEAD", tag) from error
    previous = previous_tag(root, "HEAD^", run)
    if previous:
        old = project_format(run(["git", "show", f"{previous}:{FORMAT_FILE}"], root))
        current = project_format((root / FORMAT_FILE).read_text())
        if old != current:
            if breaking_part(version) <= breaking_part(previous.removeprefix("v")):
                raise RefusedError(FORMAT_NEEDS_MAJOR, FORMAT_FILE, current)
            if (
                not (root / MIGRATIONS).is_file()
                or f"from_format={old}" not in (root / MIGRATIONS).read_text()
            ):
                raise RefusedError(FORMAT_NEEDS_MIGRATION, MIGRATIONS, old)
        gone = names_gone(root, previous, run)
        if gone and breaking_part(version) <= breaking_part(previous.removeprefix("v")):
            raise RefusedError(PROMISE_NEEDS_MAJOR, PROMISE_FILE, gone)
    return success("check-tag", version, [])


CORE_REPO = "enum-studio/metrics-book"


def checks_run(root: Path, version: str, *, run: Runner) -> dict[str, object]:
    """Say whether release-checks.yml has a finished green run on HEAD.

    A step you run before tagging; nothing in release.yml calls it. The workflow
    runs after a tag too, as the first job of release.yml, where it can no longer
    save the tag: a published tag is never moved or deleted, so a lint or type
    error found then costs the version. Only runs of this repository count, only
    runs whose `headSha` is HEAD, and the newest of them decides: a green run
    followed by a red or unfinished one is not green. Runs of release.yml's own
    call do not show under this workflow, so only a run started by hand counts."""
    valid(version)
    head = run(["git", "rev-parse", "HEAD"], root).strip()
    fields = "status,conclusion,url,headSha,createdAt"
    listed = run(
        [
            "gh",
            "run",
            "list",
            "--repo",
            CORE_REPO,
            "--workflow",
            "release-checks.yml",
            "--commit",
            head,
            "--limit",
            "20",
            "--json",
            fields,
        ],
        root,
    )
    try:
        runs: list[dict[str, str]] = json.loads(listed)
        if not isinstance(runs, list):
            raise TypeError("a list of runs")
        on_head = sorted(
            (found for found in runs if found["headSha"] == head),
            key=lambda found: found["createdAt"],
            reverse=True,
        )
    except (ValueError, TypeError, KeyError) as error:
        value = dict(commit=head, reason=f"gh answered with {type(error).__name__}")
        raise RefusedError(CHECKS_NOT_GREEN, "commit", value) from error
    newest = on_head[0] if on_head else None
    if newest and newest["status"] == "completed" and newest["conclusion"] == "success":
        return success("checks-run", version, [], commit=head, url=newest["url"])
    raise RefusedError(CHECKS_NOT_GREEN, "commit", dict(commit=head, runs=on_head))


def area_of(path: str) -> set[str] | None:
    """The areas a changed file needs security runs of; None is every area."""
    if path.startswith("docs/") or ("/" not in path and path.endswith(".md")):
        return set()
    top, _, rest = path.partition("/")
    name, separator, _ = rest.partition("/")
    if top == "apps":
        return {f"apps/{name}"}
    if top == "stack":
        # A file at the top of stack/, such as compose.yml, is read everywhere.
        return {f"stack/{name}"} if separator and name in OWN_STACK_AREAS else None
    if top == "packages":
        return {"apps/web"}
    if top in ("templates", "examples", "secrets"):
        return {"apps/cli"}
    return None


def changed_areas(root: Path, version: str, run: Runner) -> set[str] | None:
    """The areas changed since the previous tag. A version file whose changed
    lines all name the old or the new version is the release's own bookkeeping."""
    describe = ["git", "describe", "--tags", "--abbrev=0", "--match", "v*"]
    try:
        previous = run([*describe, "--exclude", f"v{version}", "HEAD"], root).strip()
    except subprocess.CalledProcessError as error:
        raise RefusedError(NO_PREVIOUS_TAG, "tag", None) from error
    named = "|".join(map(re.escape, (version, previous.removeprefix("v"))))
    bumped = re.compile(rf"(?<![\d.])(?:{named})(?![\d.])")
    span = f"{previous}..HEAD"
    counted: list[str] = []
    names = run(["git", "diff", "--name-only", "--no-renames", span], root)
    for path in names.splitlines():
        if (
            path in VERSION_SOURCES
            or path in BUMPED
            or path.rsplit("/", 1)[-1] in BUMPED_NAMES
        ):
            diff = run(["git", "diff", "-U0", span, "--", path], root).splitlines()
            lines = [
                line
                for line in diff
                if line[:1] in ("+", "-") and not line.startswith(("+++", "---"))
            ]
            if lines and all(bumped.search(line) for line in lines):
                continue
        counted.append(path)
    return areas_of_paths(counted)


def areas_of_paths(
    paths: Iterable[str], *, whole_stack: bool = True
) -> set[str] | None:
    """The areas these changed files need security runs of; None is every area.
    The release adds the whole stack's areas; a branch plan may leave them out."""
    areas: set[str] = set()
    for path in paths:
        found = area_of(path)
        if found is None:
            return None
        areas |= found
    stack = ("apps/api", "apps/web", "apps/cli")
    if whole_stack and any(
        area in stack or area.startswith("stack/") for area in areas
    ):
        areas |= WHOLE_STACK
    return areas


def security_files_of(files: Iterable[str], areas: set[str] | None) -> set[str]:
    """The security test files an area set needs; every file when areas is None."""
    return {
        path
        for path in files
        if areas is None or "/".join(path.split("/")[:2]) in areas
    }


class Outcomes:
    """What result logs say of each test file listed."""

    def __init__(self, files: list[str]):
        self.files = files
        self.passed: dict[str, set[str]] = {}
        self.clean: set[str] = set()
        self.failed: set[str] = set()

    def path(self, name: str) -> str | None:
        # Vitest names a file from its package's folder.
        found = [p for p in self.files if p == name or p.endswith(f"/{name}")]
        return found[0] if len(found) == 1 else None

    def read(self, log: str) -> int:
        """Take in one log and count its lines about a listed file."""
        count = 0
        for line in ANSI.sub("", log).splitlines():
            name, outcome, test = None, "FAILED", None
            if match := XDIST_LINE.search(line):
                outcome, name, test = match.groups()
            elif match := PLAIN_LINE.search(line):
                name, test, outcome = match.groups()
            elif match := BROKEN_LINE.search(line):
                name = match[1]
            elif match := VITEST_LINE.search(line):
                mark, name, tests, extra = match.groups()
                if mark == VITEST_PASSED and int(tests) and "skipped" not in extra:
                    outcome = "PASSED"
            elif match := VITEST_FAIL.search(line):
                name = match[1]
            path = self.path(name) if name else None
            if path is None:
                continue
            count += 1
            if outcome != "PASSED":
                self.failed.add(path)
            elif test is None:
                self.clean.add(path)
            else:
                self.passed.setdefault(path, set()).add(GROUP.sub("", test))
        return count


def collected(root: Path, paths: list[str], run: Runner) -> dict[str, set[str]]:
    """Every test id of each pytest file at this commit, without running one."""
    areas: dict[str, list[str]] = {}
    for path in paths:
        areas.setdefault("/".join(path.split("/")[:2]), []).append(path)
    ids: dict[str, set[str]] = {path: set() for path in paths}
    for group in areas.values():
        found = found_by_pytest(root, group, run)
        ids |= {path: found[path] for path in group if path in found}
    return ids


def found_by_pytest(root: Path, targets: list[str], run: Runner) -> dict[str, set[str]]:
    """The test ids pytest itself finds in some files or folders, by file."""
    argv = ["uv", "run", "--frozen", "pytest", "--collect-only", "-q"]
    return listed_ids(run([*argv, "-p", "no:cacheprovider", *targets], root))


def listed_ids(listing: str) -> dict[str, set[str]]:
    ids: dict[str, set[str]] = {}
    for line in listing.splitlines():
        path, separator, test = line.partition("::")
        if separator and path.endswith(".py"):
            ids.setdefault(path, set()).add(GROUP.sub("", test.rstrip()))
    return ids


def pytest_runs(
    root: Path, version: str, results: list[Path], *, run: Runner
) -> dict[str, object]:
    """Compare the Python test files pytest finds with those the results passed.

    pytest makes the list, one area at a time, so no name pattern of ours can
    leave a file out. A file its conftest leaves out of the area is asked for by
    name. One that defines a test and that pytest still cannot collect, such as a
    site test before the site is built, is named and stops nothing."""
    valid(version)
    commit = run(["git", "rev-parse", "HEAD"], root).strip()
    listed = run(["git", "ls-files", *PYTEST_PATHSPECS], root).splitlines()

    def found(targets: list[str]) -> dict[str, set[str]]:
        try:
            return found_by_pytest(root, targets, run)
        except subprocess.CalledProcessError as error:
            # pytest lists what it could collect before it exits on an error.
            print(error.output or error, file=sys.stderr)
            return listed_ids(error.output or "")

    ids: dict[str, set[str]] = {}
    left_out: list[str] = []
    areas: dict[str, list[str]] = {}
    for path in sorted(listed):
        areas.setdefault("/".join(path.split("/")[:2]), []).append(path)
    for area, paths in areas.items():
        ids |= found([area])
        by_name = [
            path
            for path in paths
            if path not in ids and TEST_DEFINITION.search((root / path).read_text())
        ]
        if by_name:
            named = found(by_name)
            ids |= {path: named[path] for path in by_name if path in named}
            left_out += [path for path in by_name if path not in named]
    outcomes = Outcomes(sorted([*ids, *left_out]))
    ignored = read_results(
        root, results, commit, outcomes, "its log names no test found", run
    )
    passed = {
        path: tests <= outcomes.passed.get(path, set()) for path, tests in ids.items()
    }
    rest = {path for path in ids if not passed[path]} - outcomes.failed
    return success(
        "pytest-runs",
        version,
        [],
        commit=commit,
        found=len(ids),
        passed=len(ids.keys() - rest - outcomes.failed),
        failed=sorted(outcomes.failed),
        partly_run=sorted(path for path in rest if outcomes.passed.get(path)),
        not_run=sorted(path for path in rest if not outcomes.passed.get(path)),
        not_collected=left_out,
        ignored_results=ignored,
    )


def other_files(root: Path, sha: object, commit: str, run: Runner) -> str | None:
    """Why a run's commit does not stand for this one; None when it holds exactly
    the same files.

    Git names a commit's files, their modes and their contents by one tree id, so
    two commits with the same id are the same checkout, whatever their messages
    and parents say. A commit this repository does not have proves nothing.

    A commit made on top of this one does not count, even with the same files:
    some tests do less when `main` already holds the change they guard, and their
    ids do not say so."""
    if sha == commit:
        return None
    if not isinstance(sha, str) or not FULL_SHA.fullmatch(sha):
        return "another commit"
    # A local replace ref would answer with another commit's files.
    git = ["git", "--no-replace-objects"]
    ask = [*git, "rev-parse", "--verify", "--quiet"]
    here = run([*ask, f"{commit}^{{tree}}"], root).strip()
    try:
        there = run([*ask, f"{sha}^{{tree}}"], root).strip()
    except subprocess.CalledProcessError:
        return "a commit unknown here: fetch it"
    if not there or there != here:
        return "another commit"
    try:
        run([*git, "merge-base", "--is-ancestor", commit, sha], root)
    except subprocess.CalledProcessError as error:
        # 1 says no, which a cut-off history cannot know; anything else is no answer.
        shallow = [*git, "rev-parse", "--is-shallow-repository"]
        if error.returncode == 1 and run(shallow, root).strip() == "false":
            return None
        return "a commit git cannot place"
    return "a commit made after this one"


def read_results(
    root: Path,
    results: list[Path],
    commit: str,
    outcomes: Outcomes,
    nothing: str,
    run: Runner,
) -> list[dict[str, str]]:
    """Take in the result folders of this commit's files; say why each other is
    ignored."""
    ignored: list[dict[str, str]] = []
    for folder in results:
        sha = json.loads((folder / "summary.json").read_text())["sha"]
        if reason := other_files(root, sha, commit, run):
            ignored.append(dict(results=str(folder), reason=reason))
        elif not outcomes.read((folder / "log.txt").read_text(errors="replace")):
            ignored.append(dict(results=str(folder), reason=nothing))
    return ignored


def security_runs(
    root: Path, version: str, results: list[Path], *, run: Runner
) -> dict[str, object]:
    """Name every security test file that did not run, and refuse while one the
    release needs is among them. A result folder is one of test-vm.sh's, and it
    counts when it ran this commit, or one with exactly the same files that was
    not made after it. A pytest file ran when every test collected from it passed
    in one of them."""
    valid(version)
    commit = run(["git", "rev-parse", "HEAD"], root).strip()
    listed = run(["git", "ls-files", *SECURITY_PATHSPECS], root).splitlines()
    files = sorted(listed)
    areas = changed_areas(root, version, run)
    required = security_files_of(files, areas) | {ALWAYS_RUN}
    outcomes = Outcomes(files)
    ignored = read_results(
        root, results, commit, outcomes, "its log names no security test", run
    )
    failed = outcomes.failed
    ran = sorted(set(outcomes.passed) - failed)
    ids = collected(root, ran, run) if ran else {}
    whole = {path for path in ran if ids[path] and ids[path] <= outcomes.passed[path]}
    partly = set(ran) - whole
    whole |= outcomes.clean - failed
    not_run = [path for path in files if path not in whole | partly | failed]
    missing = dict(
        not_run=[path for path in not_run if path in required],
        partly_run=sorted(partly & required),
        failed=sorted(failed & required),
    )
    rest = dict(
        not_required_not_run=[path for path in not_run if path not in required],
        ignored_results=ignored,
    )
    if any(missing.values()) or ALWAYS_RUN not in whole:
        value = dict(commit=commit, required=sorted(required), **missing, **rest)
        raise RefusedError(SECURITY_RUNS_MISSING, "results", value)
    return success(
        "security-runs", version, [], commit=commit, required=len(required), **rest
    )


def notes(root: Path, version: str) -> str:
    """The GitHub release body: the changelog entry, unwrapped, with pull
    requests as GitHub references, then how to install or upgrade and the
    full changelog since the previous release."""
    valid(version)
    changelog = (root / CHANGELOG).read_text()
    match = re.search(
        rf"^## {re.escape(version)} \([^\n]*\n(.*?)(?=^## |\Z)",
        changelog,
        re.MULTILINE | re.DOTALL,
    )
    if not match:
        raise RefusedError(CHANGELOG_MISSING, CHANGELOG, version)
    entry = re.sub(r"\]\(/docs/", f"]({DOCS_URL}", match[1].strip())
    entry = re.sub(rf"\[#(\d+)\]\({re.escape(REPOSITORY_URL)}/pull/\1\)", r"#\1", entry)
    footer = [
        "## Install or upgrade",
        "",
        "```bash",
        "# First install: the CLI, command mb",
        f"uv tool install metrics-book=={version}",
        "# Already installed",
        "uv tool upgrade metrics-book",
        "```",
        "",
        f"Then run `mb upgrade {version}` in each project. [Documentation]({DOCS_URL})",
    ]
    previous = re.search(
        r"^## (\d+\.\d+\.\d+) \(", changelog[match.end() :], re.MULTILINE
    )
    if previous:
        compare = f"v{previous[1]}...v{version}"
        footer += [
            "",
            f"**Full changelog**: [{compare}]({REPOSITORY_URL}/compare/{compare})",
        ]
    return unwrap(entry) + "\n\n" + "\n".join(footer) + "\n"


def unwrap(markdown: str) -> str:
    """Join hard-wrapped lines: GitHub shows each newline of a release body as a
    line break. Headings, list items, tables, quotes and code keep their lines."""
    lines: list[str] = []
    fenced = False
    for line in markdown.splitlines():
        text = line.strip()
        if text.startswith("```"):
            fenced = not fenced
        elif (
            not fenced
            and text
            and lines
            and lines[-1].strip()
            and not BLOCK_START.match(text)
            and not re.match(r"(#{1,6} |\||```)", lines[-1].strip())
        ):
            lines[-1] = f"{lines[-1].rstrip()} {text}"
            continue
        lines.append(line)
    return "\n".join(lines)


def docs_archive(
    root: Path, version: str, out_dir: Path, *, run: Runner
) -> dict[str, object]:
    valid(version)
    run(
        ["pnpm", "--filter", "@metrics-book/docs", "build"],
        root,
        env={"MB_DOCS_SITE": "1", "MB_DOCS_BASE": f"/docs/{version}"},
    )
    dist = root / "apps/docs/dist"
    if not (dist / "index.html").is_file():
        raise RefusedError(DOCS_BUILD_MISSING, "apps/docs/dist/index.html", None)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", dereference=True) as archive:
        for file in sorted(
            dist.rglob("*"), key=lambda path: path.relative_to(dist).as_posix()
        ):
            if file.is_symlink() or not (file.is_file() or file.is_dir()):
                continue
            info = archive.gettarinfo(
                str(file), arcname=file.relative_to(dist).as_posix()
            )
            info.mtime = info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.mode = 0o755 if file.is_dir() else 0o644
            if file.is_file():
                with file.open("rb") as source:
                    archive.addfile(info, source)
            else:
                archive.addfile(info)
    data = gzip.compress(buffer.getvalue(), mtime=0)
    path = out_dir / f"metrics-book-docs-{version}.tar.gz"
    out_dir.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return success(
        "docs-archive",
        version,
        [str(path)],
        path=str(path),
        bytes=len(data),
        sha256=hashlib.sha256(data).hexdigest(),
    )


def docs_entry(root: Path, version: str, sha256: str, url: str) -> dict[str, object]:
    valid(version)
    path = root / DOCS_VERSIONS
    if not path.is_file():
        raise RefusedError(DOCS_BUILD_MISSING, DOCS_VERSIONS, None)
    entries = json.loads(path.read_text())
    if any(entry["version"] == version for entry in entries):
        raise RefusedError(DUPLICATE_DOCS_ENTRY, "version", version)
    entries.append(dict(version=version, url=url, sha256=sha256))
    path.write_text(json.dumps(entries, indent=2) + "\n")
    return success("docs-entry", version, [DOCS_VERSIONS])


def execute(
    argv: list[str],
    cwd: Path,
    *,
    env: Mapping[str, str] | None = None,
    stream: bool = False,
) -> str:
    """Run argv and return its stdout. Its stderr passes through, so the hours
    of `mb check --all` and the end-to-end suite show their progress. With
    `stream`, its stdout goes to this script's stderr too (pytest writes its
    progress and failure summary to stdout) and nothing is returned, so this
    script's own stdout stays one JSON object."""
    return (
        subprocess.run(
            argv,
            cwd=cwd,
            env=None if env is None else {**os.environ, **env},
            check=True,
            stdout=sys.stderr if stream else subprocess.PIPE,
            text=True,
        ).stdout
        or ""
    )


class UsageError(Exception):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


def main(
    argv: list[str] | None = None, *, root: Path | None = None, run: Runner = execute
) -> int:
    parser = Parser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in (
        "prepare",
        "verify",
        "check-tag",
        "checks-run",
        "security-runs",
        "pytest-runs",
        "notes",
        "docs-archive",
        "docs-entry",
    ):
        command = commands.add_parser(name)
        command.add_argument("version")
        if name == "prepare":
            command.add_argument("--pull-requests", type=Path)
            command.add_argument(
                "--date",
                type=calendar_date.fromisoformat,
                default=datetime.now(UTC).date(),
            )
            command.add_argument("--dry-run", action="store_true")
        elif name == "verify":
            command.add_argument(
                "--heavy",
                action="store_true",
                help="Run mb check --all and the end-to-end suite, on request.",
            )
        elif name in ("security-runs", "pytest-runs"):
            command.add_argument(
                "--results",
                type=Path,
                action="append",
                default=[],
                help="A result folder of test-vm.sh; give one for each run.",
            )
        elif name in ("notes", "docs-archive"):
            command.add_argument("--out", type=Path, required=True)
        elif name == "docs-entry":
            command.add_argument("--sha256", required=True)
            command.add_argument("--url", required=True)
    root = root or Path(__file__).resolve().parents[3]
    try:
        args = parser.parse_args(argv)
        valid(args.version, tag=args.command == "check-tag")
        if args.command == "prepare":
            prs = (
                json.loads(args.pull_requests.read_text())
                if args.pull_requests
                else merged_prs(root, run)
            )
            result = prepare(
                root,
                args.version,
                prs,
                args.date.isoformat(),
                run=run,
                dry_run=args.dry_run,
            )
        elif args.command == "verify":
            result = verify(root, args.version, run=run, heavy=args.heavy)
        elif args.command == "check-tag":
            result = check_tag(root, args.version, run=run)
        elif args.command == "checks-run":
            result = checks_run(root, args.version, run=run)
        elif args.command == "security-runs":
            result = security_runs(root, args.version, args.results, run=run)
        elif args.command == "pytest-runs":
            result = pytest_runs(root, args.version, args.results, run=run)
        elif args.command == "notes":
            args.out.write_text(notes(root, args.version))
            result = success("notes", args.version, [str(args.out)])
        elif args.command == "docs-archive":
            result = docs_archive(root, args.version, args.out, run=run)
        elif args.command == "docs-entry":
            result = docs_entry(root, args.version, args.sha256, args.url)
        print(json.dumps(result))
        return 0
    except UsageError as error:
        print(
            json.dumps(
                dict(
                    ok=False,
                    code="usage",
                    field="arguments",
                    value=None,
                    rule=str(error),
                    suggestion="Read release.py --help.",
                )
            )
        )
        return 2
    except subprocess.CalledProcessError as error:
        refusal = RefusedError(
            RELEASE_TOOL_FAILED,
            "command",
            dict(argv=error.cmd, exit_code=error.returncode),
        )
    except OSError as error:
        refusal = RefusedError(
            RELEASE_IO_FAILED,
            str(error.filename or "filesystem"),
            error.errno,
        )
    except RefusedError as error:
        refusal = error
    print(json.dumps(refusal.result))
    return 1


if __name__ == "__main__":
    sys.exit(main())
