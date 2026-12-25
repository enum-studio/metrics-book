"""Running docker and git, behind one seam so a test sees the commands."""

import json
import os
import selectors
import shlex
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import IO, Protocol, cast, overload

from metrics_book.dbt_packages import validate_lock
from metrics_book.dev import DevError
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, as_refusal

BUILD_OUTPUT_LOCK = threading.Lock()
# The docker builds of this process that run now and were not told to stop.
RUNNING_BUILDS: set[subprocess.Popen[str]] = set()


def stop_builds() -> None:
    """Ask each running docker build to stop, once: asked again and again, docker
    quits at once instead of ending its build first."""
    for build in tuple(RUNNING_BUILDS):
        RUNNING_BUILDS.discard(build)
        build.terminate()


@contextmanager
def terminate_interrupts() -> Iterator[None]:
    """SIGTERM stops the docker builds started here the way an interrupt does. By
    default it ends mb alone, and its builds run on."""
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    previous = signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        yield
    finally:
        signal.signal(signal.SIGTERM, previous)


class CaptureTimeoutError(DevError):
    """A captured command exceeded its allowed wait."""


class CaptureTooLargeError(DevError):
    """A captured command wrote more than its allowed size and was stopped."""


@dataclass(frozen=True)
class ComposeCommand(Sequence[str]):
    argv: tuple[str, ...]
    preflight: tuple[str, ...]
    env_files: tuple[Path, ...]

    @overload
    def __getitem__(self, index: int) -> str: ...

    @overload
    def __getitem__(self, index: slice) -> list[str]: ...

    def __getitem__(self, index: int | slice) -> str | list[str]:
        return list(self.argv)[index]

    def __len__(self) -> int:
        return len(self.argv)


class Executor(Protocol):
    def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
        """Runs argv with env added to this process's, its output on stderr.

        Stdout stays free for what the command itself prints, which `--json`
        needs to be one document. Raises DevError when argv exits non-zero.
        """
        ...

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float | None = None,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        """Capture stdout; Compose failures withhold stderr from refusals."""
        ...

    def capture_bytes(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        *,
        most: int,
        timeout: float,
    ) -> bytes:
        """Stdout's bytes, at most `most` of them; stderr is discarded.

        Stops argv and raises CaptureTooLargeError as soon as it writes more.
        """
        ...


@dataclass(frozen=True)
class EnvironmentExecutor:
    executor: Executor
    environment: Mapping[str, str]

    def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
        self.executor.run(argv, cwd, {**env, **self.environment})

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float | None = None,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        return self.executor.capture(
            argv,
            cwd,
            {**(env or {}), **self.environment},
            timeout=timeout,
            stdin=stdin,
            refusals=refusals,
        )

    def capture_bytes(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        *,
        most: int,
        timeout: float,
    ) -> bytes:
        return self.executor.capture_bytes(
            argv, cwd, {**env, **self.environment}, most=most, timeout=timeout
        )


