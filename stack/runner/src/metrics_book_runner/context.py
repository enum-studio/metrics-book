"""What a job gets to run its work: JobContext, StepResult and StepFailed."""

import base64
import binascii
import codecs
import json
import os
import re
import resource
import selectors
import signal
import subprocess
import sys
import time
from collections import deque
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from urllib.parse import unquote

import psycopg

from metrics_book.output import codes
from metrics_book.project import Project
from metrics_book.project.pipelines import PSEUDONYMIZE_KEY
from metrics_book.secrets import load_manifest, redact
from metrics_book.secrets.manifest import SYNC_DESTINATION_NAME
from metrics_book.secrets.redact import MINIMUM_LENGTH
from metrics_book_runner import records, step_memory
from metrics_book_runner.descendants import (
    DescendantsSurvived,
    lane_quiet,
    refuse_after_failure,
    stop_descendants,
    stop_other_processes,
)
from metrics_book_runner.identity import (
    CHILD_LOCK,
    ChildTimeout,
    child_command,
    is_worker,
    launch_child,
    run_child,
    step_command,
)
from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    Warehouse,
    WarehouseChildMonitor,
    WarehouseRefusal,
    child_environment,
    load_warehouse,
)
from metrics_book_runner.warehouses.pipeline_child import monitored_command
from metrics_book_runner.warehouses.pipeline_receipts import (
    RECEIPT_FD,
    ReceiptChannel,
)

BENCHMARK_DEADLINE: ContextVar[float | None] = ContextVar(
    "benchmark_deadline", default=None
)
TAIL_LINES = 200
# getrusage(2): Linux counts ru_maxrss in kilobytes, macOS in bytes.
MAXRSS_UNIT = 1024 if sys.platform == "linux" else 1
SYNC_ACCESS_NAMES = frozenset(
    {"SYNC_GRANT_DATABASE_URL", "SYNC_RESULT_WRITER_DATABASE_URL"}
)
# The sync's own HMAC secret for keyed masks. Only the sync child gets it.
# The one place its name is written.
MASKING_KEY_VARIABLE = "SYNC_MASKING_KEY"
SYNC_MASKING_NAMES = frozenset({MASKING_KEY_VARIABLE})
SAMPLE_ENVIRONMENT_NAMES = frozenset(
    f"SOURCES__SAMPLE_ECOMMERCE__{key}" for key in ("SCALE", "SEED", "END_DATE")
)
# DUCKDB_JE_MALLOC_CONF: the jobs image's allocator policy for every DuckDB a
# step opens, a load's and dbt's included (docs/decisions/runner.md).
BASE_STEP_ENVIRONMENT = ("PATH", "HOME", "LANG", "TZ", "DUCKDB_JE_MALLOC_CONF")
# Secrets a step names for itself, by step kind: a pipeline that pseudonymizes
# gets the key, and no other child does.
STEP_SECRET_NAMES = {"dlt_pipeline": frozenset({PSEUDONYMIZE_KEY})}
# A lake step's name starts with this (warehouses/lake_steps.py builds it), and
# no dbt secret reaches a step so named: the lake steps hold no model (D9).
LAKE_STEP_PREFIX = "lake_"
# The step that copies marts from a cloud warehouse (warehouses/marts_copy.py). It
# reads the owner's credential from a pipe, so these names are all it ever gets. None
# is a secret, since secrets.yml refuses each of them, and HOME is not among them: a
# client library looks there for a login or a certificate.
MARTS_COPY_STEP = "marts_copy"
MARTS_COPY_ENVIRONMENT = frozenset({"PATH", "LANG", "TZ", "DUCKDB_JE_MALLOC_CONF"})
# The same for the step that copies raw tables into the build file
# (warehouses/raw_copy.py). It is of another kind, because every reader of a build's
# steps takes a dbt_build step as a sign that dbt ran.
RAW_COPY_STEP = "raw_copy"
CLOUD_COPY_STEPS = frozenset({(MARTS_COPY_STEP, "dbt_build"), (RAW_COPY_STEP, "ops")})
STEP_ENVIRONMENT_NAMES = {
    "sync": frozenset({"DLT_DATA_DIR", "RUNTIME__DLTHUB_TELEMETRY"}),
    "dlt_pipeline": frozenset({"DLT_DATA_DIR", "RUNTIME__DLTHUB_TELEMETRY", "TMPDIR"}),
    "dbt_build": frozenset(
        {
            "MB_RUN_ID",
            "MB_RUN_PROFILES_DIR",
            "DBT_SEND_ANONYMOUS_USAGE_STATS",
            # "false" for a build of no node (dbt_select.QUIET).
            "DBT_ENGINE_WARN_ERROR",
        }
    ),
    # dbt docs generate for the catalog: it passes its profile as an argument
    # and reads the served run, so it needs no profiles directory of its own.
    "lineage": frozenset({"MB_RUN_ID", "DBT_SEND_ANONYMOUS_USAGE_STATS"}),
}


