"""What `mb check` and `mb fmt` share: where they run and how they show results."""

import json
import os
import shutil
import sys
import time
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import asdict, replace
from datetime import datetime
from pathlib import Path
from threading import Event, Lock, Thread
from typing import NoReturn, TextIO

import typer

from metrics_book.checks.changes import ChangesError, repository_root
from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import (
    CheckResult,
    FinishObserver,
    Runner,
    StartObserver,
    TestCounts,
    completed_checks,
    format_result,
    is_replayed,
)
from metrics_book.checks.services import process_alive
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, refuse
from metrics_book.output.result import Check, Result, emit


@contextmanager
def sample_load() -> Iterator[list[float]]:
    samples = [os.getloadavg()[0]]
    stopped = Event()

    def sample() -> None:
        while not stopped.wait(60):
            samples.append(os.getloadavg()[0])

    thread = Thread(target=sample, daemon=True)
    thread.start()
    try:
        yield samples
    finally:
        stopped.set()
        thread.join()


def enter_repository_root() -> Path:
    """Moves to the root of the repository the command ran in.

    The file rules in `metrics_book.checks.files` expect to run from there.
    """
    try:
        root = repository_root(Path.cwd())
    except ChangesError as error:
        raise refuse(
            codes.REPOSITORY_NOT_FOUND, str(error), field="repository", exit_code=2
        ) from error
    os.chdir(root)
    return root


def run_planned(
    planned: Iterable[Invocation],
    runner: Runner,
    root: Path,
    *,
    json_output: bool,
    jobs: int = 1,
    prefix_output: bool = False,
    run_started: float | None = None,
    reap_created: bool = False,
    progress: Path | None = None,
    run_id: str = "",
    expected_seconds: Mapping[str, float] | None = None,
    expected_cpus: Mapping[str, float] | None = None,
    container_budget: float | None = None,
    collected: list[CheckResult] | None = None,
) -> list[CheckResult]:
    """Show completions immediately, returning results in plan order.

    `collected` receives each result as it completes, so a caller that is
    interrupted still holds what finished.

    With a progress file, each check appends a started line when it starts and
    its result the moment it ends, so a killed run keeps what it learned. With
    --json, stderr shows each start and end with seconds since the run began.
    Without --json, a progress file also shows what is running: on a terminal,
    one line under the results that is redrawn as checks start and end;
    otherwise, each start as a plain line on stderr.
    """
    results: dict[int, CheckResult] = {}
    on_start = on_finish = None
    planned = list(planned)
    running = None
    if progress is not None:
        planned = [
            _test_report(each, progress.parent / f"{run_id}-{index}.xml")
            for index, each in enumerate(planned)
        ]
        on_start, on_finish = _progress_observers(progress, run_id, log=json_output)
        if not json_output:
            running = RunningLine(
                sys.stdout if interactive(sys.stdout) else None,
                len(planned),
                time.perf_counter() if run_started is None else run_started,
            )
            on_start, on_finish = running.observe(on_start, on_finish)
    try:
        for index, outcome in completed_checks(
            planned,
            runner,
            root,
            jobs=jobs,
            run_started=run_started,
            reap_created=reap_created,
            on_start=on_start,
            on_finish=on_finish,
            expected_seconds=expected_seconds,
            expected_cpus=expected_cpus,
            container_budget=container_budget,
        ):
            results[index] = outcome
            if collected is not None:
                collected.append(outcome)
            if running is not None:
                running.echo(format_result(outcome, prefix=prefix_output))
            elif not json_output:
                typer.echo(format_result(outcome, prefix=prefix_output))
    finally:
        if running is not None:
            running.close()
    return [results[index] for index in sorted(results)]


def interactive(stream: TextIO) -> bool:
    """Whether a redrawn line suits the stream: a terminal that is not dumb."""
    try:
        return stream.isatty() and os.environ.get("TERM", "") != "dumb"
    except (AttributeError, ValueError):
        return False


