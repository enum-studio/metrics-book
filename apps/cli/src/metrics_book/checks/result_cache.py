"""Reuse a green check result when none of its inputs changed (`mb check --all`).

A check's result is looked up by a key over everything that can change it. The
rule that keeps the cache sound: a key that is too wide costs a hit, a key that
misses an input skips a test, so every choice here widens.

The key holds, for each check:

- its name, area, exact argv, deadline and the environment the run gave it;
- every file of the checkout, tracked or not and not ignored by a `.gitignore`,
  by content and executable bit, plus which of them Git tracks (the index).
  Not one folder of the checkout: the references between areas run both ways,
  so the area a suite names is never the area it reads (docs/build/full-run-plan.md,
  "Why the key covers the whole checkout");
- the commit and the change base, because a few checks read history;
- the environment variables of the process, `PATH` included, but for the
  session noise in `VOLATILE_ENVIRONMENT`;
- the maintainer's private-terms list, which a guard reads from outside the
  checkout, and the content behind a link that leaves it;
- the UTC date, since a few results expire;
- the tool versions, the installed Python packages, pnpm's installed lock and,
  for a check that starts the test images, the id of each image;
- the checkout's own path.

The key is an HMAC under a random salt in the store, so no value, not even the
hash of an environment variable, is in the store; an entry names no secret.

Only a result that passed cleanly is kept: exit 0, no deadline, no cleanup
finding, and for a test suite, counts with nothing failed, errored or skipped.
A checkout the key cannot cover (a repository inside it, an ignored path
hidden by a `.gitignore` Git does not track) uses no cache, and so does a store
another user could have written. A check that another check reads the output of
runs whenever that one runs (`CachePlan.demote_producers`). A stopped run keeps
what had passed. A check that reads external advisory data, builds images or feeds the
conventions review is never replayed (`bypass_reason`). A release
(`MB_TEST_ROTATION=all`) and `--no-cache` neither read nor write the store.
"""

import hashlib
import hmac
import importlib.metadata
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from uuid import uuid4

from metrics_book.checks.changes import ChangesError, change_base
from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import CheckResult, TestCounts
from metrics_book.output import codes

STORE_VERSION = 1
# The date is in the key, so an entry older than a day cannot be found again.
RETENTION_SECONDS = 3 * 24 * 3600
TEMPORARY_SECONDS = 3600
TOOL_TIMEOUT_SECONDS = 15
ENVIRONMENT_VARIABLE = "MB_CHECK_CACHE_DIR"

# Names whose value is the terminal's or the session's, never an input of a
# check. Everything else in the environment is in the key, because a test can
# read any variable. PATH is in it: a test runs whatever binary PATH finds, and
# a run from another shell that finds another one must not replay.
VOLATILE_ENVIRONMENT = re.compile(
    r"^(?:_|__.*|PWD|OLDPWD|SHLVL|COLUMNS|LINES|TERM_SESSION_ID|"
    r"TERM_PROGRAM_VERSION|SECURITYSESSIONID|LaunchInstanceID|XPC_.*|"
    r"SSH_AUTH_SOCK|SSH_AGENT_PID|GPG_TTY|ITERM_.*|WEZTERM_.*|TMUX.*|STY|WINDOW|"
    r"VSCODE_.*|CLAUDE.*|CODEX_.*|STAGEPOST.*|OTEL_.*|"
    r"MB_CHECK_STATE_DIR|MB_CHECK_CACHE_DIR)$"
)
# The two top-level folders that hold many areas are grouped one level down, so
# `changed_inputs` names the area; every other folder is one group.
TWO_LEVEL_FOLDERS = frozenset({"apps", "stack", "packages", "docs"})
# The progress files and junit reports of `mb check` itself, which a run writes
# while it runs and no check reads; a repository that does not ignore them
# would otherwise change its own key.
RUN_STATE = ".metrics_book/state/"
IMAGE_VARIABLE = re.compile(r"^MB_TEST_[A-Z]+_IMAGE$")

CODE_HIT = codes.CHECK_CACHE_HIT
CODE_MISS = codes.CHECK_CACHE_MISS
CODE_BYPASS = codes.CHECK_CACHE_BYPASS
CODE_UNAVAILABLE = codes.CHECK_CACHE_UNAVAILABLE


class UncacheableError(Exception):
    """The checkout holds an input the key cannot cover; the run uses no cache."""


class StoreError(Exception):
    """The store cannot be opened; the run goes on without it."""


