"""Running one command and timing it.

The commands take a Runner so tests can hand them a fake.
"""

import hashlib
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from concurrent.futures import (
    FIRST_COMPLETED,
    CancelledError,
    Future,
    ThreadPoolExecutor,
    wait,
)
from contextlib import suppress
from contextvars import ContextVar, copy_context
from dataclasses import dataclass, replace
from datetime import datetime
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, current_thread, main_thread
from typing import Literal
from uuid import uuid4
from xml.etree import ElementTree

import defusedxml
import defusedxml.ElementTree

from metrics_book.checks import container_cpu
from metrics_book.checks.changes import ChangesError
from metrics_book.checks.findings import render_finding, split_findings
from metrics_book.checks.registry import (
    CHECK_DEADLINE_SECONDS,
    TEST_IMAGE_CHECK,
    Invocation,
    with_option,
    with_soft_dependencies,
)
from metrics_book.checks.registry import Outcome as Outcome
from metrics_book.checks.tools import ToolUnavailableError, config_snapshot, resolve
from metrics_book.checks.verdict import failure_reason
from metrics_book.dbt_packages import package_git_environment
from metrics_book.dev.test_resources import cleanup_resources
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.secrets.manifest import CORE_MANIFEST, read_entries
from metrics_book.secrets.redact import redact

OUTPUT_TAIL_LINES = 40
_environment: ContextVar[Mapping[str, str] | None] = ContextVar(
    "check_environment", default=None
)
_deadline_at: ContextVar[float | None] = ContextVar("check_deadline_at", default=None)


def child_environment() -> dict[str, str]:
    """The environment of every process mb check starts, without Git's repository.

    A Git hook runs mb check with GIT_INDEX_FILE, and on some paths GIT_DIR and
    GIT_WORK_TREE, naming the commit being made. A test's own git, or dbt deps
    cloning a package, would write into that index. mb check reads the staged
    files itself before any check starts, and a check finds its repository from
    its folder. Many of these processes need no Git, such as the formatter
    mb templates runs, so a host without Git is no refusal here; the
    repository variables are dropped all the same.
    """
    return package_git_environment(git_required=False)


# A stopped check gets TERM, then KILL after this many seconds, so a test suite
# can write its report first. A stop then skips the waits for late Docker
# creation and a failed check's cleanup, so its result lands within a
# supervisor's 20 seconds between TERM and KILL.
STOP_GRACE_SECONDS = 10

# A check the ledger expects under this many seconds starts before the long ones.
SHORT_CHECK_SECONDS = 120


# One slot is one test worker on the host plus the containers it starts.
# Estimated, not yet measured per slot: on 22 Nov a full run at 32 slots on a
# 64 GiB Mac whose Docker VM held 39 GiB pushed 9 GiB into swap, so the 25 GiB
# beside the VM needed about 34 GiB, about 1 GiB a slot. Half again for margin.
# Containers used 0.7 GiB idle; the engine figure only binds on a small VM.
SLOT_HOST_MIB = 1536
SLOT_ENGINE_MIB = 2048


Engine = Literal["vm", "shared", "separate", "none"]


@dataclass(frozen=True)
class Budget:
    """The default slot budget and the measurements it was chosen from."""

    slots: int
    cpus: int
    """The lower of the engine's and the host's CPUs."""
    host_memory_mib: int
    engine_memory_mib: int | None
    """None when no engine answers, or it reports no memory."""
    engine: Engine
    """Where the engine's memory comes from: "vm" (a VM on this host, such as
    Docker Desktop, which takes its memory from the host), "shared" (Linux on
    this host), "separate" (a remote engine) or "none"."""
    limited_by: str
    """The field that set the budget: cpus, host_memory_mib or engine_memory_mib."""
    cpu_source: str = "host"


def budget_for(
    cpus: int,
    host_memory_mib: int,
    engine_memory_mib: int | None,
    *,
    engine: Engine,
    cpu_source: str = "host",
) -> Budget:
    """At most one slot per CPU, and no more than memory holds.

    A VM engine takes its memory from the host, so host workers get what is
    left. On Linux, workers and containers share the host's memory.
    """
    limits = {"cpus": cpus}
    if engine_memory_mib is None:
        limits["host_memory_mib"] = host_memory_mib // SLOT_HOST_MIB
    elif engine == "vm":
        left = host_memory_mib - engine_memory_mib
        limits["host_memory_mib"] = left // SLOT_HOST_MIB
        limits["engine_memory_mib"] = engine_memory_mib // SLOT_ENGINE_MIB
    elif engine == "shared":
        limits["host_memory_mib"] = host_memory_mib // (SLOT_HOST_MIB + SLOT_ENGINE_MIB)
    else:
        limits["host_memory_mib"] = host_memory_mib // SLOT_HOST_MIB
        limits["engine_memory_mib"] = engine_memory_mib // SLOT_ENGINE_MIB
    limited_by = min(limits, key=lambda name: limits[name])
    return Budget(
        slots=max(1, limits[limited_by]),
        cpus=cpus,
        host_memory_mib=host_memory_mib,
        engine_memory_mib=engine_memory_mib,
        engine=engine if engine_memory_mib is not None else "none",
        limited_by=limited_by,
        cpu_source=cpu_source,
    )


def engine_placement(engine_memory_mib: int, host_memory_mib: int) -> Engine:
    # tcp:// and ssh:// engines are other machines; a local engine on Linux shares
    # the host. Elsewhere it is a VM, unless it holds more memory than the host.
    if os.environ.get("DOCKER_HOST", "").startswith(("tcp://", "ssh://")):
        return "separate"
    # One expression, so mypy on either platform sees no unreachable statement.
    elsewhere: Engine = "vm" if engine_memory_mib < host_memory_mib else "separate"
    return "shared" if sys.platform == "linux" else elsewhere