class RunningLine:
    """Shows which checks are running while mb check runs.

    On a terminal, the last line names the running checks with how long each
    has run, and is redrawn each second and as checks start and end; results
    print above it. Without a terminal, each start is one plain line on
    stderr, and nothing is redrawn.
    """

    def __init__(self, terminal: TextIO | None, total: int, run_started: float):
        self.terminal = terminal
        self.total = total
        self.run_started = run_started
        self.running: dict[str, float] = {}
        self.done = 0
        self.lock = Lock()
        self.stopped = Event()
        self.shown = False
        self.ticker: Thread | None = None
        if terminal is not None:
            self.ticker = Thread(target=self._tick, daemon=True)
            self.ticker.start()

    def observe(
        self, on_start: StartObserver | None, on_finish: FinishObserver | None
    ) -> tuple[StartObserver, FinishObserver]:
        def started(invocation: Invocation, started_ms: int, order: int) -> None:
            if on_start is not None:
                on_start(invocation, started_ms, order)
            with self.lock:
                self.running[invocation.name] = time.perf_counter()
                if self.terminal is None:
                    with suppress(BrokenPipeError):
                        typer.echo(
                            f"[{started_ms / 1000:8.1f}s] start {invocation.name}",
                            err=True,
                        )
                else:
                    self._draw()

        def finished(result: CheckResult, stopped: bool) -> None:
            if on_finish is not None:
                on_finish(result, stopped)
            with self.lock:
                self.running.pop(result.name, None)
                self.done += 1
                if self.terminal is not None:
                    self._draw()

        return started, finished

    def echo(self, text: str) -> None:
        with self.lock:
            self._clear()
            typer.echo(text, file=self.terminal)
            if self.terminal is not None:
                self._draw()

    def close(self) -> None:
        self.stopped.set()
        if self.ticker is not None:
            self.ticker.join()
        with self.lock:
            self._clear()

    def _tick(self) -> None:
        while not self.stopped.wait(1):
            with self.lock:
                self._draw()

    def _clear(self) -> None:
        if self.terminal is not None and self.shown:
            self.terminal.write("\r\x1b[2K")
            self.terminal.flush()
            self.shown = False

    def _draw(self) -> None:
        if self.terminal is None or self.stopped.is_set():
            return
        now = time.perf_counter()
        names = ", ".join(
            f"{name} {now - since:.0f}s"
            for name, since in sorted(self.running.items(), key=lambda item: item[1])
        )
        line = (
            f"running {len(self.running)}, done {self.done} of {self.total},"
            f" {now - self.run_started:.0f}s" + (f": {names}" if names else "")
        )
        width = shutil.get_terminal_size().columns - 1
        if len(line) > width:
            line = line[: max(0, width - 3)] + "..."
        self.terminal.write("\r\x1b[2K" + line)
        self.terminal.flush()
        self.shown = True


def _progress_observers(
    progress: Path, run_id: str, *, log: bool
) -> tuple[StartObserver, FinishObserver]:
    # Finished checks write from worker threads; one line must never split another.
    lock = Lock()

    def record(entry: dict[str, object], line: str) -> None:
        with lock:
            append_progress(progress, run_id, entry)
        if log:
            # The progress file is the record; a closed log must not end the run.
            with suppress(BrokenPipeError):
                typer.echo(line, err=True)

    def on_start(invocation: Invocation, started_ms: int, start_order: int) -> None:
        record(
            {
                "status": "started",
                "name": invocation.name,
                "area": invocation.area,
                "weight": invocation.weight,
                **(
                    {"container_cpus": invocation.container_cpus}
                    if invocation.container_cpus
                    else {}
                ),
                "started_ms": started_ms,
                "start_order": start_order,
            },
            f"[{started_ms / 1000:8.1f}s] start {invocation.name}"
            f" (weight {invocation.weight}"
            + (
                f", containers {invocation.container_cpus:g} CPUs)"
                if invocation.container_cpus
                else ")"
            ),
        )

    def on_finish(result: CheckResult, stopped: bool) -> None:
        status = "passed" if result.passed else "stopped" if stopped else "failed"
        ended = (result.started_ms + result.duration_ms) / 1000
        measured = [
            value
            for value in (result.cpu_ms, result.container_cpu_ms)
            if value is not None
        ]
        cpu = f", cpu {sum(measured) / 1000:.1f}s" if measured else ""
        record(
            {
                **result_entry(result, result_check(result, codes.CHECK_RUN)),
                "status": status,
                "exit_code": result.exit_code,
                "duration_seconds": result.duration_ms / 1000,
            },
            f"[{ended:8.1f}s] end {result.name}: {status}"
            + (
                f" ({result.test_counts.describe()})"
                if result.test_counts is not None
                else ""
            )
            + f" after {result.duration_ms / 1000:.1f}s{cpu}",
        )

    return on_start, on_finish