class SubprocessExecutor:
    @staticmethod
    def environment(extra: Mapping[str, str]) -> dict[str, str]:
        # Ambient credentials must not override this checkout's bootstrap file.
        return {
            **{
                name: value
                for name, value in os.environ.items()
                if name
                not in {
                    "MONITORING_API_KEY",
                    "GATUS_TOKEN",
                    "ALERT_SMTP_PASSWORD",
                    "ALERT_SLACK_WEBHOOK_URL",
                    "ALERT_WEBHOOK_URL",
                }
            },
            **extra,
        }

    def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
        from metrics_book.dev.test_resources import owned_arguments

        if len(argv) > 1 and argv[0] == "docker" and argv[1] == "build":
            argv = ["docker", *owned_arguments(tuple(argv[1:]))]
        try:
            self._preflight(argv, cwd, env)
            building = (
                len(argv) > 1 and Path(argv[0]).name == "docker" and argv[1] == "build"
            )
            if building and any(Path(arg).name == "jobs.Dockerfile" for arg in argv):
                try:
                    validate_lock(cwd)
                except ProjectError as error:
                    raise as_refusal(error, exit_code=1) from error
            with subprocess.Popen(
                argv,
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                env=self.environment(env),
                stdout=subprocess.PIPE if building else sys.stderr,
                stderr=subprocess.STDOUT if building else None,
                text=True,
                errors="replace",
            ) as process:
                if building:
                    RUNNING_BUILDS.add(process)
                try:
                    output, _ = process.communicate()
                except BaseException:
                    # As subprocess.run does when it is interrupted.
                    process.kill()
                    raise
                finally:
                    RUNNING_BUILDS.discard(process)
        except FileNotFoundError as error:
            raise DevError(f"{argv[0]} is not installed or not on PATH") from error
        if building:
            # Images build side by side: each one's output stays in one piece.
            with BUILD_OUTPUT_LOCK:
                sys.stderr.write(output)
        if process.returncode != 0:
            raise DevError(
                f"{' '.join(argv[:2])} exited with {process.returncode}; "
                "its output is above",
                field="process.exit_code",
                value=process.returncode,
                suggestion="Read the child diagnostics above, "
                "correct the configuration and retry",
                output="\n".join(output.splitlines()[-60:]) if building else "",
            )

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float | None = None,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        try:
            self._preflight(argv, cwd, env or {})
            completed = subprocess.run(
                argv,
                cwd=cwd,
                stdin=subprocess.DEVNULL if stdin is None else None,
                input=stdin,
                env=self.environment(env or {}),
                capture_output=True,
                text=True,
                errors="replace",
                check=False,
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            raise CaptureTimeoutError(
                "The local command timed out.",
                suggestion="Check the local Docker engine before retrying.",
            ) from None
        except FileNotFoundError as error:
            raise DevError(f"{argv[0]} is not installed or not on PATH") from error
        if completed.returncode != 0:
            if completed.returncode == 1 and refusals:
                try:
                    document = json.loads(completed.stdout)
                except ValueError:
                    document = None
                for refusal in refusals:
                    if isinstance(document, dict) and document.get("refusals") == [
                        asdict(refusal)
                    ]:
                        raise RefusalError([refusal])
            if isinstance(argv, ComposeCommand) or refusals:
                raise DevError(
                    f"The local command exited with {completed.returncode}",
                    field="process.exit_code",
                    value=completed.returncode,
                    suggestion="Run mb dev logs <service>; if an exec request failed, "
                    "ask a person to rerun that request locally to inspect its stderr",
                )
            raise DevError(
                f"{' '.join(argv)} failed: {completed.stderr.strip()}",
                field="process.exit_code",
                value=completed.returncode,
                suggestion="Correct the configuration using "
                "the child diagnostics and retry",
                output=completed.stdout,
            )
        return completed.stdout

    def capture_bytes(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        *,
        most: int,
        timeout: float,
    ) -> bytes:
        read = bytearray()
        try:
            self._preflight(argv, cwd, env)
            deadline = time.monotonic() + timeout
            with (
                subprocess.Popen(
                    argv,
                    cwd=cwd,
                    stdin=subprocess.DEVNULL,
                    env=self.environment(env),
                    stdout=subprocess.PIPE,
                    # Never read, so no value in it can reach an error.
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                ) as process,
                selectors.DefaultSelector() as waiting,
            ):
                try:
                    stdout = cast(IO[bytes], process.stdout)
                    waiting.register(stdout, selectors.EVENT_READ)
                    while len(read) <= most:
                        if not waiting.select(max(0, deadline - time.monotonic())):
                            raise subprocess.TimeoutExpired(argv[0], timeout)
                        chunk = stdout.read(min(65536, most + 1 - len(read)))
                        if not chunk:
                            break
                        read += chunk
                    if len(read) > most:
                        raise CaptureTooLargeError(
                            f"The local command wrote more than {most} bytes "
                            "and was stopped."
                        )
                    process.wait(max(0, deadline - time.monotonic()))
                except BaseException:
                    process.kill()
                    raise
        except subprocess.TimeoutExpired:
            raise CaptureTimeoutError(
                "The local command timed out.",
                suggestion="Check the local Docker engine before retrying.",
            ) from None
        except FileNotFoundError as error:
            raise DevError(f"{argv[0]} is not installed or not on PATH") from error
        if process.returncode != 0:
            raise DevError(
                f"The local command exited with {process.returncode}",
                field="process.exit_code",
                value=process.returncode,
                suggestion="Run mb dev logs <service>, then retry",
            )
        return bytes(read)

    def _preflight(
        self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]
    ) -> None:
        if len(argv) < 2 or Path(argv[0]).name != "docker" or argv[1] != "compose":
            return
        if not isinstance(argv, ComposeCommand):
            raise DevError("docker compose must be constructed by Stack.compose()")
        from metrics_book.dev.stack import check_env_file

        for path in argv.env_files:
            check_env_file(cwd, path, optional=path == cwd / ".env.local")
        command = argv.preflight
        checked = subprocess.run(
            command,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            env=self.environment(env),
            capture_output=True,
            text=True,
            errors="replace",
            check=False,
        )
        if checked.returncode != 0:
            # Model errors can interpolate env values too; neither stream is safe.
            raise DevError(
                f"docker compose config failed (exited with {checked.returncode}); "
                "its diagnostics must be inspected locally",
                field="compose.config",
                value=checked.returncode,
                suggestion="Ask a person to run "
                + " ".join(
                    f"{name}={shlex.quote(env[name])}"
                    for name in (
                        "MB_API_IMAGE",
                        "MB_JOBS_IMAGE",
                        "MB_ANFRA_IMAGE",
                        "MB_CERBOS_IMAGE",
                        "MB_API_PORT",
                        "MB_DEV_SUBNET_PREFIX",
                        "MB_DEV_PREVIEW_ENV_FILE",
                        "MB_DEV_VICTORIAMETRICS_URL",
                        "MB_DEV_GATUS_URL",
                    )
                    if name in env
                )
                + f" {shlex.join(command)} locally; "
                + (
                    "set ALERT_RECEIVER locally from monitoring.alert_receiver; "
                    if "ALERT_RECEIVER" in env
                    else ""
                )
                + "do not share its output because it may contain env values",
            )