def usable_cpus(root: Path = Path("/sys/fs/cgroup")) -> tuple[int, str]:
    if sys.platform == "linux":
        cpus = max(1, len(os.sched_getaffinity(0)))
        try:
            if (root / "cpu.max").exists():
                quota, period = (root / "cpu.max").read_text().split()
            else:
                quota = (root / "cpu/cpu.cfs_quota_us").read_text().strip()
                period = (root / "cpu/cpu.cfs_period_us").read_text().strip()
            if quota != "max" and int(quota) > 0 and int(period) > 0:
                limited = max(1, math.ceil(int(quota) / int(period)))
                if limited < cpus:
                    return limited, "cgroup"
        except (OSError, ValueError):
            pass  # Without a readable CPU controller, affinity is the only limit.
        return cpus, "affinity"
    else:
        # An else, not a fall-through: mypy skips the branch of a platform
        # check it is not checking, but flags a statement after one.
        return max(1, os.cpu_count() or 1), "host"


def inherited_cpus() -> int | None:
    """The CPUs a parent mb check gave this run through MB_CHECK_CPUS."""
    if (value := os.environ.get("MB_CHECK_CPUS")) is None:
        return None
    try:
        inherited = int(value)
    except ValueError:
        inherited = 0
    if inherited < 1:
        raise refuse(
            codes.USAGE,
            "MB_CHECK_CPUS must be a positive integer",
            field="MB_CHECK_CPUS",
            value=value,
            suggestion="Set MB_CHECK_CPUS=1",
            exit_code=2,
        )
    return inherited