def _test_report(invocation: Invocation, path: Path) -> Invocation:
    if "pytest" in invocation.argv or any(
        Path(token).name in {"vitest", "vitest.mjs"} for token in invocation.argv
    ):
        return replace(invocation, junit_xml=str(path))
    return invocation


def report(
    command: str,
    results: list[CheckResult],
    *,
    json_output: bool,
    results_key: str,
    code: str,
    nothing_to_do: str,
    changed: tuple[str, ...] = (),
    details: dict[str, object] | None = None,
) -> NoReturn:
    """Shows the results as one result document with --json, and exits 1 if any
    failed.

    Each check is a Check named for its area and tool, whose value is the
    milliseconds it took. Under results_key the entries keep their own keys
    (findings only where a check made some), with the Check's keys beside them.
    """
    checks = tuple(result_check(each, code) for each in results)
    entries = [
        result_entry(each, check) for each, check in zip(results, checks, strict=True)
    ]
    refusals: list[Refusal] = []
    for each, check in zip(results, checks, strict=True):
        if not check.passed:
            manifest_refusals = [
                Refusal(
                    str(finding["code"]),
                    str(finding["field"]),
                    (
                        None
                        if finding["code"] == codes.SECRETS_REFUSED
                        else str(finding["value"])
                        if finding["code"] == codes.REPORT_PREVIEW_ATTRIBUTES
                        else (
                            value
                            if isinstance(
                                value := finding.get("value"), (str, float, int)
                            )
                            else None
                        )
                        if finding["code"]
                        in {
                            codes.CONVENTIONS_EXCEPTION_UNUSED,
                            codes.WAREHOUSE_DROPS_INVALID,
                            codes.PROJECT_INPUT_TYPE,
                            codes.CHECK_DEADLINE,
                            codes.TEST_IMAGE_REFUSED,
                        }
                        else json.dumps(finding["value"])
                        if "value" in finding
                        else None
                    ),
                    str(finding["rule"]),
                    str(finding["suggestion"]),
                )
                for finding in each.findings
                if finding["code"]
                in {
                    codes.CHECK_DEADLINE,
                    codes.CONVENTIONS_EXCEPTION_UNUSED,
                    codes.TEST_IMAGE_REFUSED,
                    codes.PROJECT_ASSIGNMENTS_RETIRED,
                    codes.SECRETS_REFUSED,
                    codes.REPORT_PREVIEW_ATTRIBUTES,
                    codes.WAREHOUSE_DROPS_INVALID,
                    codes.PROJECT_INPUT_TYPE,
                }
                or str(finding["code"]).startswith("anonymous_")
                or (
                    str(finding["code"]).startswith("policy_tags.")
                    and finding["code"] != codes.POLICY_TAGS_DECLASSIFIED
                    and finding.get("severity") != "warning"
                )
            ]
            refusals.extend(manifest_refusals or [check.refusal()])
    last = max(results, key=lambda each: each.completed_at, default=None)
    result = Result(
        changed=changed,
        checks=checks,
        refusals=tuple(refusals),
        details={
            "passed": all(each.passed for each in results),
            results_key: entries,
            **(details or {}),
            **(
                {"critical_path": last.name if last else None}
                if command == "check"
                else {}
            ),
        },
    )
    text = "" if results else nothing_to_do
    emit(command, result, json_output=json_output, text=text, complaint="")