# Cleanup kills every new descendant of this process, whichever thread or
# JobContext started it, so a second step at once would kill the first's child.
_STEP_LOCK = CHILD_LOCK


def wait_for_step_cleanup() -> None:
    with _STEP_LOCK:
        refuse_after_failure()


# A scan of a busy container can count as busy with no step alive, so the check asks
# again for this long.
LIVE_STEP_WAIT_SECONDS = 2.0


def live_step_refusal() -> StepRefusal:
    return StepRefusal(
        codes.COPY_STEP_ALIVE,
        field="build_lane",
        value="alive",
        rule="No process of an earlier step may be alive when the step that holds "
        "the cloud warehouse's credential starts",
        suggestion="Run the job again; if it happens again, restart the jobs "
        "container and look for the step that leaves a process behind.",
    )


def end_step_processes() -> None:
    """Ends every process that runs as the step identity, and refuses when one is
    still alive. A job runs one step at a time, so between steps each is a leftover.
    Outside the jobs container a step has no identity of its own, and nothing is
    ended."""
    if not is_worker():
        return
    if not _STEP_LOCK.acquire(blocking=False):
        raise ConcurrentStepError
    try:
        refuse_after_failure()
        if not stop_other_processes().quiescent:
            raise live_step_refusal()
    finally:
        _STEP_LOCK.release()


def refuse_live_steps() -> None:
    """Refuses while any process of the step identity is alive: it runs as the same
    user as the next step, and could read what that step is handed."""
    if not is_worker():
        return
    deadline = time.monotonic() + LIVE_STEP_WAIT_SECONDS
    while not lane_quiet("build"):
        if time.monotonic() >= deadline:
            raise live_step_refusal()
        time.sleep(0.01)


REMOVE_AS_CHILD = (
    "import shutil, sys\n"
    "for path in sys.argv[1:]:\n"
    "    shutil.rmtree(path, ignore_errors=True)\n"
)
REMOVE_TIMEOUT_SECONDS = 600


def remove_as_child(paths: Sequence[str]) -> None:
    """Removes folders as the child's uid, running no project code and holding
    no credential. No child starts once cleanup has failed; whatever is left,
    after that or a timeout, a later load removes."""
    with suppress(ChildTimeout, DescendantsSurvived), _STEP_LOCK:
        refuse_after_failure()
        run_child(
            [sys.executable, "-I", "-c", REMOVE_AS_CHILD, *paths],
            environment={},
            timeout=REMOVE_TIMEOUT_SECONDS,
        )


def validate_pipeline_packages(names: Sequence[str]) -> None:
    namespaces = [name.upper() for name in names]
    if len(set(namespaces)) != len(namespaces):
        raise ValueError("pipeline packages must have distinct environment namespaces")
    if any(not re.fullmatch(r"[a-z][a-z0-9]*(?:_[a-z0-9]+)*", name) for name in names):
        raise ValueError(
            "pipeline package names must be canonical: lowercase letters, digits "
            "and single underscores, starting with a letter"
        )


def copies_from_cloud(name: str, kind: str) -> bool:
    """Whether a step is one of the core's that reads a cloud warehouse with the
    owner's credential. A project may name a pipeline that, and a pipeline is of
    another kind."""
    return (name, kind) in CLOUD_COPY_STEPS


def is_lake_step(name: str, kind: str) -> bool:
    """Whether a step is one of the core's lake steps, which reach no warehouse but
    the lake. A pipeline may have such a name too."""
    return kind == "dbt_build" and name.startswith(LAKE_STEP_PREFIX)


@dataclass(frozen=True)
class SyncEnvironmentPolicy:
    # The sync worker supplies its declared grant/result-writer names. No prefix
    # grants access to a credential.
    access_names: frozenset[str]
    masking_names: frozenset[str] = frozenset()

    def __post_init__(self) -> None:
        if (
            self.access_names != SYNC_ACCESS_NAMES
            or self.masking_names - SYNC_MASKING_NAMES
        ):
            raise ValueError("sync_environment_access_names")


def action_environment(
    project: Project, connection: str, source: Mapping[str, str]
) -> dict[str, str]:
    from metrics_book.project.writes import connection_names, connection_secret

    declared = {
        secret.name
        for secret in load_manifest(project.root).applying_to(project.stack).secrets
        if "jobs" in secret.used_by
    }
    secrets = {
        name
        for name in connection_names(project.root)
        if connection_secret(connection, name)
    }
    required = {"SYNC_GRANT_DATABASE_URL"}
    if not required <= declared or not required <= source.keys():
        raise ValueError("action_environment_declarations_required")
    # A removed/changed connection still consumes its pending grant and fails
    # closed. That child needs no destination credential to record the refusal.
    if secrets and secrets <= declared and secrets <= source.keys():
        required.update(secrets)
    names = required | (set(BASE_STEP_ENVIRONMENT) - {"HOME"} - declared)
    return {name: source[name] for name in names if name in source}