def default_budget() -> Budget:
    host_memory_mib = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") // 2**20
    host_cpus, source = usable_cpus()
    inherited = inherited_cpus()
    if inherited is not None and inherited < host_cpus:
        host_cpus, source = inherited, "inherited"
    try:
        result = subprocess.run(
            ["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        result = None
    # The answer is one line of two numbers; a warning may sit beside it.
    found = (
        re.search(r"^(\d+) (\d+)$", result.stdout, re.MULTILINE)
        if result is not None and result.returncode == 0
        else None
    )
    if found is None or int(found[1]) < 1:
        # A stopped or absent engine leaves the host as the whole machine.
        return budget_for(
            host_cpus, host_memory_mib, None, engine="none", cpu_source=source
        )
    memory = int(found[2]) // 2**20 or None
    return budget_for(
        min(int(found[1]), host_cpus),
        host_memory_mib,
        memory,
        engine="none" if memory is None else engine_placement(memory, host_memory_mib),
        cpu_source="engine" if int(found[1]) < host_cpus else source,
    )


Runner = Callable[[Sequence[str], Path], Outcome]


class _ProcessGroups:
    def __init__(self) -> None:
        self.lock = Lock()
        self.running: set[subprocess.Popen[str]] = set()
        self.cancelled = False

    def stop(self) -> None:
        with self.lock:
            self.cancelled = True
            running = tuple(self.running)
        for process in running:
            # macOS refuses with EPERM, not ESRCH, once only zombies remain.
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGTERM)
        deadline = time.monotonic() + STOP_GRACE_SECONDS
        for process in running:
            with suppress(subprocess.TimeoutExpired):
                process.wait(timeout=max(0, deadline - time.monotonic()))
        for process in running:
            # A child can outlive its group leader, including after SIGTERM.
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()


_process_groups: ContextVar[_ProcessGroups | None] = ContextVar(
    "check_process_groups", default=None
)
# A stopped check's Docker cleanup, run once its result is recorded.
_cleanup_after_result: ContextVar[Callable[[], object] | None] = ContextVar(
    "check_cleanup_after_result", default=None
)


@dataclass(frozen=True)
class TestCounts:
    """A test check's cases by outcome, read from its junit report.

    An xfail counts as skipped, as junit records it. A case that failed and
    then errored in teardown counts once, as failed.
    """

    __test__ = False  # pytest: not a test class.

    total: int
    passed: int
    failed: int
    errors: int
    skipped: int

    def describe(self) -> str:
        """`2 failed, 410 passed, 3 skipped`: nonzero outcomes, problems first."""
        parts = [
            f"{count:,} {label}"
            for count, label in (
                (self.failed, "failed"),
                (self.errors, "errors" if self.errors != 1 else "error"),
                (self.passed, "passed"),
                (self.skipped, "skipped"),
            )
            if count
        ]
        return ", ".join(parts) or "no tests"


def count_tests(cases: Iterable[ElementTree.Element]) -> TestCounts:
    """Counts a junit report's test cases by outcome.

    pytest and Vitest both write one testcase element per test, with a
    failure, error or skipped child when it did not pass.
    """
    passed = failed = errors = skipped = 0
    for case in cases:
        outcomes = {child.tag for child in case}
        if "failure" in outcomes:
            failed += 1
        elif "error" in outcomes:
            errors += 1
        elif "skipped" in outcomes:
            skipped += 1
        else:
            passed += 1
    total = passed + failed + errors + skipped
    return TestCounts(total, passed, failed, errors, skipped)


@dataclass(frozen=True)
class CheckResult:
    name: str
    area: str
    passed: bool
    duration_ms: int
    output_tail: str
    exit_code: int | None
    started_ms: int = 0
    # The position in which the scheduler started this check, from 0.
    start_order: int = 0
    # Preserve completion order when rounded timeline values tie.
    completed_at: float = 0
    findings: tuple[dict[str, object], ...] = ()
    """What the check found, in full, when it prints findings (checks/findings.py)."""

    partial_dataflow: dict[str, object] | None = None
    partial_parsing: int | None = None
    junit_xml: str | None = None
    cpu_ms: int | None = None
    container_cpu_ms: int | None = None
    container_cpu_reason: str | None = None
    cost_slots: int = 1
    workers: int = 1
    # A test check's counts from its junit report; None for other checks and
    # when the suite wrote no report, such as a crash before it started.
    test_counts: TestCounts | None = None
    # What the result cache did for this check: its status, code and key, and for
    # a replayed result the run it came from (checks/result_cache.py).
    cache: dict[str, object] | None = None


class _CPUProcess(subprocess.Popen[str]):
    cpu_ms: int | None = None

    # communicate() and wait() reap through _try_wait, under _waitpid_lock.
    def _try_wait(self, wait_flags: int) -> tuple[int, int]:
        try:
            pid, status, usage = os.wait4(self.pid, wait_flags)
            if pid == self.pid:
                self.cpu_ms = round((usage.ru_utime + usage.ru_stime) * 1000)
        except ChildProcessError:
            pid, status = self.pid, 0
        return pid, status


def subprocess_runner(argv: Sequence[str], cwd: Path) -> Outcome:
    from metrics_book.checks.semgrep import refuse_source_bytes, retry_dataflow

    if argv[0] == "semgrep" and shutil.which("docker") is not None:
        refusal = refuse_source_bytes(cwd)
        if refusal is not None:
            return refusal
    if (
        tuple(argv[:2]) == ("trivy", "config")
        and "--help" not in argv
        and shutil.which("docker") is not None
    ):
        # Other checks write and delete files in the checkout meanwhile.
        try:
            with config_snapshot(cwd) as snapshot:
                return _subprocess_runner(argv, cwd, source=snapshot)
        except RefusalError as error:
            why = error.refusals[0]
            return Outcome(
                1,
                f"{why.code}: {why.rule}; {why.suggestion}",
                started=False,
            )
        except OSError as error:
            return Outcome(
                1,
                f"Trivy could not copy the checkout to scan it: {error}",
                started=False,
            )
    first = _subprocess_runner(argv, cwd)
    return (
        retry_dataflow(first, argv, cwd, _subprocess_runner)
        if (argv[0] == "semgrep" and first.started)
        else first
    )


def _subprocess_runner(
    argv: Sequence[str], cwd: Path, *, source: Path | None = None
) -> Outcome:
    """Run argv in cwd; a scanner sees source in place of cwd when given.

    A command that cannot start fails with its reason.
    """
    deadline = _deadline_at.get() or time.perf_counter() + CHECK_DEADLINE_SECONDS
    try:
        command = resolve(argv, cwd, source=source)
    except (ToolUnavailableError, ChangesError) as unavailable:
        return Outcome(1, str(unavailable), started=False)
    if time.perf_counter() >= deadline:
        return Outcome(
            1,
            "Deadline expired before process start",
            started=False,
            deadline_exceeded=True,
        )
    container = None
    auto_remove = completed = detached = False
    if command[:2] == ["docker", "run"]:
        switches = {
            "--rm",
            "--init",
            "--read-only",
            "--privileged",
            "--detach",
            "--interactive",
            "--tty",
            "--publish-all",
            "--oom-kill-disable",
            "--sig-proxy",
            "--disable-content-trust",
            "--no-healthcheck",
            "--use-api-socket",
            "--help",
            "--quiet",
        }
        image, named = 2, False
        while image < len(command) and command[image].startswith("-"):
            option = command[image]
            if option == "--":
                image += 1
                break
            named |= option == "--name" or option.startswith("--name=")
            if option.split("=", 1)[0] == "--rm":
                auto_remove = option.split("=", 1)[-1] in (
                    "--rm",
                    "1",
                    "t",
                    "T",
                    "true",
                    "TRUE",
                    "True",
                )
            if option.split("=", 1)[0] == "--detach":
                detached = option not in (
                    "--detach=false",
                    "--detach=False",
                    "--detach=0",
                )
            consumed = 1
            if option.startswith("--"):
                consumed = 1 if "=" in option or option in switches else 2
            else:
                for index, short in enumerate(option[1:]):
                    detached |= short == "d"
                    if short not in "ditPq":
                        consumed = 2 if index == len(option) - 2 else 1
                        break
            image += consumed
        if not named:
            container = _container_prefix(cwd) + uuid4().hex
            command[2:2] = ["--name", container]
    groups = _process_groups.get() or _ProcessGroups()
    environment = {**child_environment(), **(_environment.get() or {})}
    sampler = container_cpu.current.get()
    check_run = environment.get("MB_CHECK_DOCKER_RUN_ID")
    if container and sampler is not None and check_run is not None:
        sampler.register(container, check_run)
    try:
        with groups.lock:
            if groups.cancelled:
                raise CancelledError()
            process = _CPUProcess(
                command,
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                start_new_session=True,
                env=environment,
            )
            groups.running.add(process)
    except FileNotFoundError:
        return Outcome(1, f"{command[0]}: command not found", started=False)
    deadline_exceeded = False
    try:
        try:
            output, stderr = process.communicate(
                timeout=max(0, deadline - time.perf_counter())
            )
            completed = (
                process.returncode not in (125, 126, 127) and process.returncode >= 0
            )
        except subprocess.TimeoutExpired:
            deadline_exceeded = True
            output, stderr = _terminate(process)
    except BaseException:
        groups.stop()
        raise
    finally:
        with groups.lock:
            groups.running.discard(process)
        if container and not (
            auto_remove and completed and not detached and not groups.cancelled
        ):
            remove_container(
                container,
                environment=environment,
                # A stop skips the wait for late creation so the result lands
                # before a supervisor's KILL; the next run reaps what is created.
                grace_seconds=30
                if (deadline_exceeded or process.returncode < 0)
                and not groups.cancelled
                else 0,
            )
    return Outcome(
        process.wait(timeout=1),
        output,
        stderr,
        deadline_exceeded=deadline_exceeded,
        cpu_ms=process.cpu_ms,
    )


def _terminate(process: subprocess.Popen[str]) -> tuple[str, str]:
    """TERM the check's group, so a suite writes its report, then KILL what is left."""
    for sig, seconds in (
        (signal.SIGTERM, STOP_GRACE_SECONDS),
        (signal.SIGKILL, 0.5),
    ):
        # macOS refuses with EPERM, not ESRCH, once only zombies remain.
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(process.pid, sig)
        try:
            output, stderr = process.communicate(timeout=seconds)
        except subprocess.TimeoutExpired as error:
            timed_out = error
        else:
            # A child can outlive its group leader, including after SIGTERM.
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)
            return output, stderr
    # A descendant can leave the group while keeping our pipes open.
    for pipe in (process.stdout, process.stderr):
        if pipe is not None:
            pipe.close()
    return (
        (timed_out.output or b"").decode(errors="replace"),
        (timed_out.stderr or b"").decode(errors="replace"),
    )