@dataclass(frozen=True)
class Decision:
    """What the cache does for one planned check."""

    name: str
    status: str
    """`hit` (replayed), `miss` (runs; stored if it passes cleanly) or `bypass`
    (runs; stored if it passes cleanly only when `store` is set)."""
    code: str
    reason: str
    key: str | None = None
    store: bool = False
    changed_inputs: tuple[str, ...] = ()
    entry: Mapping[str, object] | None = None
    components: Mapping[str, str] = field(default_factory=dict)

    def describe(self) -> dict[str, object]:
        """The decision as `--json` and `--dry-run --json` show it."""
        shown: dict[str, object] = {
            "status": self.status,
            "code": self.code,
            "reason": self.reason,
        }
        if self.key is not None:
            shown["key"] = self.key
        if self.changed_inputs:
            shown["changed_inputs"] = list(self.changed_inputs)
        if self.entry is not None:
            shown["from_run"] = self.entry.get("run_id")
            shown["stored_at"] = self.entry.get("stored_at")
            result = self.entry.get("result")
            if isinstance(result, dict):
                shown["original_duration_ms"] = result.get("duration_ms")
        return shown


def default_directory() -> Path:
    """Where the store lives: the user's cache folder, never the checkout."""
    named = os.environ.get(ENVIRONMENT_VARIABLE)
    if named:
        return Path(named)
    if os.environ.get("XDG_CACHE_HOME"):
        base = Path(os.environ["XDG_CACHE_HOME"])
    elif platform.system() == "Darwin":
        base = Path.home() / "Library/Caches"
    else:
        base = Path.home() / ".cache"
    return base / "metrics-book/check-results"


def _write_atomically(path: Path, data: bytes) -> None:
    """Write data so a reader sees all of it or none, and never a partial file."""
    temporary = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


class Store:
    """Entries by key, and the last green entry of each check by name."""

    def __init__(self, directory: Path):
        self.directory = directory
        self.entries = directory / "entries"
        self.names = directory / "names"
        self.salt = b""

    def open(self, *, read_only: bool = False) -> "Store":
        """The store, created if it is missing. Read only (--dry-run) it creates
        nothing and prunes nothing: a store that does not exist yet has no hits,
        and its keys use a salt that is thrown away."""
        try:
            if read_only:
                return self._open_read_only()
            for folder in (self.directory, self.entries, self.names):
                folder.mkdir(parents=True, exist_ok=True, mode=0o700)
                self._trust(folder)
            salt_file = self.directory / "salt"
            if not salt_file.exists():
                # Written whole under a temporary name, then linked in: two runs
                # that start together end with one salt, and none reads half.
                fresh = self.directory / f".salt-{uuid4().hex}.tmp"
                _write_atomically(fresh, os.urandom(32))
                try:
                    os.link(fresh, salt_file)
                except FileExistsError:
                    # The other run's salt is the one both use.
                    assert salt_file.exists()
                finally:
                    fresh.unlink(missing_ok=True)
            self.salt = salt_file.read_bytes()
            if len(self.salt) != 32:
                raise StoreError("the salt file is not 32 bytes")
            probe = self.directory / f".probe-{uuid4().hex}"
            probe.write_bytes(b"")
            probe.unlink()
        except OSError as error:
            raise StoreError(str(error)) from error
        return self

    def _open_read_only(self) -> "Store":
        salt_file = self.directory / "salt"
        if not self.directory.exists() or not salt_file.is_file():
            self.salt = os.urandom(32)
            return self
        for folder in (self.directory, self.entries, self.names):
            if folder.exists():
                self._trust(folder)
        self.salt = salt_file.read_bytes()
        if len(self.salt) != 32:
            raise StoreError("the salt file is not 32 bytes")
        return self

    @staticmethod
    def _trust(folder: Path) -> None:
        """Refuse a store another user could have written to, or a link into
        another folder: an entry is trusted because only this user can write it
        (docs/specs/2026-11-17-test-architecture.md, D14)."""
        parent = folder.parent.lstat()
        if parent.st_mode & 0o002 and not parent.st_mode & stat.S_ISVTX:
            raise StoreError(f"{folder.parent} can be written by anyone")
        status = folder.lstat()
        if folder.is_symlink() or not stat.S_ISDIR(status.st_mode):
            raise StoreError(f"{folder} is a link or not a folder")
        if hasattr(os, "getuid") and status.st_uid != os.getuid():
            raise StoreError(f"{folder} belongs to another user")
        if status.st_mode & 0o022:
            raise StoreError(f"{folder} can be written by another user")

    def lookup(self, key: str) -> dict[str, object] | None:
        """The entry for key; a missing, unreadable or inconsistent one is a miss."""
        return self._read(self.entries / f"{key}.json", lambda e: e.get("key") == key)

    def latest(self, name: str) -> dict[str, object] | None:
        return self._read(
            self.names / f"{_name_digest(name)}.json", lambda e: e.get("name") == name
        )

    def put(self, entry: dict[str, object]) -> None:
        data = json.dumps(entry, sort_keys=True).encode()
        key = str(entry["key"])
        _write_atomically(self.entries / f"{key}.json", data)
        _write_atomically(self.names / f"{_name_digest(str(entry['name']))}.json", data)

    def prune(self, now: float | None = None) -> None:
        """Remove entries past their retention and temporary files left behind."""
        current = time.time() if now is None else now
        for folder in (self.entries, self.names):
            self._trust(folder)
            for path in folder.iterdir():
                limit = TEMPORARY_SECONDS if path.name.endswith(".tmp") else None
                try:
                    age = current - path.stat().st_mtime
                    if age > (limit or RETENTION_SECONDS):
                        path.unlink()
                except OSError:
                    continue

    @staticmethod
    def _read(
        path: Path, consistent: Callable[[dict[str, object]], bool]
    ) -> dict[str, object] | None:
        try:
            entry = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if (
            not isinstance(entry, dict)
            or entry.get("version") != STORE_VERSION
            or not consistent(entry)
            or not isinstance(entry.get("components"), dict)
            or not _replayable(entry.get("result"))
        ):
            return None
        return entry


