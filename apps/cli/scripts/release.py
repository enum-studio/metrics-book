"""Prepare on a branch, merge it, run verify and the targeted VM proofs, then tag.

verify checks the version sources; --heavy adds the full suites, on request.

security-runs reads the result folders of those proofs and refuses while a
security test file the release needs has not run whole and green.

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
from collections.abc import Mapping
from datetime import UTC, datetime
from datetime import date as calendar_date
from pathlib import Path
from typing import NoReturn, Protocol, TypedDict

from metrics_book.checks.e2e_proofs import release_proof_environment
from metrics_book.output.codes import RELEASE_IO_FAILED, RELEASE_TOOL_FAILED

VERSION_INVALID = "release.version_invalid"
VERSION_MISMATCH = "release.version_mismatch"
NO_UNRELEASED_ENTRY = "release.no_unreleased_entry"
CHANGELOG_MISSING = "release.changelog_missing"
NOT_ON_MAIN = "release.not_on_main"
FORMAT_NEEDS_MAJOR = "release.format_needs_major"
FORMAT_NEEDS_MIGRATION = "release.format_needs_migration"
DOCS_BUILD_MISSING = "release.docs_build_missing"
DUPLICATE_DOCS_ENTRY = "release.duplicate_docs_entry"
SECURITY_RUNS_MISSING = "release.security_runs_missing"
NO_PREVIOUS_TAG = "release.no_previous_tag"
# Run before every release, whatever changed (docs/decisions/release.md).
ALWAYS_RUN = "stack/runner/tests/jobs/incremental_chain_security_test.py"
# These prove the whole stack, so a change to any part of it needs them.
WHOLE_STACK = {"stack/e2e", "stack/tests"}
ANSI = re.compile(r"\x1b\[[0-9;]*m")
OUTCOME = r"(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)"
PYTEST_FILE = r"(\S+_security_test\.py)"
PYTEST_LINES = (
    re.compile(rf"{OUTCOME} {PYTEST_FILE}(?:::|$)"),
    re.compile(rf"^{PYTEST_FILE}::.*? {OUTCOME}\b"),
    re.compile(rf"{OUTCOME} \[\d+\] {PYTEST_FILE}:"),
)
VITEST_FILE = r"(\S+_security_test\.[cm]?[jt]sx?)"
# Vitest's marks: passed, failed, skipped and a failed test.
VITEST_PASSED = "\u2713"
VITEST_LINE = re.compile(
    rf"^\s*([\u2713\u276f\u2193\u00d7])\s.*?{VITEST_FILE} \((\d+) tests?([^)]*)\)"
)
VITEST_FAIL = re.compile(rf"^\s*FAIL\s.*?{VITEST_FILE}")
# Words that run part of a file, or stop before its end.
PARTIAL_RUN = re.compile(
    r"""(?:^|\s)(?:-k|-x|--exitfirst|--maxfail|--deselect|--testNamePattern)(?:[\s=]|$)"""
    r"""|(?:^|\s)-m\s+(?:["']|not\s)"""
)
CHANGELOG = "apps/docs/src/content/docs/changelog.md"
FORMAT_FILE = "apps/cli/src/metrics_book/project/__init__.py"
MIGRATIONS = "apps/cli/src/metrics_book/upgrade/migrations.py"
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
    DOCS_BUILD_MISSING: ("Docs build or manifest is missing.", "Build or restore it."),
    DUPLICATE_DOCS_ENTRY: ("Each docs version is listed once.", "Use a new version."),
    SECURITY_RUNS_MISSING: (
        "Every security test file of a changed area runs whole and green on the "
        "release commit.",
        "Run the files in value.required with pytest -v or Vitest on this commit, "
        "with no -k, -m, -x or --maxfail, and pass each result folder as --results.",
    ),
    NO_PREVIOUS_TAG: ("A release has a previous tag.", "Fetch the tags."),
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
    return success("check-tag", version, [])


def area_of(path: str) -> set[str] | None:
    """The areas a changed file needs security runs of; None is every area."""
    if path.endswith((".md", ".mdx")) or path.startswith(("docs/", ".github/")):
        return set()
    top, _, rest = path.partition("/")
    if top in ("apps", "stack"):
        name, separator, _ = rest.partition("/")
        return {f"{top}/{name}"} if separator else set(WHOLE_STACK)
    if top == "packages":
        return {"apps/web"}
    if top in ("templates", "examples", "secrets"):
        return {"apps/cli"}
    return None


def changed_areas(root: Path, version: str, run: Runner) -> set[str] | None:
    """The areas changed since the previous tag. A file whose changed lines all
    name the old or the new version is the release's own bookkeeping."""
    describe = ["git", "describe", "--tags", "--abbrev=0", "--match", "v*"]
    try:
        previous = run([*describe, "--exclude", f"v{version}", "HEAD"], root).strip()
    except subprocess.CalledProcessError as error:
        raise RefusedError(NO_PREVIOUS_TAG, "tag", None) from error
    versions = (version, previous.removeprefix("v"))
    span = f"{previous}..HEAD"
    areas: set[str] = set()
    names = run(["git", "diff", "--name-only", "--no-renames", span], root)
    for path in names.splitlines():
        diff = run(["git", "diff", "-U0", span, "--", path], root).splitlines()
        lines = [
            line
            for line in diff
            if line[:1] in ("+", "-") and not line.startswith(("+++", "---"))
        ]
        if lines and all(any(v in line for v in versions) for line in lines):
            continue
        found = area_of(path)
        if found is None:
            return None
        areas |= found
    stack = ("apps/api", "apps/web", "apps/cli")
    if any(area in stack or area.startswith("stack/") for area in areas):
        areas |= WHOLE_STACK
    return areas


def log_outcomes(text: str) -> dict[str, set[str]]:
    """Each security test file a log names, with what happened to it."""
    seen: dict[str, set[str]] = {}
    for line in ANSI.sub("", text).splitlines():
        for number, pattern in enumerate(PYTEST_LINES):
            if match := pattern.search(line):
                groups = match.groups()
                name, outcome = groups if number == 1 else groups[::-1]
                seen.setdefault(name, set()).add(outcome)
        if match := VITEST_LINE.search(line):
            mark, name, count, extra = match.groups()
            clean = mark == VITEST_PASSED and int(count) > 0 and "skipped" not in extra
            seen.setdefault(name, set()).add("PASSED" if clean else "FAILED")
        elif match := VITEST_FAIL.search(line):
            seen.setdefault(match[1], set()).add("FAILED")
    return seen


def security_runs(
    root: Path, version: str, results: list[Path], *, run: Runner
) -> dict[str, object]:
    """Name every security test file that did not run, and refuse while one the
    release needs is among them. A result folder is one of test-vm.sh's. It
    counts when it ran this commit to its end."""
    valid(version)
    commit = run(["git", "rev-parse", "HEAD"], root).strip()
    files = sorted(run(["git", "ls-files", "*_security_test.*"], root).splitlines())
    areas = changed_areas(root, version, run)
    required = {
        path
        for path in files
        if areas is None or "/".join(path.split("/")[:2]) in areas
    } | {ALWAYS_RUN}
    passed: set[str] = set()
    partly: set[str] = set()
    failed: set[str] = set()
    ignored: list[dict[str, str]] = []
    for folder in results:
        summary = json.loads((folder / "summary.json").read_text())
        reason = None
        if summary["sha"] != commit:
            reason = "another commit"
        elif summary["timed_out"] or summary["exit_code"] not in (0, 1):
            reason = "the run did not end"
        if reason:
            ignored.append(dict(results=str(folder), reason=reason))
            continue
        command = summary["command"]
        log = (folder / "log.txt").read_text(errors="replace")
        for name, outcomes in log_outcomes(log).items():
            # Vitest names a file from its package's folder.
            matches = [p for p in files if p == name or p.endswith(f"/{name}")]
            if len(matches) != 1:
                continue
            (path,) = matches
            if outcomes != {"PASSED"}:
                failed.add(path)
            elif PARTIAL_RUN.search(command) or f"{path}::" in command:
                partly.add(path)
            else:
                passed.add(path)
    passed -= failed
    partly -= passed | failed
    not_run = [path for path in files if path not in passed | partly | failed]
    missing = dict(
        not_run=[path for path in not_run if path in required],
        partly_run=sorted(partly & required),
        failed=sorted(failed & required),
    )
    rest = dict(
        not_required_not_run=[path for path in not_run if path not in required],
        ignored_results=ignored,
    )
    if any(missing.values()) or ALWAYS_RUN not in passed:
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
        "security-runs",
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
        elif name == "security-runs":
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
        elif args.command == "security-runs":
            result = security_runs(root, args.version, args.results, run=run)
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