def remove_container(
    container: str,
    *,
    environment: Mapping[str, str] | None = None,
    grace_seconds: float = 0,
    force: bool = True,
    deadline_at: float | None = None,
) -> None:
    deadline = time.monotonic() + 600
    if deadline_at is not None:
        deadline = min(deadline, deadline_at)
    _wait_for_creation(container, grace_seconds, deadline, environment)
    cleanup = _container_command(
        ["docker", "rm", *(["--force"] if force else []), "--volumes", container],
        container,
        deadline,
        environment,
    )
    if not cleanup.returncode or _container_missing(cleanup):
        return
    if not force and _container_status(container, deadline, environment) != "created":
        return
    if not (
        "removal of container" in cleanup.stderr
        and "is already in progress" in cleanup.stderr
    ):
        raise _cleanup_failure(container, cleanup.stderr)
    while _container_status(container, deadline, environment) is not None:
        time.sleep(min(1, max(0, deadline - time.monotonic())))


def _wait_for_creation(
    container: str,
    grace_seconds: float,
    deadline: float,
    environment: Mapping[str, str] | None,
) -> None:
    grace_until = time.monotonic() + grace_seconds
    while time.monotonic() < grace_until:
        if _container_status(container, deadline, environment) is not None:
            return
        time.sleep(min(1, max(0, grace_until - time.monotonic())))


def _container_status(
    container: str, deadline: float, environment: Mapping[str, str] | None
) -> str | None:
    status = _container_command(
        ["docker", "container", "inspect", "--format", "{{.State.Status}}", container],
        container,
        deadline,
        environment,
    )
    if _container_missing(status):
        return None
    if status.returncode:
        raise _cleanup_failure(container, status.stderr)
    return status.stdout.strip()


def _container_missing(result: subprocess.CompletedProcess[str]) -> bool:
    return "No such container" in result.stderr or "No such object" in result.stderr


def _container_prefix(cwd: Path) -> str:
    cwd = cwd.resolve()
    fingerprint = hashlib.sha256(str(cwd).encode()).hexdigest()[:16]
    name = re.sub(r"[^a-zA-Z0-9_.-]", "-", cwd.name)
    return f"mb-{name}-check-{fingerprint}-"