def notification_environment(
    project: Project, source: Mapping[str, str]
) -> dict[str, str]:
    from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES

    declared = {
        secret.name
        for secret in load_manifest(project.root).applying_to(project.stack).secrets
        if "jobs" in secret.used_by
    }
    required = {"SYNC_GRANT_DATABASE_URL"} | {
        name
        for channel, name in NOTIFICATION_SECRET_NAMES.items()
        if project.stack.notifications.get(channel) is True
    }
    if not required <= declared or not required <= source.keys():
        raise ValueError("notification_environment_declarations_required")
    names = required | (set(BASE_STEP_ENVIRONMENT) - {"HOME"} - declared)
    return {name: source[name] for name in names if name in source}


@dataclass(frozen=True)
class StepResult:
    exit_code: int
    wall_ms: int
    cpu_ms: int
    peak_rss_bytes: int
    output_tail: str


# The name is the interface docs/build/README.md fixes for every job.
class StepFailed(Exception):  # noqa: N818
    def __init__(self, name: str, result: StepResult) -> None:
        super().__init__(f"step {name} exited with code {result.exit_code}")
        self.name = name
        self.exit_code = result.exit_code
        self.output_tail = result.output_tail


class LockLost(BaseException):
    """Raised before a step when the run no longer holds its locks.

    Another runner may hold the build lock by then, and have failed this run,
    so the job must end rather than build alongside it. Not an Exception, as
    asyncio's CancelledError is not, so a job's own `except Exception` cannot
    swallow it and go on.
    """

    def __init__(self, step: str) -> None:
        super().__init__(
            f"stopped before step {step}: the run no longer holds its locks, "
            "so another run may be building"
        )


class ConcurrentStepError(RuntimeError):
    def __init__(self) -> None:
        super().__init__("concurrent_run_step: a job runs one step at a time")


# The password in scheme://user:password@host, as SQLAlchemy reads it (anything up
# to the first @) and as a URL defines it (up to the last @ before the path). One to
# five digits and a slash after a colon are a port and a path.
URL_PASSWORDS = (
    re.compile(r"://[^:/?#@\[\s]*:(?!\d{1,5}/)([^@]*)@"),
    re.compile(r"://[^:/?#\[\s]*:([^/?#]*)@"),
)
# A build record that holds a secret value is refused, so a password that may be
# part of its text, such as a model's name, would stop every build. It stays hidden
# inside its URL.
NAME_LIKE = re.compile(r"[a-z0-9_]{1,11}")


def _url_passwords(text: str) -> Iterator[str]:
    for pattern in URL_PASSWORDS:
        for written in pattern.findall(text):
            for password in (written, unquote(written)):
                if len(password) >= MINIMUM_LENGTH and not NAME_LIKE.fullmatch(
                    password
                ):
                    yield password


def _credential_parts(value: str) -> tuple[str, ...]:
    pending = deque([value])
    parts: dict[str, None] = {}
    while pending:
        part = pending.popleft()
        if part in parts:
            continue
        parts[part] = None
        try:
            document = json.loads(part)
        except ValueError:
            document = None  # An opaque secret still needs whole-value redaction.
        if isinstance(document, dict):
            pending.extend(
                field
                for name in ("private_key", "private_key_id", "client_email")
                if isinstance(field := document.get(name), str) and field
            )
        if part.lstrip().startswith("-----BEGIN "):
            pem = part.replace(r"\r\n", "\n").replace(r"\n", "\n").replace("\r\n", "\n")
            pending.append(pem)
            body = re.search(
                r"-----BEGIN ([A-Z0-9 ]+)-----(.*?)-----END \1-----", pem, re.DOTALL
            )
            if body:
                pending.append("".join(body[2].split()))
        try:
            encoded = "".join(part.split()).encode("ascii")
            decoded = base64.b64decode(
                encoded + b"=" * (-len(encoded) % 4), altchars=b"-_", validate=True
            ).decode("utf-8")
        except (binascii.Error, UnicodeError):
            continue  # Opaque values are not necessarily base64 text.
        if decoded:
            pending.append(decoded)
    for part in tuple(parts):
        parts.update(dict.fromkeys(_url_passwords(part)))
    return tuple(parts)


def secret_values(project: Project, environ: Mapping[str, str]) -> tuple[str, ...]:
    """Declared secret values and credential parts in known output encodings.

    A value the manifest lists under plain_values is a setting and is left out.
    It must equal a listed one: a key put there by mistake stays a secret.
    """
    manifest = load_manifest(project.root)
    values = []
    for secret in manifest.secrets:
        value = environ.get(secret.name)
        if not value or value in secret.plain_values:
            continue
        for part in _credential_parts(value):
            values.append(part)
            if part != value:
                values.append(json.dumps(part)[1:-1])
            minimum = 4 if part.lstrip().startswith("-----BEGIN ") else 16
            values.extend(line for line in part.splitlines() if len(line) >= minimum)
            forms = [part]
            for encode in (base64.b64encode, base64.urlsafe_b64encode):
                encoded = encode(part.encode()).decode()
                forms.extend((encoded, encoded.rstrip("=")))
            for form in forms:
                values.append(form)
                values.extend(
                    form[i : i + width]
                    for width in (64, 76)
                    for i in range(0, len(form), width)
                    if len(form[i : i + width]) >= 4
                )
    return tuple(dict.fromkeys(values))