def result_check(result: CheckResult, code: str) -> Check:
    return Check(
        codes.CHECK_DEADLINE
        if any(
            finding.get("code") == codes.CHECK_DEADLINE for finding in result.findings
        )
        else code,
        f"{result.area}/{result.name}",
        result.duration_ms,
        "exits 0",
        result.passed,
    )


def result_entry(result: CheckResult, check: Check) -> dict[str, object]:
    return {
        **{
            key: value
            for key, value in asdict(result).items()
            if key not in {"completed_at", "exit_code"}
            and (key != "findings" or value)
            and (
                key
                not in {"partial_dataflow", "partial_parsing", "test_counts", "cache"}
                or value is not None
            )
        },
        **asdict(check),
    }


def append_progress(path: Path, run_id: str, entry: dict[str, object]) -> None:
    # Closing each append makes a completed check readable even if the run is stopped.
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"run_id": run_id, **entry}) + "\n")


def progress_run_id(started: datetime, pid: int) -> str:
    return f"{started:%Y%m%dT%H%M%SZ}-{pid:010d}"


def progress_in_use(path: Path) -> bool:
    if not process_alive(int(path.stem.rsplit("-", 1)[1])):
        return False
    try:
        with path.open("rb") as stream:
            # The final marker is short even when an earlier finding fills megabytes.
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell() - 4096))
            lines = stream.read().splitlines()
    except FileNotFoundError:
        return False
    if not lines:
        return True
    try:
        last = json.loads(lines[-1])
    except json.JSONDecodeError:
        # A live writer may still be appending the last JSON line.
        return True
    return not (isinstance(last, dict) and last.get("status") == "finished")


def total_tests(results: Iterable[CheckResult]) -> TestCounts | None:
    """The test counts of every test check added up; None when none ran."""
    counted = [each.test_counts for each in results if each.test_counts is not None]
    if not counted:
        return None
    return TestCounts(
        *(
            sum(getattr(each, field) for each in counted)
            for field in ("total", "passed", "failed", "errors", "skipped")
        )
    )


def summary_table(
    results: list[CheckResult], not_run: Iterable[str], duration_ms: int
) -> str:
    """One row per check in plan order: status, test counts and seconds.

    Plain text with no colour or redrawing, so a log reads the same as a
    terminal. A check that is not a test check shows `-` for its counts; one
    the run never started shows `not run`. The last line adds it all up.
    """
    header = ("check", "status", "passed", "failed", "errors", "skipped", "time")
    rows = [
        (
            each.name,
            ("cached" if is_replayed(each) else "pass") if each.passed else "FAIL",
            *(
                (
                    f"{each.test_counts.passed:,}",
                    f"{each.test_counts.failed:,}",
                    f"{each.test_counts.errors:,}",
                    f"{each.test_counts.skipped:,}",
                )
                if each.test_counts is not None
                else ("-",) * 4
            ),
            f"{each.duration_ms / 1000:.1f}s",
        )
        for each in results
    ]
    missing = list(not_run)
    rows += [(name, "not run", "", "", "", "", "") for name in missing]
    widths = [max(len(row[column]) for row in [header, *rows]) for column in range(7)]

    def line(row: tuple[str, ...]) -> str:
        cells = [
            cell.ljust(width) if column < 2 else cell.rjust(width)
            for column, (cell, width) in enumerate(zip(row, widths, strict=True))
        ]
        return "  ".join(cells).rstrip()

    failed = sum(not each.passed for each in results)
    cached = sum(map(is_replayed, results))
    status = ", ".join(
        part
        for part in (
            f"{len(results) - failed} passed",
            f"{cached} cached" if cached else "",
            f"{failed} failed" if failed else "",
            f"{len(missing)} not run" if missing else "",
        )
        if part
    )
    totals = total_tests(results)
    tests = f"; tests: {totals.describe()}" if totals is not None else ""
    checks = len(results) + len(missing)
    noun = "check" if checks == 1 else "checks"
    return "\n".join(
        [
            line(header),
            *map(line, rows),
            f"{checks} {noun}: {status}{tests}; {duration_ms / 1000:.1f}s",
        ]
    )
