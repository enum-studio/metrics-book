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
- the environment variables of the process, but for the session noise in
  `VOLATILE_ENVIRONMENT`;
- the UTC date, since a few results expire;
- the tool versions, the installed Python packages, pnpm's installed lock and,
  for a check that starts the test images, the id of each image;
- the checkout's own path.

The key is an HMAC under a random salt in the store, so no value, not even the
hash of an environment variable, is in the store; an entry names no secret.

Only a result that passed cleanly is kept: exit 0, no deadline, no cleanup
finding, and for a test suite, counts with nothing failed, errored or skipped.
A check that reads external advisory data, builds images or feeds the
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
# read any variable. PATH is out because it differs between a terminal and an
# app; the tools it finds are identified by version in the `tools` component.
VOLATILE_ENVIRONMENT = re.compile(
    r"^(?:_|__.*|PATH|PWD|OLDPWD|SHLVL|COLUMNS|LINES|TERM_SESSION_ID|"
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

    def open(self) -> "Store":
        try:
            for folder in (self.directory, self.entries, self.names):
                folder.mkdir(parents=True, exist_ok=True, mode=0o700)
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
    return (
        isinstance(result.get("duration_ms"), int)
        and isinstance(result.get("findings"), list)
        and (
            result.get("test_counts") is None or isinstance(result["test_counts"], dict)
        )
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


def _file_digest(path: Path) -> str:
    try:
        status = path.lstat()
    except OSError:
        return "absent"
    if path.is_symlink():
        return "link:" + os.readlink(path)
    digest = hashlib.sha256()
    try:
        with path.open("rb") as stream:
            while block := stream.read(1 << 20):
                digest.update(block)
    except OSError:
        return "unreadable"
    return f"{status.st_mode & 0o111 != 0}:{digest.hexdigest()}"


def tree_components(root: Path, salt: bytes) -> dict[str, str]:
    """One digest per folder group of every file the checkout holds, and one
    for the index (which files Git tracks, with the staged content).

    A file is in the tree when it is tracked or untracked and not ignored by a
    `.gitignore`. Ignored files are outputs and local state (installed
    packages, build folders, `.env`): packages are in `tools`, the rest is not
    an input of a check, and a check whose result depends on one is not
    cacheable.
    """
    listed = subprocess.run(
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
    ).stdout.decode()
    paths = sorted(
        {
            each
            for each in listed.split("\0")
            if each and each[-1] != "/" and not each.startswith(RUN_STATE)
        }
    )
    lines: dict[str, list[str]] = {}
    for path in paths:
        lines.setdefault(_group(path), []).append(
            f"{path}\0{_file_digest(root / path)}"
        )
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
    return components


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


def run_components(root: Path, salt: bytes) -> dict[str, str]:
    """The components every check of a run shares."""
    return {
        **tree_components(root, salt),
        "history": history_component(root, salt),
        "environment": environment_component(salt, os.environ),
        "tools": tools_component(root, salt),
        "date": today(),
        "checkout": _mac(salt, str(root.resolve())),
    }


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
    unavailable: str | None = None
    stored: list[str] = field(default_factory=list)
    not_stored: list[dict[str, str]] = field(default_factory=list)

    def split(
        self, planned: Sequence[Invocation]
    ) -> tuple[list[Invocation], list[CheckResult]]:
        """The checks that still run, and the results of those replayed. A check
        that waited for a replayed one no longer waits: it passed."""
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
            after = run_components(root, store.salt)
        except (OSError, subprocess.SubprocessError):
            after = {}
        changed = sorted(
            name
            for name in {*self.components, *after}
            if self.components.get(name) != after.get(name)
        )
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
                    "reason": f"the store cannot be used: {self.unavailable}",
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
        store = Store(directory or default_directory()).open()
        store.prune()
        components = run_components(root, store.salt)
    except (StoreError, OSError, subprocess.SubprocessError) as error:
        return CachePlan(
            _all_bypassed(
                planned,
                Unplanned(CODE_UNAVAILABLE, f"the store cannot be used: {error}"),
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
    return CachePlan(decisions, None, store, components)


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