def _name_digest(name: str) -> str:
    return hashlib.sha256(name.encode()).hexdigest()[:32]


def _replayable(result: object) -> bool:
    """Whether a stored result has the shape `store_entry` writes. A result that
    did not pass is never replayed, whatever else the file says."""
    if not isinstance(result, dict) or result.get("passed") is not True:
        return False
    counts = result.get("test_counts")
    findings = result.get("findings")
    workers = result.get("workers")
    return (
        isinstance(result.get("duration_ms"), int)
        and isinstance(findings, list)
        and all(isinstance(each, dict) for each in findings)
        and (workers is None or (type(workers) is int and workers >= 1))
        and (counts is None or _clean_counts(counts))
    )


COUNT_FIELDS = frozenset({"total", "passed", "failed", "errors", "skipped"})


def _clean_counts(counts: object) -> bool:
    """Counts of a suite that ran at least one test to a pass, with exactly the
    fields `TestCounts` has: a hand-edited entry cannot show a skipped test as
    a pass, or crash the replay."""
    if not isinstance(counts, dict) or set(counts) != COUNT_FIELDS:
        return False
    if not all(type(value) is int and value >= 0 for value in counts.values()):
        return False
    return bool(
        counts["total"] >= 1
        and counts["failed"] == counts["errors"] == counts["skipped"] == 0
    )


def _mac(salt: bytes, *parts: str | bytes) -> str:
    digest = hmac.new(salt, digestmod=hashlib.sha256)
    for part in parts:
        data = part.encode() if isinstance(part, str) else part
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)
    return digest.hexdigest()


