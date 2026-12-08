"""Best-effort CPU accounting for check-owned containers."""

import subprocess
import time
from collections.abc import Callable
from contextvars import ContextVar
from threading import Lock, Thread

from metrics_book.dev.test_resources import CHECK_RUN

# How long docker stats gets to exit on TERM before it is killed.
STOP_GRACE_SECONDS = 5


def _labels() -> dict[str, str]:
    result = subprocess.run(
        [
            "docker",
            "ps",
            "-a",
            "--filter",
            f"label={CHECK_RUN}",
            "--format",
            '{{.ID}}\t{{.Label "org.metrics-book.check-run"}}',
        ],
        capture_output=True,
        stdin=subprocess.DEVNULL,
        text=True,
        timeout=10,
        check=True,
    )
    return dict(line.split("\t", 1) for line in result.stdout.splitlines())


class ContainerCPU:
    def __init__(
        self,
        *,
        lookup: Callable[[], dict[str, str]] = _labels,
        started: float | None = None,
    ) -> None:
        self.reason: str | None = None
        self.lookup = lookup
        self.previous = time.monotonic() if started is None else started
        self.owners: dict[str, str | None] = {}
        self.names: dict[str, str] = {}
        self.totals: dict[str, float] = {}
        self.lock = Lock()
        self.process: subprocess.Popen[bytes] | None = None
        self.thread: Thread | None = None
        self.stopping = False

    def register(self, name: str, check_run: str) -> None:
        with self.lock:
            self.names[name] = check_run

    def sample(self, block: bytes, now: float) -> None:
        rows = [
            line.split("\t")
            for line in block.decode()
            .replace("\x1b[J", "")
            .replace("\x1b[K", "")
            .removeprefix("\x1b[H")
            .splitlines()
            if line
        ]
        samples: list[tuple[str, str, float]] = []
        for row in rows:
            if len(row) != 3 or (row[2] != "--" and not row[2].endswith("%")):
                raise ValueError(f"invalid docker stats row: {row!r}")
            identifier, name, percent = row
            if percent != "--":
                samples.append((identifier, name, float(percent[:-1])))
        unknown = {row[0] for row in rows} - self.owners.keys()
        if unknown:
            labels = self.lookup()
            self.owners.update(
                {identifier: labels.get(identifier) for identifier in unknown}
            )
        elapsed = now - self.previous
        self.previous = now
        with self.lock:
            for identifier, name, cpu_percent in samples:
                owner = self.owners[identifier] or self.names.get(name)
                if owner is not None:
                    self.totals[owner] = self.totals.get(owner, 0) + (
                        cpu_percent / 100 * elapsed * 1000
                    )

    def total(self, check_run: str) -> int | None:
        with self.lock:
            if self.reason is not None or (
                self.process is not None and self.process.poll() is not None
            ):
                return None
            return round(self.totals.get(check_run, 0))

    def start(self) -> None:
        try:
            self.process = subprocess.Popen(
                ["docker", "stats", "--format", "{{.ID}}\t{{.Name}}\t{{.CPUPerc}}"],
                stdout=subprocess.PIPE,
                stdin=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except OSError as error:
            self.reason = str(error)
            return
        self.thread = Thread(target=self._read, name="check-container-cpu")
        self.thread.start()

    def _read(self) -> None:
        assert self.process is not None and self.process.stdout is not None
        block = b""
        timestamp = self.previous
        try:
            for line in self.process.stdout:
                parts = line.split(b"\x1b[H")
                block += parts[0]
                for part in parts[1:]:
                    if block:
                        self.sample(block, timestamp)
                    block, timestamp = b"", time.monotonic()
                    block += part
            if block:
                self.sample(block, timestamp)
            if not self.stopping:
                self.reason = f"docker stats exited ({self.process.wait()})"
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            self.reason = str(error)

    def stop(self) -> None:
        self.stopping = True
        if self.process is not None:
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=STOP_GRACE_SECONDS)
                except subprocess.TimeoutExpired:
                    # A docker CLI waiting on a busy daemon can ignore TERM;
                    # an unbounded wait here hung every commit hook.
                    self.process.kill()
            else:
                self.reason = (
                    self.reason or f"docker stats exited ({self.process.returncode})"
                )
            self.process.wait()
        if self.thread is not None:
            self.thread.join()
        if self.process is not None and self.process.stdout is not None:
            self.process.stdout.close()


current: ContextVar[ContainerCPU | None] = ContextVar("container_cpu", default=None)


def progress_status(reason: str | None) -> dict[str, str]:
    if reason is not None:
        return {"container_cpu": f"unavailable: {reason}"}
    return {}