class JobContext:
    def __init__(
        self,
        *,
        connection: records.Connection,
        run_id: str,
        project: Project,
        warehouse: Warehouse | None = None,
        git_sha: str,
        args: Mapping[str, object],
        secret_values: Sequence[str],
        build_artifacts_uri: str | None = None,
        benchmark_environment: Mapping[str, str] | None = None,
        sync_environment: SyncEnvironmentPolicy | None = None,
    ) -> None:
        self.sync_environment = sync_environment
        self.saved_manifest: Mapping[str, object] | None = None
        # The manifest.json and catalog.json dbt wrote about this run's build,
        # as the lineage step read them (catalog/dbt.py, keep_artifacts).
        self.docs_artifacts: tuple[bytes, bytes] | None = None
        self.benchmark_environment = benchmark_environment
        self.connection = connection
        self.run_id = run_id
        self.project = project
        self._warehouse = warehouse
        self.git_sha = git_sha
        self.args = args
        self.secret_values = tuple(secret_values)
        self.live_build_artifacts_uri = os.environ.get("BUILD_ARTIFACTS_URI", "")
        self.build_artifacts_uri = (
            self.live_build_artifacts_uri
            if build_artifacts_uri is None
            else build_artifacts_uri
        )

    @property
    def warehouse(self) -> Warehouse:
        """Loaded on first use, so a job that builds nothing needs no warehouse."""
        if self._warehouse is None:
            self._warehouse = load_warehouse(self.project.stack.warehouse)
        self._warehouse.bind_run(self.connection, self.run_id)
        return self._warehouse

    def redact(self, text: str) -> str:
        return redact(text, self.secret_values)

    def _confirm_locks(self, step: str) -> None:
        """Raises LockLost unless the run's session still holds its locks."""
        try:
            held = holds_run_locks(self.connection, self.run_id)
        except psycopg.OperationalError as error:
            if not self.connection.broken:
                raise
            # The session has ended, as every one does when Postgres
            # restarts, and its locks with it.
            raise LockLost(step) from error
        if not held:
            raise LockLost(step)

    def run_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        *,
        timeout_seconds: float | None = None,
    ) -> StepResult:
        """Runs argv as a child process, records a run_step with wall time,
        CPU time and peak memory (getrusage), status, and the redacted last
        200 lines of output. Raises StepFailed on a non-zero exit, after
        recording it, ConcurrentStepError while another step runs, and
        DescendantsSurvived, starting nothing, once containment has failed."""
        return self.run_watched_step(
            name, kind, argv, env, timeout_seconds=timeout_seconds
        )

    def run_watched_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        *,
        timeout_seconds: float | None = None,
        watch: Callable[[], None] | None = None,
        secrets: Sequence[str] = (),
        pass_fds: Sequence[int] = (),
        detail: Mapping[str, object] | None = None,
    ) -> StepResult:
        """run_step, for a child the worker watches and may hand secrets to.

        watch is called while the child runs, about every 50 ms; a
        StepRefusal it raises stops the child and is recorded by its code.
        secrets names declared jobs secrets the child receives, from
        STEP_SECRET_NAMES for its kind. detail is recorded with the step, whether
        it passes or fails."""
        if not _STEP_LOCK.acquire(blocking=False):
            raise ConcurrentStepError
        try:
            # Under the lock: a step that fails sets this before letting go of it.
            refuse_after_failure()
            return self._run_step(
                name,
                kind,
                argv,
                env,
                timeout_seconds,
                watch,
                secrets,
                pass_fds,
                detail or {},
            )
        finally:
            _STEP_LOCK.release()

    def _run_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None,
        timeout_seconds: float | None,
        watch: Callable[[], None] | None,
        secrets: Sequence[str],
        pass_fds: Sequence[int],
        given_detail: Mapping[str, object],
    ) -> StepResult:
        if kind == "sync":
            raise ValueError("sync_requires_isolated_core_child")
        environment = self._step_environment(name, kind, env, secrets)
        self._confirm_locks(name)
        # A monitor adds names to the child's environment and follows dbt and dlt.
        # A copy step takes no name but its own, and its bytes are reserved up front.
        # A lake step submits no job.
        monitor = (
            self.warehouse.monitor_child(kind)
            if kind in {"dlt_pipeline", "dbt_build", "lineage"}
            and not copies_from_cloud(name, kind)
            and not is_lake_step(name, kind)
            else None
        )
        started_at = datetime.now(UTC)
        start = time.monotonic()
        memory_before = step_memory.memory_events(step_memory.CGROUP_ROOT)
        tail: deque[str] = deque(maxlen=TAIL_LINES)
        expires = None if timeout_seconds is None else start + timeout_seconds
        pending = ""
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        caught: BaseException | None = None
        receipts: ReceiptChannel | None = None
        try:
            if monitor is not None:
                if environment.keys() & monitor.environment.keys():
                    raise ValueError("warehouse_monitor_environment_collision")
                environment.update(monitor.environment)
                if "MB_WAREHOUSE_PIPELINE_ENGINE" in monitor.environment:
                    argv = monitored_command(argv)
                    receipts = ReceiptChannel(monitor.record_submission)
                    environment[RECEIPT_FD] = str(receipts.child.fileno())
                self._confirm_locks(name)
            process, existing = launch_child(
                argv,
                environment,
                stdin=subprocess.DEVNULL,
                pass_fds=(*pass_fds, *((receipts.child.fileno(),) if receipts else ())),
            )
        except BaseException:
            if receipts is not None:
                receipts.close()
            if monitor is not None:
                self._cancel_warehouse_child(monitor)
            raise
        if receipts is not None:
            receipts.child.close()
        assert process.stdout is not None
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                if receipts is not None:
                    selector.register(receipts.parent, selectors.EVENT_READ)
                ended_output = False
                while True:
                    if expires is not None and time.monotonic() >= expires:
                        raise TimeoutError("step_timeout")
                    if watch is not None and process.returncode is None:
                        watch()
                    if monitor is not None and process.returncode is None:
                        monitor.poll()
                    if process.returncode is None:
                        waited, status, usage = os.wait4(process.pid, os.WNOHANG)
                        if waited:
                            process.returncode = os.waitstatus_to_exitcode(status)
                            # Orphans may hold stdout after the main process exits.
                            stop_descendants(existing, process.pid, True)
                    if ended_output and process.returncode is not None:
                        break
                    for key, _ in selector.select(0.05):
                        if receipts is not None and key.fileobj is receipts.parent:
                            if not receipts.receive():
                                selector.unregister(receipts.parent)
                            continue
                        data = os.read(process.stdout.fileno(), 65536)
                        if not data:
                            ended_output = True
                            selector.unregister(process.stdout)
                        if self.benchmark_environment is None:
                            text = pending + decoder.decode(data, final=not data)
                            lines = text.splitlines(keepends=True)
                            pending = ""
                            if data and lines and not lines[-1].endswith(("\n", "\r")):
                                pending = lines.pop()
                            for line in lines:
                                tail.append(line)
                                print(self.redact(line), end="", flush=True)
        except BaseException as error:
            caught = error
        finally:
            try:
                # It had its 2 seconds: the deadline must not run twice.
                if isinstance(caught, DescendantsSurvived):
                    raise caught
                reaped = stop_descendants(
                    existing, process.pid, process.returncode is not None
                )
                if reaped is not None:
                    process.returncode, usage = reaped
            except DescendantsSurvived:
                # Provider jobs outlive the local child even if containment fails.
                if monitor is not None:
                    self._cancel_warehouse_child(monitor)
                # A recording error must not replace the fatal containment error.
                try:
                    records.insert_step(
                        self.connection,
                        run_id=self.run_id,
                        name=name,
                        kind=kind,
                        started_at=started_at,
                        wall_ms=round((time.monotonic() - start) * 1000),
                        status="failed",
                        detail={"error": "descendant_cleanup_failed"},
                    )
                except BaseException as record_error:
                    print(
                        "mbr: cannot record failed cleanup step "
                        f"({type(record_error).__name__})",
                        file=sys.stderr,
                    )
                raise
            finally:
                process.stdout.close()
                if receipts is not None:
                    receipts.close()
        assert process.returncode is not None
        provider_cleanup_confirmed = True
        if monitor is not None:
            if process.returncode == 0 and caught is None:
                try:
                    monitor.finish()
                except BaseException as error:
                    caught = error
            if process.returncode != 0 or caught is not None:
                provider_cleanup_confirmed = self._cancel_warehouse_child(monitor)
        result = StepResult(
            exit_code=process.returncode,
            wall_ms=round((time.monotonic() - start) * 1000),
            cpu_ms=round((usage.ru_utime + usage.ru_stime) * 1000),
            peak_rss_bytes=usage.ru_maxrss * MAXRSS_UNIT,
            output_tail=self.redact("".join(tail)),
        )
        detail: dict[str, object] = {**given_detail, "exit_code": result.exit_code}
        if caught is None and result.exit_code == step_memory.SIGKILL_EXIT_CODE:
            caught = step_memory.out_of_memory(
                name,
                result.exit_code,
                events_before=memory_before,
                cgroup=step_memory.CGROUP_ROOT,
                step_peak_bytes=result.peak_rss_bytes,
                engine_limit=lambda: self.warehouse.engine_limit_mib(kind),
            )
        if isinstance(caught, TimeoutError):
            detail["error"] = "step_timeout"
        elif isinstance(caught, (WarehouseRefusal, StepRefusal)):
            detail["error"] = caught.code
            if isinstance(caught, StepRefusal):
                detail["refusal"] = asdict(caught.refused)
        if not provider_cleanup_confirmed:
            detail["provider_cleanup"] = "unconfirmed"
        if kind == "dlt_pipeline":
            detail["original_file_path"] = f"pipelines/{name}/__init__.py"
        records.insert_step(
            self.connection,
            run_id=self.run_id,
            name=name,
            kind=kind,
            started_at=started_at,
            wall_ms=result.wall_ms,
            status="passed" if result.exit_code == 0 and caught is None else "failed",
            cpu_ms=result.cpu_ms,
            peak_rss_bytes=result.peak_rss_bytes,
            detail=detail,
            log_tail=result.output_tail,
        )
        if caught is not None:
            raise caught
        if result.exit_code != 0:
            raise StepFailed(name, result)
        return result

    def _cancel_warehouse_child(self, monitor: WarehouseChildMonitor) -> bool:
        try:
            monitor.cancel()
        except Exception:
            # Pending provider work remains in the budget ledger for recovery.
            # Exception text can contain a provider query or a credential.
            print("mbr: warehouse child cleanup unconfirmed", file=sys.stderr)
            return False
        return True

    def run_pipeline(
        self,
        name: str,
        kind: str,
        commands: Sequence[Sequence[str]],
        environments: Sequence[Mapping[str, str]],
        *,
        timeout_seconds: float,
        inherited_fds: Sequence[tuple[int, ...]] = (),
        output: bytearray | None = None,
        drain_last_input: bool = False,
    ) -> StepResult:
        """Run a bounded pipe without recording plaintext or child diagnostics.

        Only these maintenance pipelines accept piped stdin. Each child owns
        a process group, so a failure or deadline also ends its descendants.
        """
        if not _STEP_LOCK.acquire(blocking=False):
            raise ConcurrentStepError
        try:
            refuse_after_failure()
            return self._run_pipeline(
                name,
                kind,
                commands,
                environments,
                timeout_seconds=timeout_seconds,
                inherited_fds=inherited_fds,
                output=output,
                drain_last_input=drain_last_input,
            )
        finally:
            _STEP_LOCK.release()

    def _run_pipeline(
        self,
        name: str,
        kind: str,
        commands: Sequence[Sequence[str]],
        environments: Sequence[Mapping[str, str]],
        *,
        timeout_seconds: float,
        inherited_fds: Sequence[tuple[int, ...]] = (),
        output: bytearray | None = None,
        drain_last_input: bool = False,
    ) -> StepResult:
        allowed = {
            "PATH",
            "LANG",
            "TZ",
            "PGHOST",
            "PGPORT",
            "PGUSER",
            "PGPASSWORD",
            "PGDATABASE",
            "PGSSLMODE",
            "PGSSLROOTCERT",
            "PGCONNECT_TIMEOUT",
            "PGOPTIONS",
        }
        if (
            kind not in {"backup", "restore"}
            or len(commands) < 2
            or (inherited_fds and len(inherited_fds) != len(commands))
            or len(commands) != len(environments)
            or not 0 < timeout_seconds <= 600
            or any(set(environment) - allowed for environment in environments)
        ):
            raise ValueError("maintenance pipeline policy refused")
        self._confirm_locks(name)
        started_at, start = datetime.now(UTC), time.monotonic()
        processes: list[subprocess.Popen[bytes]] = []
        cpu_ms, peak_rss, failure = 0, 0, ""
        caught: BaseException | None = None

        pipes: list[tuple[int, int]] = []
        drain_descriptor = -1
        draining = False
        try:
            for _ in commands[:-1]:
                pipes.append(os.pipe())
            with selectors.DefaultSelector() as selector:
                # Start consumers first and cap them before producers send data.
                for index in reversed(range(len(commands))):
                    command, environment = commands[index], environments[index]
                    process = subprocess.Popen(
                        step_command(child_command(command, maintenance=True)),
                        stdin=pipes[index - 1][0] if index else subprocess.DEVNULL,
                        stdout=pipes[index][1]
                        if index < len(pipes)
                        else (
                            subprocess.PIPE
                            if output is not None
                            else subprocess.DEVNULL
                        ),
                        pass_fds=inherited_fds[index] if inherited_fds else (),
                        stderr=subprocess.PIPE,
                        env={
                            "PATH": "/usr/local/bin:/usr/bin:/bin",
                            "LANG": "C.UTF-8",
                            **environment,
                        },
                        start_new_session=True,
                    )
                    processes.insert(0, process)
                    if sys.platform == "linux":
                        resource.prlimit(
                            process.pid,
                            resource.RLIMIT_FSIZE,
                            (2 * 1024**3, 2 * 1024**3),
                        )
                    assert process.stderr is not None
                    selector.register(process.stderr, selectors.EVENT_READ)
                    if process.stdout is not None:
                        selector.register(
                            process.stdout, selectors.EVENT_READ, "output"
                        )
                drain_descriptor = pipes[-1][0] if drain_last_input else -1
                for read, write in pipes:
                    if read != drain_descriptor:
                        os.close(read)
                    os.close(write)
                pipes.clear()
                while selector.get_map() or any(
                    process.returncode is None for process in processes
                ):
                    if time.monotonic() - start >= timeout_seconds:
                        failure = "pipeline_timeout"
                        break
                    for event, _ in selector.select(0.02):
                        block = os.read(event.fd, 65536)
                        if not block:
                            selector.unregister(event.fileobj)
                        elif event.data == "output" and output is not None:
                            if len(output) + len(block) > 4 * 1024**2:
                                raise ValueError("pipeline_output_bound")
                            output.extend(block)
                    for process in processes:
                        if process.returncode is None:
                            waited, status, usage = os.wait4(process.pid, os.WNOHANG)
                            if waited:
                                process.returncode = os.waitstatus_to_exitcode(status)
                                cpu_ms += round(
                                    (usage.ru_utime + usage.ru_stime) * 1000
                                )
                                peak_rss = max(peak_rss, usage.ru_maxrss * MAXRSS_UNIT)
                    if (
                        drain_descriptor != -1
                        and not draining
                        and processes[-1].returncode is not None
                    ):
                        selector.register(drain_descriptor, selectors.EVENT_READ)
                        draining = True
                    if any(
                        process.returncode not in (None, 0) for process in processes
                    ):
                        failure = "pipeline_failed"
                        break
        except OSError:
            failure = "pipeline_start_failed"
        except BaseException as error:
            caught = error
            failure = "pipeline_interrupted"
        finally:
            if drain_descriptor != -1:
                os.close(drain_descriptor)
            for read, write in pipes:
                os.close(read)
                os.close(write)
            for process in processes:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
            for process in processes:
                if process.returncode is None:
                    _, status, usage = os.wait4(process.pid, 0)
                    process.returncode = os.waitstatus_to_exitcode(status)
                    cpu_ms += round((usage.ru_utime + usage.ru_stime) * 1000)
                    peak_rss = max(peak_rss, usage.ru_maxrss * MAXRSS_UNIT)
                if process.stderr is not None:
                    process.stderr.close()
                if process.stdout is not None:
                    process.stdout.close()
        result = StepResult(
            1 if failure else 0,
            round((time.monotonic() - start) * 1000),
            cpu_ms,
            peak_rss,
            self.redact(failure),
        )
        self.record_step(
            name,
            kind,
            started_at=started_at,
            wall_ms=result.wall_ms,
            cpu_ms=cpu_ms,
            peak_rss_bytes=peak_rss,
            status="failed" if failure else "passed",
            detail={"exit_code": result.exit_code, "error": result.output_tail or None},
        )
        if caught is not None:
            raise caught
        if failure:
            raise StepFailed(name, result)
        return result

    def _step_environment(
        self,
        name: str,
        kind: str,
        supplied: Mapping[str, str] | None,
        secrets: Sequence[str] = (),
    ) -> dict[str, str]:
        """Builds the environment each child kind needs, from named inputs only."""
        if copies_from_cloud(name, kind):
            if supplied or secrets:
                raise ValueError(f"{name} takes no environment from its caller")
            return {
                key: os.environ[key]
                for key in MARTS_COPY_ENVIRONMENT
                if key in os.environ
            }
        allowed_supplied = STEP_ENVIRONMENT_NAMES.get(kind)
        if allowed_supplied is None:
            raise ValueError(f"step kind '{kind}' has no child environment policy")
        if not set(secrets) <= STEP_SECRET_NAMES.get(kind, frozenset()):
            raise ValueError(f"step kind '{kind}' cannot receive its named secrets")
        sync_secrets = {
            secret
            for sync in self.project.syncs
            for secret in sync.destination.secret_names
        }
        sync_access = (
            set()
            if self.sync_environment is None
            else set(
                self.sync_environment.access_names | self.sync_environment.masking_names
            )
        )
        if kind == "sync":
            if self.benchmark_environment is not None or self.sync_environment is None:
                raise ValueError("sync_environment_policy_required")
            selected = next(
                (sync for sync in self.project.syncs if sync.name == name), None
            )
            if selected is None:
                raise ValueError("sync_environment_definition_required")
            if any(
                not SYNC_DESTINATION_NAME.fullmatch(key)
                for key in selected.destination.secret_names
            ):
                raise ValueError("sync_destination_names")
            manifest = load_manifest(self.project.root)
            declared = {
                secret.name
                for secret in manifest.applying_to(self.project.stack).secrets
                if "jobs" in secret.used_by
            }
            credentials = set(selected.destination.secret_names) | sync_access
            if not credentials <= declared or sync_access & sync_secrets:
                raise ValueError("sync_environment_declarations_required")
            all_secrets = {secret.name for secret in manifest.secrets}
            names = (set(BASE_STEP_ENVIRONMENT) - {"HOME"} - all_secrets) | credentials
            sync_unexpected = set(supplied or {}) - allowed_supplied
            if sync_unexpected:
                raise ValueError(
                    "sync step cannot receive " + ", ".join(sorted(sync_unexpected))
                )
            return {
                **{key: os.environ[key] for key in names if key in os.environ},
                **(supplied or {}),
            }
        if self.benchmark_environment is not None:
            warehouse = child_environment(self.project.stack.warehouse, kind, set())
            forbidden_sync = (
                sync_secrets | sync_access | SYNC_ACCESS_NAMES | SYNC_MASKING_NAMES
            )
            allowed = (set(allowed_supplied) | warehouse.supplied) - forbidden_sync
            if set(supplied or {}) - allowed:
                raise ValueError("benchmark child environment refused")
            names = (
                (set(BASE_STEP_ENVIRONMENT) | warehouse.inherited)
                - sync_secrets
                - sync_access
            )
            if kind == "dlt_pipeline":
                names.update(SAMPLE_ENVIRONMENT_NAMES)
            names.difference_update(forbidden_sync)
            environment = {
                key: value
                for key, value in self.benchmark_environment.items()
                if key in names
            }
            return {**environment, **(supplied or {})}
        manifest = load_manifest(self.project.root)
        all_secrets = {secret.name for secret in manifest.secrets}
        declared = {
            secret.name
            for secret in manifest.applying_to(self.project.stack).secrets
            if "jobs" in secret.used_by
        }
        warehouse = child_environment(self.project.stack.warehouse, kind, declared)
        names = set(BASE_STEP_ENVIRONMENT) - all_secrets
        names.update(warehouse.inherited)
        allowed_supplied_names = set(allowed_supplied) | warehouse.supplied
        if kind == "dlt_pipeline":
            # Validate every package before the first child, even if the invalid
            # package sorts after a valid one in the load job.
            packages = sorted(
                path.parent.name
                for path in (self.project.root / "pipelines").glob("*/__init__.py")
                if path.is_file()
            )
            validate_pipeline_packages(packages)
            validate_pipeline_packages([name])
            pipeline_prefix = f"SOURCES__{name.upper()}__"
            names.update(
                variable
                for variable in os.environ
                if variable.startswith(pipeline_prefix)
                and (variable not in all_secrets or variable in declared)
            )
            names.update(secret for secret in secrets if secret in declared)
        else:
            # The lake steps run as this kind to share its inherited names, but
            # they hold no model: no dbt secret reaches them (D9).
            dbt_secrets = (
                set()
                if is_lake_step(name, kind)
                else {
                    secret_name
                    for secret_name in declared
                    if secret_name.startswith("DBT_ENV_SECRET_")
                }
            )
            names.update(dbt_secrets)
            allowed_supplied_names.update(dbt_secrets)
        forbidden = (
            (all_secrets - declared)
            | sync_secrets
            | sync_access
            | SYNC_ACCESS_NAMES
            | SYNC_MASKING_NAMES
        )
        names.difference_update(forbidden)
        allowed_supplied_names.difference_update(forbidden)
        unexpected = sorted(set(supplied or {}) - allowed_supplied_names)
        if unexpected:
            raise ValueError(
                f"step kind '{kind}' cannot receive {', '.join(unexpected)}"
            )
        environment = {key: os.environ[key] for key in names if key in os.environ}
        environment.update(supplied or {})
        return environment

    def record_step(
        self,
        name: str,
        kind: str,
        *,
        started_at: datetime,
        wall_ms: int,
        status: str,
        rows: int | None = None,
        cpu_ms: int | None = None,
        peak_rss_bytes: int | None = None,
        bytes: int | None = None,
        detail: Mapping[str, object] | None = None,
    ) -> None:
        """Records a step measured by someone else (a dlt resource from the
        pipeline's trace, a dbt model from run_results.json)."""
        self._confirm_locks(name)
        records.insert_step(
            self.connection,
            run_id=self.run_id,
            name=name,
            kind=kind,
            started_at=started_at,
            wall_ms=wall_ms,
            status=status,
            rows=rows,
            cpu_ms=cpu_ms,
            peak_rss_bytes=peak_rss_bytes,
            bytes=bytes,
            detail=detail,
        )

    def record_test_results(self, results: Sequence[records.DbtTestResult]) -> None:
        """Records the build's dbt test results, from run_results.json, and
        deletes the expired ones, while the run still holds its locks. A bench
        run records none: the api never shows its results, and retention keeps
        each test's newest result, which must be a real build's."""
        if self.benchmark_environment is not None:
            return
        self._confirm_locks("dbt test results")
        records.insert_test_results(
            self.connection, run_id=self.run_id, results=results
        )