def _container_command(
    command: Sequence[str],
    name: str,
    deadline: float,
    environment: Mapping[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=max(0, deadline - time.monotonic()),
            check=False,
            env=environment,
            start_new_session=True,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise _cleanup_failure(name, error) from error


def _reap_created_containers(cwd: Path) -> None:
    if shutil.which("docker") is None:
        return
    # Legacy leftovers stay for a person to remove; only this prefix is owned.
    prefix = _container_prefix(cwd)
    deadline = time.monotonic() + 600
    inventory = _container_command(
        [
            "docker",
            "ps",
            "-a",
            "--filter=status=created",
            "--filter=name=" + prefix,
            "--format",
            "{{.Names}}\t{{.State}}\t{{.CreatedAt}}",
        ],
        prefix,
        deadline,
    )
    if inventory.returncode:
        return
    failures: list[str] = []
    for row in inventory.stdout.splitlines():
        name = prefix
        if time.monotonic() >= deadline:
            failures.append(str(_cleanup_failure(prefix, "cleanup deadline expired")))
            break
        try:
            name, state, created = row.split("\t", 2)
            if state != "created" or not re.fullmatch(
                re.escape(prefix) + "[0-9a-f]{32}", name
            ):
                continue
            stamp = datetime.strptime(created.rsplit(" ", 1)[0], "%Y-%m-%d %H:%M:%S %z")
            if stamp.timestamp() >= time.time() - 600:
                continue
            remove_container(name, force=False, deadline_at=deadline)
        except ValueError:
            failures.append(str(_cleanup_failure(name, "invalid container inventory")))
        except ToolUnavailableError as error:
            failures.append(str(error))
    if failures:
        raise ToolUnavailableError("\n".join(failures))


def _cleanup_failure(container: str, error: object) -> ToolUnavailableError:
    message = f"scanner_cleanup_failed: {container}: {error}"
    print(message, file=sys.stderr, flush=True)
    return ToolUnavailableError(message)


def tail(output: str, lines: int = OUTPUT_TAIL_LINES) -> str:
    return "\n".join(output.rstrip().splitlines()[-lines:])


def run_checks(
    invocations: Iterable[Invocation],
    runner: Runner,
    cwd: Path,
    *,
    jobs: int = 1,
    reap_created: bool = False,
) -> Iterator[CheckResult]:
    """Run independent checks concurrently, yielding results in plan order."""
    waiting: dict[int, CheckResult] = {}
    next_index = 0
    for index, result in completed_checks(
        invocations, runner, cwd, jobs=jobs, reap_created=reap_created
    ):
        waiting[index] = result
        while next_index in waiting:
            yield waiting.pop(next_index)
            next_index += 1
    yield from (waiting[index] for index in sorted(waiting))


StartObserver = Callable[[Invocation, int, int], None]
FinishObserver = Callable[[CheckResult, bool], None]


def completed_checks(
    invocations: Iterable[Invocation],
    runner: Runner,
    cwd: Path,
    *,
    jobs: int = 1,
    run_started: float | None = None,
    reap_created: bool = False,
    on_start: StartObserver | None = None,
    on_finish: FinishObserver | None = None,
    expected_seconds: Mapping[str, float] | None = None,
    expected_cpus: Mapping[str, float] | None = None,
    container_budget: float | None = None,
) -> Iterator[tuple[int, CheckResult]]:
    """Yield each check's result as it completes.

    With expected_seconds (check name to seconds), checks expected under
    SHORT_CHECK_SECONDS start first, then the rest longest first;
    a check without an entry follows the known ones, heavier first. When the
    next check in that order does not fit in the free slots, it holds the slots
    it needs, all running ones when it is heavier than the budget, and a
    later check starts only if it is expected to end before they free; a
    check without an entry never starts past the hold.

    expected_cpus maps checks to busy CPUs per measured worker. Admission costs
    scale with granted workers, rounded up and capped at jobs.

    container_budget caps the container CPUs of running checks: a check with
    container_cpus waits while its own and the running ones pass the budget,
    and starts alone when it is heavier. Later container checks queue behind
    a waiting one; checks without containers keep starting.

    on_start gets (invocation, started_ms, start_order) just before a
    check starts. on_finish gets (result, stopped) in the worker thread
    as soon as the check ends, also while a stop waits for running checks;
    stopped is true once the run is being stopped.
    """
    with TemporaryDirectory(prefix="mb-check-") as temporary:
        sampler = None
        if runner is subprocess_runner:
            sampler = container_cpu.ContainerCPU()
            if shutil.which("docker") is not None:
                sampler.start()
            else:
                sampler.reason = "docker CLI not found"
        token = container_cpu.current.set(sampler)
        pool = ThreadPoolExecutor(max_workers=jobs)
        groups = _ProcessGroups()
        handlers = (
            {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGHUP)}
            if current_thread() is main_thread()
            else {}
        )
        for sig in handlers:
            signal.signal(sig, signal.default_int_handler)
        try:
            yield from _schedule(
                invocations,
                runner,
                cwd,
                jobs,
                temporary,
                pool,
                groups,
                time.perf_counter() if run_started is None else run_started,
                reap_created,
                on_start,
                on_finish,
                expected_seconds,
                expected_cpus,
                container_budget,
            )
        except BaseException:
            groups.stop()
            raise
        finally:
            try:
                pool.shutdown(cancel_futures=True)
            finally:
                try:
                    if sampler is not None:
                        sampler.stop()
                finally:
                    container_cpu.current.reset(token)
                for sig, handler in handlers.items():
                    signal.signal(sig, handler)


def _start_rank(
    expected_seconds: Mapping[str, float] | None, entry: tuple[int, Invocation]
) -> tuple[int, float]:
    invocation = entry[1]
    if invocation.name == TEST_IMAGE_CHECK.name:
        return (-1, 0)
    if expected_seconds is None:
        return (0, -invocation.weight)
    seconds = expected_seconds.get(invocation.name)
    if seconds is not None and seconds < SHORT_CHECK_SECONDS:
        return (1, -invocation.weight)
    if seconds is not None:
        return (2, -seconds)
    return (3, -invocation.weight)


def _slots_free_at(
    ends: Iterable[tuple[float | None, int]], needed: int
) -> float | None:
    """When running checks, given as (expected end, cost), free `needed` slots.

    None when a check without an expected end is among those that must finish.
    """
    freed = 0
    for end, cost_slots in sorted(
        ends, key=lambda each: math.inf if each[0] is None else each[0]
    ):
        if end is None:
            return None
        freed += cost_slots
        if freed >= needed:
            return end
    return None


def check_cost(
    invocation: Invocation, jobs: int, expected_cpus: Mapping[str, float] | None
) -> int:
    """The slots a check occupies: its workers, or its measured busy CPUs."""
    expected = None if expected_cpus is None else expected_cpus.get(invocation.name)
    return (
        invocation.weight
        if expected is None
        else min(max(1, math.ceil(expected * invocation.weight)), jobs)
    )


CONTAINER_HEADROOM = 2.0
"""Container CPUs admission counts per busy CPU a check measured."""


def container_cost(
    invocation: Invocation, expected_cpus: Mapping[str, float] | None
) -> float:
    """The container CPUs admission counts for a check.

    A suite declares the CPU limits of every container its workers start, which
    only cap a burst: the 8 December gate measured 0.5 to 2.4 CPUs for shards
    that declare 17.8, so one such shard filled the budget. A check with a
    measured busy-CPU figure counts CONTAINER_HEADROOM times that instead, never
    more than its limits. A check without one counts its limits.
    """
    expected = None if expected_cpus is None else expected_cpus.get(invocation.name)
    if expected is None or invocation.container_cpus <= 0:
        return invocation.container_cpus
    return min(
        invocation.container_cpus, CONTAINER_HEADROOM * expected * invocation.weight
    )


@dataclass(frozen=True)
class _Running:
    """A running check as admission sees it."""

    cost_slots: int
    container_cpus: float
    resources: frozenset[str]
    expected_end: float | None


@dataclass(frozen=True)
class _Admission:
    starts: list[tuple[int, Invocation]]
    dropped: list[tuple[int, Invocation]]


def _admit(
    pending: Sequence[tuple[int, Invocation]],
    running: Sequence[_Running],
    completed: Mapping[str, bool],
    *,
    jobs: int,
    cost: Callable[[Invocation], int],
    container_budget: float | None,
    expected_seconds: Mapping[str, float] | None,
    now: float,
    containers_of: Callable[[Invocation], float] = lambda each: each.container_cpus,
) -> _Admission:
    """Which pending checks start now, in order, and which are dropped.

    A check whose dependency failed is dropped. A check that starts containers
    waits while the running checks' container CPUs and its own pass the
    container budget, unless no running check starts containers; once one
    waits, later container checks wait behind it and checks without
    containers keep starting. Slots, the hold and resources then apply as
    completed_checks describes.
    """
    running = list(running)
    done = dict(completed)
    starts: list[tuple[int, Invocation]] = []
    dropped: list[tuple[int, Invocation]] = []
    occupied = sum(each.cost_slots for each in running)
    held: frozenset[str] = frozenset().union(*(each.resources for each in running))
    containers = sum(each.container_cpus for each in running)
    holding = containers_held = False
    hold_until: float | None = None
    for entry in pending:
        invocation = entry[1]
        if any(done.get(name) is False for name in invocation.after):
            dropped.append(entry)
            done[invocation.name] = False
            continue
        if not invocation.after <= done.keys():
            continue
        container_cpus = containers_of(invocation)
        if (
            container_budget is not None
            and container_cpus > 0
            and (
                containers_held
                or (containers > 0 and containers + container_cpus > container_budget)
            )
        ):
            containers_held = True
            continue
        seconds = (
            None if expected_seconds is None else expected_seconds.get(invocation.name)
        )
        cost_slots = cost(invocation)
        if running and occupied + cost_slots > jobs:
            if expected_seconds is not None and not holding:
                holding = True
                hold_until = _slots_free_at(
                    ((each.expected_end, each.cost_slots) for each in running),
                    min(occupied + cost_slots - jobs, occupied),
                )
            continue
        if holding and (
            hold_until is None or seconds is None or now + seconds > hold_until
        ):
            continue
        if not held.isdisjoint(invocation.resources):
            continue
        starts.append(entry)
        running.append(
            _Running(
                cost_slots,
                container_cpus,
                invocation.resources,
                None if seconds is None else now + seconds,
            )
        )
        held |= invocation.resources
        occupied += cost_slots
        containers += container_cpus
    return _Admission(starts, dropped)


def _ordered(
    invocations: Iterable[Invocation], expected_seconds: Mapping[str, float] | None
) -> list[tuple[int, Invocation]]:
    pending = sorted(
        enumerate(with_soft_dependencies(list(invocations))),
        key=partial(_start_rank, expected_seconds),
    )
    names = {each.name for _, each in pending}
    for _, each in pending:
        if missing := each.after - names:
            raise ValueError(f"{each.name}: unplanned dependencies: {sorted(missing)}")
    return pending


def _schedule(
    invocations: Iterable[Invocation],
    runner: Runner,
    cwd: Path,
    jobs: int,
    temporary: str,
    pool: ThreadPoolExecutor,
    groups: _ProcessGroups,
    started: float,
    reap_created: bool,
    on_start: StartObserver | None,
    on_finish: FinishObserver | None,
    expected_seconds: Mapping[str, float] | None,
    expected_cpus: Mapping[str, float] | None,
    container_budget: float | None,
) -> Iterator[tuple[int, CheckResult]]:
    cost = partial(check_cost, jobs=jobs, expected_cpus=expected_cpus)
    containers_of = partial(container_cost, expected_cpus=expected_cpus)
    pending = _ordered(invocations, expected_seconds)
    completed: dict[str, bool] = {}
    if reap_created and runner is subprocess_runner:
        cleanup_started = time.perf_counter()
        try:
            _reap_created_containers(cwd)
        except ToolUnavailableError as error:
            yield (
                len(pending),
                CheckResult(
                    "scanner_cleanup",
                    "scanners",
                    False,
                    int((time.perf_counter() - cleanup_started) * 1000),
                    str(error),
                    exit_code=None,
                    started_ms=int((cleanup_started - started) * 1000),
                    completed_at=time.perf_counter(),
                ),
            )
    running: dict[Future[CheckResult], tuple[int, Invocation]] = {}
    expected_ends: dict[Future[CheckResult], float | None] = {}
    start_order = 0
    while pending or running:
        now = time.perf_counter()
        admission = _admit(
            pending,
            [
                _Running(
                    cost(item),
                    containers_of(item),
                    item.resources,
                    expected_ends[future],
                )
                for future, (_, item) in running.items()
            ],
            completed,
            jobs=jobs,
            cost=cost,
            container_budget=container_budget,
            expected_seconds=expected_seconds,
            now=now,
            containers_of=containers_of,
        )
        for entry in admission.dropped:
            pending.remove(entry)
            completed[entry[1].name] = False
        for entry in admission.starts:
            pending.remove(entry)
            index, invocation = entry
            seconds = (
                None
                if expected_seconds is None
                else expected_seconds.get(invocation.name)
            )
            cost_slots = cost(invocation)
            if "pytest" in invocation.argv:
                position = invocation.argv.index("pytest") + 1
                invocation = replace(
                    invocation,
                    argv=(
                        *invocation.argv[:position],
                        "--basetemp",
                        str(Path(temporary) / str(index)),
                        *invocation.argv[position:],
                    ),
                )
            share = max(1, cost_slots // invocation.weight)
            share = min(share, inherited_cpus() or share)
            invocation = replace(
                invocation,
                environment={**invocation.environment, "MB_CHECK_CPUS": str(share)},
            )
            context = copy_context()
            context.run(_process_groups.set, groups)
            if on_start is not None:
                elapsed_ms = round((time.perf_counter() - started) * 1000)
                on_start(invocation, elapsed_ms, start_order)
            submitted = pool.submit(
                context.run,
                _observed_check,
                invocation,
                runner,
                cwd,
                started,
                start_order,
                groups,
                on_finish,
                cost_slots,
            )
            running[submitted] = (index, invocation)
            expected_ends[submitted] = None if seconds is None else now + seconds
            start_order += 1
        if not running:
            if pending:
                if admission.dropped:
                    continue
                raise ValueError("check dependencies contain a cycle")
            break
        finished, _ = wait(running, return_when=FIRST_COMPLETED)
        for future in sorted(finished, key=lambda each: each.result().completed_at):
            index, invocation = running.pop(future)
            del expected_ends[future]
            completed[invocation.name] = future.result().passed
            yield index, future.result()


def _observed_check(
    invocation: Invocation,
    runner: Runner,
    cwd: Path,
    run_started: float,
    start_order: int,
    groups: _ProcessGroups,
    on_finish: FinishObserver | None,
    cost_slots: int,
) -> CheckResult:
    result = replace(
        _run_check(invocation, runner, cwd, run_started, start_order),
        cost_slots=cost_slots,
        workers=invocation.weight,
    )
    cleanup = _cleanup_after_result.get()
    _cleanup_after_result.set(None)
    try:
        if on_finish is not None:
            on_finish(result, groups.cancelled)
    finally:
        if cleanup is not None:
            cleanup()
    return result


def _cleanup_check(checkout: Path, check_run: str, marker: Path) -> None:
    if not cleanup_resources(checkout, check_run_id=check_run):
        marker.unlink()


def _run_check(
    invocation: Invocation,
    runner: Runner,
    cwd: Path,
    run_started: float,
    start_order: int,
) -> CheckResult:
    if invocation.junit_xml:
        with TemporaryDirectory(prefix="mb-check-junit-") as directory:
            raw = Path(directory) / "report.xml"
            options = (
                (f"--junitxml={raw}",)
                if "pytest" in invocation.argv
                else ("--reporter=junit", f"--outputFile.junit={raw}")
            )
            try:
                return _collect_check(
                    replace(invocation, argv=with_option(invocation.argv, *options)),
                    runner,
                    cwd,
                    run_started,
                    start_order,
                    raw,
                )
            finally:
                raw.unlink(missing_ok=True)
    return _collect_check(invocation, runner, cwd, run_started, start_order)


def _collect_check(
    invocation: Invocation,
    runner: Runner,
    cwd: Path,
    run_started: float,
    start_order: int,
    raw_report: Path | None = None,
) -> CheckResult:
    started = time.perf_counter()
    _deadline_at.set(started + invocation.deadline_seconds)
    check_run = uuid4().hex
    token = _environment.set(
        {**invocation.environment, "MB_CHECK_DOCKER_RUN_ID": check_run}
    )
    environment = {**os.environ, **invocation.environment}
    checkout_value = environment.get("MB_TEST_DOCKER_CHECKOUT", str(cwd.resolve()))
    checkout = Path(checkout_value)
    kept: tuple[str, ...] = ()
    # A deadline can wait up to 30 seconds per Docker-using check for late creation.
    grace_seconds = 30
    ended_cleanly = False
    try:
        if not checkout.is_absolute() or str(checkout.resolve()) != checkout_value:
            kept = ("MB_TEST_DOCKER_CHECKOUT must be absolute and resolved",)
            outcome = Outcome(1, kept[0], started=False)
        else:
            outcome = runner(invocation.argv, cwd)
        grace_seconds = 30 if outcome.deadline_exceeded or outcome.exit_code < 0 else 0
        ended_cleanly = outcome.exit_code == 0 and not outcome.deadline_exceeded
    except ToolUnavailableError as error:
        outcome = Outcome(1, str(error), started=False)
    finally:
        _environment.reset(token)
        elapsed = time.perf_counter() - started
        expired = elapsed >= invocation.deadline_seconds
        marker = checkout / ".metrics_book/state/check-docker" / check_run
        groups = _process_groups.get()
        stopped = groups is not None and groups.cancelled and not ended_cleanly
        deferred = not kept and marker.exists() and stopped
        if deferred:
            # The result must land before a supervisor's KILL, and this cleanup
            # can wait minutes for its lock, so it runs after the result. A
            # KILL can still cut it short; a later session then removes what
            # its owner left.
            _cleanup_after_result.set(
                partial(_cleanup_check, checkout, check_run, marker)
            )
        elif not kept and marker.exists():
            if grace_seconds:
                # The daemon can finish creation after the killed Docker client exits.
                time.sleep(grace_seconds)
            kept = cleanup_resources(checkout, check_run_id=check_run)
            if not kept:
                marker.unlink()
    expired |= outcome.deadline_exceeded
    cpu_ms = outcome.cpu_ms if runner is subprocess_runner else None
    if outcome.started and invocation.postprocess is not None:
        outcome = invocation.postprocess(
            outcome.output, outcome.stderr, outcome.exit_code, cwd
        )
    duration_ms = round((time.perf_counter() - started) * 1000)
    output = "\n".join(filter(None, (outcome.output, outcome.stderr)))
    names = {secret.name for secret in read_entries(CORE_MANIFEST, core=True)}
    names.update(
        name
        for name in environment
        if name.startswith(("SOURCES__", "DESTINATION__", "DBT_ENV_SECRET_"))
    )
    values = tuple(environment[name] for name in names if environment.get(name))
    output = redact(output, values)
    reason = failure_reason(invocation.argv, outcome.exit_code, output)
    findings, output = split_findings(output)
    if kept:
        findings += (
            dict(
                code="check.docker_cleanup",
                field=invocation.name,
                file=invocation.name,
                line=0,
                value=kept,
                what="Docker cleanup kept: " + ", ".join(kept),
                rule="Check-owned Docker resources must be removed",
                suggestion="Retry cleanup for the retained check marker",
            ),
        )
    if deferred:
        findings += (
            dict(
                code="check.docker_cleanup_deferred",
                field=invocation.name,
                file=invocation.name,
                line=0,
                value=check_run,
                what="Docker cleanup runs after this result: the run was stopped",
                rule="A stopped check records its result before its Docker cleanup",
                suggestion="None needed; a later session removes what a KILL left",
            ),
        )
    if expired:
        seconds = elapsed
        rule = f"Each check must finish within {invocation.deadline_seconds:g} seconds"
        findings += (
            {
                "code": codes.CHECK_DEADLINE,
                "field": invocation.name,
                "value": seconds,
                "rule": rule,
                "file": invocation.name,
                "line": 0,
                "what": f"check.deadline: {seconds:.3f} seconds; {rule}",
                "suggestion": "Share setup or parallelize this check",
            },
        )
        expired = True
    if findings:
        output = "\n".join([output, *map(render_finding, findings)])
    if reason is not None:
        output = f"{output.rstrip()}\n{reason}"
    tests = None
    if invocation.junit_xml and raw_report is not None:
        try:
            tree = defusedxml.ElementTree.parse(raw_report)
            written = True
        except (
            FileNotFoundError,
            ElementTree.ParseError,
            defusedxml.DefusedXmlException,
        ):
            suite = ElementTree.Element("testsuite", name=invocation.name)
            traces = [each for each in findings if "traceback" in each]
            for each in traces or [{"what": invocation.name, "traceback": output}]:
                case = ElementTree.SubElement(suite, "testcase", name=str(each["what"]))
                if expired or outcome.exit_code != 0:
                    ElementTree.SubElement(case, "failure").text = str(
                        each["traceback"]
                    )
            tree = ElementTree.ElementTree(suite)
            # A stand-in for a missing report counts no tests.
            written = False
        for suite in tree.iter("testsuite"):
            for case in suite.findall("testcase"):
                # pytest writes the test a stop interrupted as a bare, nameless
                # case, which a junit reader would count as passed. Its node id
                # is in the check's test_interrupted findings.
                if "name" not in case.attrib and not list(case):
                    case.set("name", "interrupted")
                    ElementTree.SubElement(
                        case, "error"
                    ).text = "The check was stopped before this test finished"
                    for count in ("tests", "errors"):
                        suite.set(count, str(int(suite.get(count, "0")) + 1))
        if written:
            tests = count_tests(tree.iter("testcase"))
        for node in tree.iter():
            node.text = redact(node.text or "", values)
            node.tail = redact(node.tail or "", values)
            node.attrib.update(
                {key: redact(value, values) for key, value in node.attrib.items()}
            )
        destination = Path(invocation.junit_xml)
        temporary = destination.with_name(f".{destination.name}.{uuid4().hex}.tmp")
        try:
            with os.fdopen(
                os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
            ) as report:
                tree.write(report, encoding="utf-8")
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    return CheckResult(
        completed_at=time.perf_counter(),
        exit_code=outcome.exit_code if outcome.started else None,
        name=invocation.name,
        area=invocation.area,
        passed=not expired and not kept and outcome.exit_code == 0 and reason is None,
        started_ms=round((started - run_started) * 1000),
        start_order=start_order,
        duration_ms=duration_ms,
        output_tail=tail(output),
        findings=findings,
        partial_dataflow=outcome.partial_dataflow,
        partial_parsing=outcome.partial_parsing,
        junit_xml=invocation.junit_xml,
        cpu_ms=cpu_ms,
        container_cpu_ms=(
            sampler.total(check_run)
            if (sampler := container_cpu.current.get()) is not None
            else None
        ),
        container_cpu_reason=sampler.reason if sampler is not None else None,
        test_counts=tests,
    )


def is_replayed(result: CheckResult) -> bool:
    """Whether the result came from the cache of an earlier green run."""
    return result.cache is not None and result.cache.get("status") == "hit"


def format_result(result: CheckResult, *, prefix: bool = False) -> str:
    """One line with pass or fail and the duration.

    A failure shows the end of its output. A pass shows any findings.
    """
    line = (
        f"{'pass' if result.passed else 'FAIL'}  "
        f"{'' if prefix else result.name + '  '}{result.area}  "
        f"{result.duration_ms / 1000:.1f}s"
    )
    if result.cache is not None and is_replayed(result):
        line += f"  cached from run {result.cache.get('from_run')}"
    if result.test_counts is not None:
        line += f"  tests: {result.test_counts.describe()}"
    partial_count = result.partial_dataflow
    if partial_count and partial_count["count"]:
        line += (
            f"  partial dataflow: {partial_count['count']}"
            f"; files: {partial_count['files']}"
        )
    lines = [line]
    if result.output_tail and (not result.passed or result.partial_dataflow):
        lines.extend(f"    {text}" for text in result.output_tail.splitlines())
    elif result.passed:
        lines.extend(
            f"    {text}"
            for finding in result.findings
            for text in render_finding(finding).splitlines()
        )
    rendered = "\n".join(f"{result.name}: {text}" if prefix else text for text in lines)
    return rendered.encode("utf-8", errors="backslashreplace").decode("utf-8")