def _command(argv: Sequence[str], cwd: Path | None = None) -> str:
    try:
        done = subprocess.run(
            argv,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=TOOL_TIMEOUT_SECONDS,
            stdin=subprocess.DEVNULL,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "unavailable"
    return (
        f"{done.stdout.strip()}\n{done.stderr.strip()}"
        if done.returncode == 0
        else f"exit {done.returncode}"
    )


def _group(path: str) -> str:
    parts = path.split("/")
    if len(parts) == 1:
        return "."
    return "/".join(parts[:2]) if parts[0] in TWO_LEVEL_FOLDERS else parts[0]


def _file_digest(path: Path) -> tuple[str, str]:
    """A file's content digest, and its stat signature (modification time, size,
    inode). A link counts its target's text and, where the target is a file, its
    content: the content behind a link that leaves the checkout is an input."""
    try:
        status = path.lstat()
    except OSError:
        return "absent", "absent"
    signature = f"{status.st_mtime_ns}:{status.st_size}:{status.st_ino}"
    prefix = f"link:{os.readlink(path)}:" if path.is_symlink() else ""
    digest = hashlib.sha256()
    try:
        with path.open("rb") as stream:
            while block := stream.read(1 << 20):
                digest.update(block)
    except OSError:
        return f"{prefix}unreadable", signature
    return f"{prefix}{status.st_mode & 0o111 != 0}:{digest.hexdigest()}", signature


def _lines(output: bytes) -> list[str]:
    """NUL-separated names; a name that is not UTF-8 is kept byte for byte."""
    return [
        each for each in output.decode("utf-8", "surrogateescape").split("\0") if each
    ]


def _hidden_inputs(root: Path, tracked: set[str]) -> list[str]:
    """Ignored paths hidden by a `.gitignore` that Git does not track, or by no
    pattern a listing can name. Such a file is read by a check and is not in the
    key, so the run uses no cache. Ignored outputs named by a tracked
    `.gitignore` (build folders, installed packages) are not inputs."""
    ignored = subprocess.run(
        [
            "git",
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-per-directory=.gitignore",
            "--directory",
        ],
        cwd=root,
        capture_output=True,
        stdin=subprocess.DEVNULL,
        check=True,
    ).stdout
    if not ignored:
        return []
    shown = subprocess.run(
        ["git", "check-ignore", "-v", "-n", "-z", "--stdin"],
        cwd=root,
        input=ignored,
        capture_output=True,
        check=False,
    ).stdout
    fields = _lines_keeping_empty(shown)
    hidden: list[str] = []
    for index in range(0, len(fields) - 3, 4):
        source, _, _, path = fields[index : index + 4]
        # The run's own progress folder is not an input, and is excluded above.
        if RUN_STATE.startswith(path) or path.startswith(RUN_STATE):
            continue
        if source == "" or (
            Path(source).name == ".gitignore" and source not in tracked
        ):
            hidden.append(path)
    return hidden


def _lines_keeping_empty(output: bytes) -> list[str]:
    parts = output.decode("utf-8", "surrogateescape").split("\0")
    return parts[:-1] if parts and parts[-1] == "" else parts


def tree_state(root: Path, salt: bytes) -> tuple[dict[str, str], str]:
    """One digest per folder group of every file the checkout holds, and one
    for the index (which files Git tracks, with the staged content); with the
    run's stat signature, which is not in the key: a file edited while the run
    went on and put back has the same content but not the same signature.

    A file is in the tree when it is tracked or untracked and not ignored by a
    `.gitignore`. Ignored files are outputs and local state (installed
    packages, build folders, `.env`): packages are in `tools`, the rest is not
    an input of a check, and a check whose result depends on one is not
    cacheable. A nested repository, or an ignored path hidden by an untracked
    `.gitignore`, is an input the key cannot cover: the run uses no cache.
    """
    listed = _lines(
        subprocess.run(
            [
                "git",
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-per-directory=.gitignore",
            ],
            cwd=root,
            capture_output=True,
            stdin=subprocess.DEVNULL,
            check=True,
        ).stdout
    )
    nested = [each for each in listed if each.endswith("/")]
    if nested:
        raise UncacheableError(f"{nested[0]} is a repository inside the checkout")
    tracked = set(
        _lines(
            subprocess.run(
                ["git", "ls-files", "-z"],
                cwd=root,
                capture_output=True,
                stdin=subprocess.DEVNULL,
                check=True,
            ).stdout
        )
    )
    hidden = _hidden_inputs(root, tracked)
    if hidden:
        raise UncacheableError(
            f"{hidden[0]} is hidden by a .gitignore that Git does not track"
        )
    paths = sorted({each for each in listed if not each.startswith(RUN_STATE)})
    for each in paths:
        # pytest and the bundlers follow a link to a folder; a file inside it
        # is not a path of the listing, so its content would not be keyed.
        target = root / each
        if target.is_symlink() and target.is_dir():
            raise UncacheableError(f"{each} is a link to a folder")
    lines: dict[str, list[str]] = {}
    stats: list[str] = []
    for path in paths:
        digest, signature = _file_digest(root / path)
        lines.setdefault(_group(path), []).append(f"{path}\0{digest}")
        stats.append(f"{path}\0{signature}")
    components = {
        f"files:{group}": _mac(salt, *entries) for group, entries in lines.items()
    }
    index = subprocess.run(
        ["git", "ls-files", "-z", "--stage"],
        cwd=root,
        capture_output=True,
        stdin=subprocess.DEVNULL,
        check=True,
    ).stdout
    components["index"] = _mac(salt, index)
    return components, _mac(salt, *stats)


def tree_components(root: Path, salt: bytes) -> dict[str, str]:
    return tree_state(root, salt)[0]


def _git(root: Path, *arguments: str) -> str:
    return subprocess.run(
        ["git", *arguments],
        cwd=root,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=True,
    ).stdout


def history_component(root: Path, salt: bytes) -> str:
    try:
        head = _git(root, "rev-parse", "--verify", "HEAD").strip()
    except subprocess.CalledProcessError:
        head = "unborn"
    try:
        base = change_base(partial(_git, root)).strip()
    except (subprocess.CalledProcessError, ChangesError):
        # A checkout whose base cannot be named has no base to read from.
        base = "unknown"
    return _mac(salt, head, base)


def environment_component(salt: bytes, environment: Mapping[str, str]) -> str:
    return _mac(
        salt,
        *(
            part
            for name, value in sorted(environment.items())
            if not VOLATILE_ENVIRONMENT.match(name)
            for part in (name, value)
        ),
    )


def tools_component(root: Path, salt: bytes) -> str:
    """The tools and installed packages the checks run on."""
    commands = [
        ["node", "--version"],
        ["uv", "--version"],
        ["pnpm", "--version"],
        ["git", "--version"],
        ["docker", "version", "--format", "{{.Client.Version}} {{.Server.Version}}"],
        ["docker", "compose", "version", "--short"],
        ["docker-compose", "--version"],
    ]
    with ThreadPoolExecutor(max_workers=len(commands)) as pool:
        versions = list(pool.map(_command, commands))
    packages = sorted(
        f"{dist.metadata['Name']}=={dist.version}"
        for dist in importlib.metadata.distributions()
    )
    pnpm_lock = root / "node_modules/.pnpm/lock.yaml"
    installed = (
        hashlib.sha256(pnpm_lock.read_bytes()).hexdigest()
        if pnpm_lock.is_file()
        else "absent"
    )
    return _mac(
        salt,
        sys.version,
        platform.platform(),
        platform.machine(),
        *versions,
        installed,
        *packages,
    )


def image_ids(tags: Iterable[str]) -> dict[str, str]:
    """The id of each local image tag, `absent` for one that is not built."""
    found: dict[str, str] = {}
    for tag in sorted(set(tags)):
        if shutil.which("docker") is None:
            found[tag] = "no-docker"
            continue
        shown = _command(["docker", "image", "inspect", "--format", "{{.Id}}", tag])
        found[tag] = shown.splitlines()[0] if shown.startswith("sha256:") else "absent"
    return found


def today() -> str:
    return datetime.now(UTC).date().isoformat()


def external_component(salt: bytes) -> str:
    """The maintainer's private-terms list, which the public-repository guard
    reads from outside the checkout."""
    named = os.environ.get("MB_PRIVATE_TERMS_FILE")
    path = (
        Path(named)
        if named
        else Path.home() / ".config" / "metrics-book" / "private-terms.txt"
    )
    try:
        return _mac(salt, path.read_bytes())
    except OSError:
        return _mac(salt, "absent")


def run_state(root: Path, salt: bytes) -> tuple[dict[str, str], str]:
    """The components every check of a run shares, and the tree's signature."""
    tree, signature = tree_state(root, salt)
    return {
        **tree,
        "history": history_component(root, salt),
        "environment": environment_component(salt, os.environ),
        "tools": tools_component(root, salt),
        "external": external_component(salt),
        "date": today(),
        "checkout": _mac(salt, str(root.resolve())),
    }, signature


def run_components(root: Path, salt: bytes) -> dict[str, str]:
    return run_state(root, salt)[0]


def check_components(
    invocation: Invocation, salt: bytes, images: Mapping[str, str]
) -> dict[str, str]:
    tags = [
        value
        for name, value in invocation.environment.items()
        if IMAGE_VARIABLE.match(name)
    ]
    return {
        "check": _mac(
            salt,
            invocation.name,
            invocation.area,
            f"{invocation.deadline_seconds:g}",
            *invocation.argv,
            "\0environment",
            *(
                part
                for name, value in sorted(invocation.environment.items())
                for part in (name, value)
            ),
        ),
        "images": _mac(
            salt, *(part for tag in tags for part in (tag, images.get(tag, "absent")))
        ),
    }


def key_of(salt: bytes, components: Mapping[str, str]) -> str:
    return _mac(
        salt,
        *(part for name, value in sorted(components.items()) for part in (name, value)),
    )


def is_test_run(argv: Sequence[str]) -> bool:
    return "pytest" in argv or any(
        Path(token).name in {"vitest", "vitest.mjs"} for token in argv
    )


def not_replayable(invocation: Invocation, result: CheckResult) -> str | None:
    """Why a result is not kept, or None when it passed cleanly.

    A failure, a deadline, a stopped or partial run and a test suite with a
    skipped, failed or errored test are never replayed. A passing test suite
    must have counted its tests: no counts is no proof.
    """
    if not result.passed or result.exit_code != 0:
        return "the check did not pass"
    unclean = [
        str(finding.get("code"))
        for finding in result.findings
        if str(finding.get("code", "")).startswith(
            (codes.CHECK_DEADLINE, "check.docker_cleanup")
        )
    ]
    if unclean:
        return f"the check reported {unclean[0]}"
    if (result.partial_dataflow and result.partial_dataflow.get("count")) or (
        result.partial_parsing
    ):
        return "the check parsed only part of its input"
    if is_test_run(invocation.argv):
        counts = result.test_counts
        if counts is None:
            return "the test suite wrote no counts"
        if counts.total < 1 or counts.failed or counts.errors or counts.skipped:
            return "the test suite did not run every test to a pass"
    return None


def _store_entry(
    decision: Decision, result: CheckResult, run_id: str
) -> dict[str, object]:
    return {
        "version": STORE_VERSION,
        "key": decision.key,
        "name": result.name,
        "area": result.area,
        "run_id": run_id,
        "stored_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "components": dict(decision.components),
        "result": {
            "passed": True,
            "duration_ms": result.duration_ms,
            "cpu_ms": result.cpu_ms,
            "container_cpu_ms": result.container_cpu_ms,
            "workers": result.workers,
            "cost_slots": result.cost_slots,
            "findings": list(result.findings),
            "test_counts": (
                None
                if result.test_counts is None
                else {
                    "total": result.test_counts.total,
                    "passed": result.test_counts.passed,
                    "failed": result.test_counts.failed,
                    "errors": result.test_counts.errors,
                    "skipped": result.test_counts.skipped,
                }
            ),
        },
    }


def replay(decision: Decision, invocation: Invocation) -> CheckResult:
    """The result a hit shows: the stored counts and findings, no time spent."""
    assert decision.entry is not None
    stored = decision.entry["result"]
    assert isinstance(stored, dict)
    counts = stored.get("test_counts")
    return CheckResult(
        name=invocation.name,
        area=invocation.area,
        passed=True,
        duration_ms=0,
        output_tail="",
        exit_code=0,
        findings=tuple(stored["findings"]),
        junit_xml=None,
        cost_slots=0,
        workers=int(stored.get("workers") or 1),
        test_counts=TestCounts(**counts) if isinstance(counts, dict) else None,
        cache=decision.describe(),
    )


@dataclass(frozen=True)
class Unplanned:
    """Why a run uses no cache at all."""

    code: str
    reason: str


def global_bypass(
    *,
    no_cache: bool,
    project: bool,
    everything: bool,
    release: bool,
) -> Unplanned | None:
    if project or not everything:
        return Unplanned(
            codes.CHECK_CACHE_MODE,
            "only mb check --all in the core replays results; the light set, "
            "--area and a project always run",
        )
    if release:
        return Unplanned(
            codes.CHECK_CACHE_RELEASE,
            "a release run (MB_TEST_ROTATION=all) runs everything",
        )
    if no_cache:
        return Unplanned(codes.CHECK_CACHE_OFF, "--no-cache was given")
    return None


def bypass_reason(
    invocation: Invocation,
    *,
    conventions_evidence: frozenset[str],
    requested: frozenset[str],
    stage: str,
) -> Unplanned | None:
    """Why this check is never replayed, decided check by check.

    - The image stage builds images; its effect is on the Docker engine, not a
      result to replay.
    - A scanner reads advisory data, vulnerability databases or Git history that
      change without any file changing (osv, trivy, gitleaks) or whose rules
      are fetched; its green is true for a day at most.
    - A check that feeds the conventions review records evidence of which
      exceptions it used; a replay would make the review call them unused.
    - A check named with --only was asked for, so it runs.
    """
    if invocation.name == stage:
        return Unplanned(
            codes.CHECK_CACHE_STAGE,
            "it builds the test images, an effect on the Docker engine, not a result",
        )
    if invocation.area == "scanners":
        return Unplanned(
            codes.CHECK_CACHE_SCANNER,
            "a scanner reads advisory data, rules or Git history that change "
            "without a file changing",
        )
    if invocation.name in conventions_evidence:
        return Unplanned(
            codes.CHECK_CACHE_EVIDENCE,
            "it records which convention exceptions it used, for the review that "
            "runs after the checks",
        )
    if invocation.name in requested:
        return Unplanned(codes.CHECK_CACHE_REQUESTED, "it was named with --only")
    return None


@dataclass
class CachePlan:
    """The cache's decisions for one run, and what it stores when the run ends."""

    decisions: dict[str, Decision]
    unplanned: Unplanned | None = None
    store: Store | None = None
    components: dict[str, str] = field(default_factory=dict)
    signature: str = ""
    unavailable: str | None = None
    stored: list[str] = field(default_factory=list)
    not_stored: list[dict[str, str]] = field(default_factory=list)

    def demote_producers(self, planned: Sequence[Invocation]) -> None:
        """A check that writes a file another check reads (`astro sync` writes
        the types `tsc` reads) runs whenever a check that waits for it runs: the
        file is ignored, so the key does not cover it, and a replay would leave
        it as it was."""
        hits = {
            name
            for name, decision in self.decisions.items()
            if decision.status == "hit"
        }
        by_name = {each.name: each for each in planned}
        needed = [name for name in by_name if name not in hits]
        producers: set[str] = set()
        while needed:
            for name in by_name[needed.pop()].after:
                if name in hits and name not in producers:
                    producers.add(name)
                    needed.append(name)
        for name in producers:
            self.decisions[name] = replace(
                self.decisions[name],
                status="miss",
                code=CODE_MISS,
                reason="a check that reads its output runs",
                entry=None,
            )

    def split(
        self, planned: Sequence[Invocation]
    ) -> tuple[list[Invocation], list[CheckResult]]:
        """The checks that still run, and the results of those replayed. A check
        that waited for a replayed one no longer waits: it passed."""
        self.demote_producers(planned)
        hits = {
            name
            for name, decision in self.decisions.items()
            if decision.status == "hit"
        }
        replayed = [
            replay(self.decisions[each.name], each)
            for each in planned
            if each.name in hits
        ]
        remaining = [
            replace(each, after=each.after - hits) if each.after & hits else each
            for each in planned
            if each.name not in hits
        ]
        return remaining, replayed

    def annotate(self, result: CheckResult) -> CheckResult:
        """The result with the cache's decision for it, for --json."""
        decision = self.decisions.get(result.name)
        if decision is None or result.cache is not None:
            return result
        return replace(result, cache=decision.describe())

    def finish(
        self,
        planned: Sequence[Invocation],
        results: Sequence[CheckResult],
        run_id: str,
        root: Path,
    ) -> list[CheckResult]:
        """Store each result that passed cleanly, if no input changed during the
        run; returns the results with their decisions."""
        by_name = {each.name: each for each in planned}
        annotated = [self.annotate(each) for each in results]
        store = self.store
        if store is None:
            return annotated
        candidates = [
            each
            for each in results
            if each.name in by_name
            and (decision := self.decisions.get(each.name)) is not None
            and decision.status != "hit"
            and (decision.store or decision.status == "miss")
        ]
        if not candidates:
            return annotated
        try:
            after, signature = run_state(root, store.salt)
        except (OSError, subprocess.SubprocessError, UncacheableError):
            after, signature = {}, ""
        changed = sorted(
            name
            for name in {*self.components, *after}
            if self.components.get(name) != after.get(name)
        )
        if not changed and signature != self.signature:
            # The content is the same but a file was written while the run went
            # on, such as an edit that was put back: a check may have read it.
            changed = ["file timestamps"]
        stored_names: dict[str, str] = {}
        refused: dict[str, str] = {}
        images = image_ids(
            value
            for each in candidates
            for name, value in by_name[each.name].environment.items()
            if IMAGE_VARIABLE.match(name)
        )
        for result in candidates:
            invocation = by_name[result.name]
            decision = self.decisions[result.name]
            if changed:
                refused[result.name] = "inputs changed during the run: " + ", ".join(
                    changed[:5]
                )
                continue
            why = not_replayable(invocation, result)
            if why is not None:
                if result.passed:
                    refused[result.name] = why
                continue
            components = {
                **self.components,
                **check_components(invocation, store.salt, images),
            }
            stored = replace(
                decision, key=key_of(store.salt, components), components=components
            )
            try:
                store.put(_store_entry(stored, result, run_id))
            except (OSError, TypeError, ValueError) as error:
                refused[result.name] = f"the store refused it: {error}"
                continue
            stored_names[result.name] = str(stored.key)
        self.stored = sorted(stored_names)
        self.not_stored = [
            {"name": name, "reason": reason} for name, reason in sorted(refused.items())
        ]
        return [
            replace(
                each,
                cache={
                    **(each.cache or {}),
                    "stored": each.name in stored_names,
                    **(
                        {"stored_key": stored_names[each.name]}
                        if each.name in stored_names
                        else {}
                    ),
                    **(
                        {"not_stored": refused[each.name]}
                        if each.name in refused
                        else {}
                    ),
                },
            )
            if each.cache is not None and each.name in {*stored_names, *refused}
            else each
            for each in annotated
        ]

    def summary(self) -> dict[str, object]:
        """The run's cache totals for --json."""
        counts = {"hit": 0, "miss": 0, "bypass": 0}
        for decision in self.decisions.values():
            counts[decision.status] += 1
        saved = sum(
            int(result.get("duration_ms") or 0)
            for decision in self.decisions.values()
            if decision.status == "hit"
            and decision.entry is not None
            and isinstance(result := decision.entry.get("result"), dict)
        )
        return {
            "enabled": self.unplanned is None and self.store is not None,
            **(
                {"code": self.unplanned.code, "reason": self.unplanned.reason}
                if self.unplanned is not None
                else {}
            ),
            **(
                {
                    "code": CODE_UNAVAILABLE,
                    "reason": f"the cache cannot be used: {self.unavailable}",
                }
                if self.unavailable is not None
                else {}
            ),
            "store": str(self.store.directory) if self.store is not None else None,
            "hits": counts["hit"],
            "misses": counts["miss"],
            "bypassed": counts["bypass"],
            "saved_duration_ms": saved,
            "stored": self.stored,
            "not_stored": self.not_stored,
        }


def plan_cache(
    root: Path,
    planned: Sequence[Invocation],
    *,
    unplanned: Unplanned | None,
    conventions_evidence: frozenset[str],
    requested: frozenset[str],
    stage: str,
    directory: Path | None = None,
    read_only: bool = False,
) -> CachePlan:
    """Decide, for each planned check, hit, miss or bypass.

    Nothing here fails a run: a store that cannot be opened, or a checkout
    whose inputs cannot be read, turns the cache off and every check runs.
    """
    if unplanned is not None:
        # The light set, --area and a project keep the output they always had.
        return CachePlan(
            {}
            if unplanned.code == codes.CHECK_CACHE_MODE
            else _all_bypassed(planned, unplanned),
            unplanned,
        )
    try:
        store = Store(directory or default_directory()).open(read_only=read_only)
        if not read_only:
            store.prune()
        components, signature = run_state(root, store.salt)
    except (StoreError, OSError, subprocess.SubprocessError, UncacheableError) as error:
        return CachePlan(
            _all_bypassed(
                planned,
                Unplanned(CODE_UNAVAILABLE, f"the cache cannot be used: {error}"),
            ),
            None,
            unavailable=str(error),
        )
    images = image_ids(
        value
        for each in planned
        for name, value in each.environment.items()
        if IMAGE_VARIABLE.match(name)
    )
    decisions: dict[str, Decision] = {}
    for invocation in planned:
        decisions[invocation.name] = _decide(
            store,
            invocation,
            {**components, **check_components(invocation, store.salt, images)},
            bypass_reason(
                invocation,
                conventions_evidence=conventions_evidence,
                requested=requested,
                stage=stage,
            ),
        )
    plan = CachePlan(decisions, None, store, components, signature)
    plan.demote_producers(planned)
    return plan


def _all_bypassed(planned: Sequence[Invocation], why: Unplanned) -> dict[str, Decision]:
    return {
        each.name: Decision(each.name, "bypass", why.code, why.reason)
        for each in planned
    }


def _decide(
    store: Store,
    invocation: Invocation,
    components: dict[str, str],
    bypass: Unplanned | None,
) -> Decision:
    key = key_of(store.salt, components)
    last = store.latest(invocation.name)
    changed: tuple[str, ...] = ()
    before = last.get("components") if last is not None else None
    if isinstance(before, dict):
        changed = tuple(
            sorted(
                name
                for name in {*before, *components}
                if before.get(name) != components.get(name)
            )
        )
    if bypass is not None:
        return Decision(
            invocation.name,
            "bypass",
            bypass.code,
            bypass.reason,
            store=bypass.code == codes.CHECK_CACHE_REQUESTED,
            key=key,
            components=components,
        )
    entry = store.lookup(key)
    if entry is not None and is_test_run(invocation.argv):
        stored = entry["result"]
        if not isinstance(stored, dict) or stored.get("test_counts") is None:
            # A test suite's entry always carries its counts; one without is not ours.
            entry = None
    if entry is not None:
        return Decision(
            invocation.name,
            "hit",
            CODE_HIT,
            "every input matches a green run",
            key=key,
            entry=entry,
            components=components,
        )
    reason = (
        "no green run is recorded for this check"
        if last is None
        else "an input changed since the last green run"
    )
    return Decision(
        invocation.name,
        "miss",
        CODE_MISS,
        reason,
        key=key,
        changed_inputs=changed,
        components=components,
    )
