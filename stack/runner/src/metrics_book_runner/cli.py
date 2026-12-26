"""mbr: run a job now, ask for one, or take the asked-for ones as the jobs container."""

import json
import os
import pkgutil
import platform
import re
import signal
import subprocess
import sys
import tempfile
import time
import traceback
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager, nullcontext, redirect_stdout, suppress
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from types import FrameType
from typing import Annotated, NoReturn
from uuid import UUID

import psycopg
import typer
from psycopg.sql import SQL
from psycopg.types.json import Jsonb

from metrics_book.ops import CHAIN_PENDING
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import Project, ProjectError, load_project
from metrics_book.project.schedules import maintenance_refusal
from metrics_book.secrets import SecretsError, redact
from metrics_book_runner import records
from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.context import (
    JobContext,
    LockLost,
    secret_values,
    wait_for_step_cleanup,
)
from metrics_book_runner.descendants import (
    DescendantsSurvived,
    Lane,
    lane_quiet,
    stop_other_processes,
)
from metrics_book_runner.feed_read import apps_with_feeds
from metrics_book_runner.identity import (
    child_command,
    start_with_credentials,
    sync_credentials,
)
from metrics_book_runner.jobs import Job, JobError, find_job, locate_job
from metrics_book_runner.lane_environment import enter_lane, lane_environment, lane_of
from metrics_book_runner.lock import (
    take_build_lock,
    take_feeds_lock,
    take_model_profile_lock,
)
from metrics_book_runner.protection import protect_process, protection_failure_message
from metrics_book_runner.report import LOAD_STEP, Outcome, measured_steps, report
from metrics_book_runner.schedule import (
    FEEDS_JOB,
    effective_schedules,
    hourly_jobs,
    render_crontab,
    report_schedules,
    request_scheduled_job,
    scheduled_names,
    scheduled_requests,
)
from metrics_book_runner.secret_report import start_secret_report
from metrics_book_runner.serving import prepare_serving
from metrics_book_runner.warehouses import (
    ServingRefusalError,
    WarehouseError,
    load_warehouse,
    prepare_sync_inputs,
    refuse_unsafe_configured_serving_directory,
)

# How long a job no schedule names waits for the build lock.
DEFAULT_MAX_WAIT_SECONDS = 600
IDLE_SECONDS = 2.0
SCHEDULE_OBSERVE_SECONDS = 30
STOPPED_WAITING = "stopped while waiting for the lock"
TRIGGERS: Mapping[str, records.Trigger] = {
    "manual": "manual",
    "schedule": "schedule",
    "deploy": "deploy",
    "bench": "bench",
}

app = typer.Typer(
    no_args_is_help=True, add_completion=False, pretty_exceptions_show_locals=False
)
_reported_lane_pauses: set[str] = set()
# A pause ends once the lane has stayed quiet this long, or once a run is taken.
# A failed run's cleanup runs one reaper per lane uid in turn, and the lane is
# quiet for moments between them; the queue is no less paused for those.
PAUSE_SETTLE_SECONDS = 5.0
_lane_quiet_since: dict[str, float] = {}
app.command("prepare-serving")(prepare_serving)


@app.callback()
def protect_runner() -> None:
    try:
        protect_process()
    except (OSError, AttributeError) as error:
        typer.echo(protection_failure_message(error), err=True)
        raise typer.Exit(code=1) from None


class Stopped(KeyboardInterrupt):
    """Raised by SIGTERM or SIGINT wherever the run is, so the run is recorded.

    A KeyboardInterrupt, so psycopg cancels a query it lands in and the
    connection can still record the run; not an Exception, so a job's own
    `except Exception` cannot swallow it.
    """

    def __init__(self, signum: int) -> None:
        super().__init__(records.STOPPED_BY + signal.Signals(signum).name)
        self.signum = signum


def stop(signum: int, frame: FrameType | None) -> NoReturn:
    raise Stopped(signum)


@contextmanager
def stoppable() -> Iterator[None]:
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        yield
    except Stopped as stopped:
        message = f"mbr: {stopped}"
        typer.echo(message, err=True)
        raise Failed(message, 128 + stopped.signum) from None


class Failed(typer.Exit):
    """An exit that keeps what it said, for a command that answers in JSON."""

    def __init__(self, message: str, code: int) -> None:
        super().__init__(code=code)
        self.message = message


def fail(message: str, *, code: int = 2) -> NoReturn:
    """Reports misuse with 2, or a refused operational request with 1."""
    typer.echo(message, err=True)
    raise Failed(message, code)


def required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        fail(f"{name} is not set; mbr reads it from the jobs container's environment")
    return value


def max_wait(
    project: Project, job: str, arguments: Mapping[str, object] | None = None
) -> float:
    """The wait of the job's schedule for the same sources, or of its first."""
    entries = [s for s in effective_schedules(project.stack.schedules) if s.job == job]
    asked = (arguments or {}).get("sources", [])
    same = [entry for entry in entries if list(entry.sources) == asked]
    return next(
        (entry.max_wait_seconds for entry in same or entries), DEFAULT_MAX_WAIT_SECONDS
    )


def socket_names(
    project: Project, *, feeds: bool = False
) -> tuple[dict[str, float], dict[str, tuple[str, ...]]]:
    """Every name the crontab may ask for with its wait, and the sources of those
    that name some."""
    entries = scheduled_names(project.stack.schedules)
    waits = {name: max_wait(project, name) for name in hourly_jobs(feeds=feeds)}
    for name, entry in entries:
        waits[name] = max_wait(project, entry.job, {"sources": list(entry.sources)})
    return waits, {name: entry.sources for name, entry in entries if entry.sources}


@dataclass(frozen=True)
class Run:
    """A run recorded running, and what finishing it takes."""

    connection: records.Connection
    project: Project
    job: str
    id: str
    git_sha: str
    started_at: datetime

    def finish(
        self,
        status: records.Finished,
        error: str | None,
        *,
        release_locks: bool = True,
    ) -> Outcome:
        outcome = Outcome(
            self.job, self.id, status, self.started_at, datetime.now(UTC), error
        )
        if self.connection.broken:
            # The session ended mid-run; the next run to take the build lock
            # fails this one. Monitoring still hears how it ended.
            typer.echo(
                f"mbr: run {self.id} is not recorded {status}: "
                "its database session ended",
                err=True,
            )
            outcome = replace(outcome, status="failed")
        else:
            records.finish_run(
                self.connection, self.id, status, error, release_locks=release_locks
            )
            row = self.connection.execute(
                "select run.started_at, run.finished_at, "
                "(select requested_at from job_request where run_id = run.id "
                "and trigger = 'schedule' limit 1), "
                "exists(select 1 from run_step where run_id = run.id "
                "and name = %s and kind = 'ops' and status = 'skipped') "
                "from run where id = %s",
                (LOAD_STEP, self.id),
            ).fetchone()
            assert row is not None
            outcome = replace(
                outcome,
                started_at=row[0],
                finished_at=row[1],
                steps=measured_steps(self.connection, self.id),
                scheduled_at=row[2],
                skipped_load=row[3],
            )
        report(outcome, os.environ)
        return outcome


@contextmanager
def skipped_if_stopped(run: Run) -> Iterator[None]:
    """A run stopped before its job starts is recorded skipped, with that cause."""
    try:
        yield
    except Stopped:
        run.finish("skipped", STOPPED_WAITING)
        raise


def execute(
    project: Project,
    job: str,
    *,
    trigger: records.Trigger,
    arguments: Mapping[str, object],
    max_wait_seconds: float | None = None,
) -> Outcome:
    """Records a run of job and runs it once the build lock is free; mbr run."""
    if job == "sync":
        fail("sync_requires_sync_worker: queue through mb sync", code=1)
    if job == "restore_test" and not os.environ.get("BACKUP_AGE_IDENTITY"):
        fail("restore_identity_required: use the isolated restore worker", code=1)
    locate_job(job, project.root)
    git_sha = required("GIT_SHA")
    wait = (
        max_wait(project, job, arguments)
        if max_wait_seconds is None
        else max_wait_seconds
    )
    # The locks are this connection's, so they are let go when it closes.
    with psycopg.connect(required("DATABASE_URL"), autocommit=True) as connection:
        run_id = records.start_run(
            connection,
            job=job,
            trigger="bench" if job == "bench" else trigger,
            git_sha=git_sha,
            scale=Decimal(str(arguments.get("scale", 1))) if job == "bench" else None,
        )
        run = Run(connection, project, job, run_id, git_sha, datetime.now(UTC))
        return run_when_free(run, None, arguments, wait)


def run_when_free(
    run: Run,
    job: Job | JobError | None,
    arguments: Mapping[str, object],
    wait: float,
    request: records.Request | None = None,
) -> Outcome:
    """Runs job once run holds the build lock; skipped if it stays held. A feeds
    run holds its own lane's lock instead and takes the build lock for each load.

    A JobError stands for a job that was not found: the run fails with it
    without taking the lock. request is the one the run was taken from, if any.
    """
    try:
        values = secret_values(run.project, os.environ)
    except (SecretsError, RefusalError, ProjectError) as unreadable:
        # It names a file and a rule, never a value, so it needs no redacting.
        message = str(unreadable)
        if isinstance(unreadable, RefusalError):
            message = f"{unreadable.refusals[0].code}: {message}"
        typer.echo(f"mbr: {message}", err=True)
        return run.finish("failed", message)
    if isinstance(job, JobError):
        return run.finish("failed", redact(str(job), values))
    with skipped_if_stopped(run):
        lock = {
            "model_profiles": take_model_profile_lock,
            FEEDS_JOB: take_feeds_lock,
        }.get(run.job, take_build_lock)
        held = lock(run.connection, wait)
    if not held:
        seconds = f"{round(wait, 1):g}"
        name = "feeds" if run.job == FEEDS_JOB else "build"
        error = f"another run held the {name} lock for all of {seconds} seconds"
        return run.finish("skipped", error)
    # A chain that started late may have written the catalog while this waited.
    if request and (
        settled := records.settle_deploy_catalog(run.connection, request, run.git_sha)
    ):
        return Outcome(
            run.job, run.id, settled, run.started_at, datetime.now(UTC), None
        )
    begun = replace(run, started_at=datetime.now(UTC))
    context = JobContext(
        connection=begun.connection,
        run_id=begun.id,
        project=begun.project,
        git_sha=begun.git_sha,
        args=arguments,
        secret_values=values,
    )
    try:
        try:
            # A build may well be running beside a feeds run, which starts nothing in
            # its lane until a load holds the build lock (jobs/feeds.py).
            if run.job != FEEDS_JOB and not build_lane_quiet(wait=2):
                raise DescendantsSurvived("build_lane_not_quiescent")
            records.begin_run(run.connection, run.id)
            # Project code is imported only once the lane is quiet and locked.
            failure = run_job(job or find_job(run.job, run.project.root), context)
        finally:
            # However the job ended, including by SIGTERM: it may have lost the
            # exception to a cleanup error, a thread or its own except.
            wait_for_step_cleanup()
    except DescendantsSurvived as error:
        # Containment failure stops work even when recording or reporting fails.
        # Keep the failed lane parked with its locks. Exiting here would make
        # the Phase 8 supervisor terminate the container and its healthy peer.
        try:
            try:
                begun.finish("failed", str(error), release_locks=False)
            except BaseException as record_error:
                typer.echo(
                    "mbr: cannot record failed cleanup run "
                    f"({type(record_error).__name__})",
                    err=True,
                )
            typer.echo(f"mbr: {error}; refusing further work", err=True)
        finally:
            cleanup = stop_other_processes()
            try:
                typer.echo(
                    "mbr: build lane stopped; quiescent="
                    + str(cleanup.quiescent).lower(),
                    err=True,
                )
            finally:
                if cleanup.quiescent or platform.system() != "Linux":
                    raise typer.Exit(code=1) from None
                park_lane("build")

    except Stopped as stopped:
        begun.finish("failed", str(stopped))
        raise
    except JobError as error:
        # The job did not load: its run fails with why, and mbr run exits 2.
        begun.finish("failed", context.redact(str(error)))
        raise
    return begun.finish("failed" if failure else "passed", failure)


def run_job(run: Job, context: JobContext) -> str | None:
    """Runs the job; its error, redacted, or None when it passed."""
    try:
        row = context.connection.execute(
            "select job from run where id=%s", (context.run_id,)
        ).fetchone()
        assert row is not None
        refusals = [
            refusal
            for index, entry in enumerate(context.project.stack.schedules)
            if entry.job == row[0]
            and (refusal := maintenance_refusal(entry, index)) is not None
        ]
        if refusals:
            context.record_step(
                "schedule",
                "ops",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
                detail={
                    "refusals": refusals,
                    "effective": [
                        s.cron
                        for s in effective_schedules(context.project.stack.schedules)
                        if s.job in {"backup", "retention"}
                    ],
                },
            )
        run(context)
    except LockLost as lost:
        typer.echo(f"mbr: {lost}", err=True)
        return str(lost)
    # SystemExit too: a job that calls sys.exit() ends its run, not the runner,
    # and its message may hold a secret like any other.
    except (Exception, SystemExit) as error:
        # The traceback goes to the container's log; the run keeps its last line.
        typer.echo(context.redact(traceback.format_exc()), err=True, nl=False)
        return context.redact(f"{type(error).__name__}: {error}")
    return None


def job_arguments(text: str) -> Mapping[str, object]:
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as error:
        fail(f"--args is not JSON: {error}")
    if not isinstance(parsed, dict):
        fail("--args is one JSON object, such as '{\"scale\": 2}'")
    return parsed


def trigger_named(name: str) -> records.Trigger:
    if name not in TRIGGERS:
        fail(f"--trigger is one of {', '.join(TRIGGERS)}, not {name!r}")
    return TRIGGERS[name]


@app.command("run")
def run_command(
    job: Annotated[str, typer.Argument(help="The job's name.")],
    trigger: Annotated[
        str,
        typer.Option(help="What asked: manual, schedule, deploy or bench."),
    ] = "manual",
    arguments: Annotated[
        str,
        typer.Option(
            "--args",
            help="The job's arguments, one JSON object. chain and transform take "
            'dbt selectors, \'{"select": "state:modified+", "exclude": "fct_x"}\', '
            "and '{\"full_refresh\": true}', which builds incremental models "
            "from nothing. chain also takes '{\"skip_load\": true}', which loads "
            "no source and builds from the rows already loaded. load takes "
            '\'{"sources": ["shopify"]}\', which loads these sources and no other. '
            "copy_raw takes '{\"plan\": true}', which copies nothing, and "
            "'{\"again\": true}', which copies every table again.",
        ),
    ] = "{}",
    max_wait_seconds: Annotated[
        float | None,
        typer.Option(
            help="Seconds to wait for the build lock: its schedule's, or 600."
        ),
    ] = None,
    json_output: Annotated[
        bool,
        typer.Option(
            "--json",
            help="Print the run's outcome and each step's measurements as one "
            "JSON document; the job's own output goes to stderr.",
        ),
    ] = False,
) -> None:
    """Run a job now, once the build lock is free, and record the run.

    Exits 0 when it passed, 1 when it failed and 75 when it was skipped.

    Example, rebuilding incremental marts from scratch:
    mbr run chain --args '{"full_refresh": true}' --json
    """
    try:
        with stdout_to_stderr() if json_output else nullcontext():
            outcome = run_now(job, trigger, arguments, max_wait_seconds)
    except Failed as failed:
        if json_output:
            emit_run(run_refused(job, failed.message))
        raise
    if json_output:
        emit_run(run_result(outcome))
    raise typer.Exit(code=outcome.exit_code)


def run_now(
    job: str, trigger: str, arguments: str, max_wait_seconds: float | None
) -> Outcome:
    if job == "model_profiles":
        fail("Use mb model profile to request authorized model work.", code=1)
    if job != "restore_test":
        enter_lane("run")
    triggered = trigger_named(trigger)
    with stoppable():
        try:
            project = load_project()
        except ProjectError as error:
            fail(str(error))
        try:
            return execute(
                project,
                job,
                trigger=triggered,
                arguments=job_arguments(arguments),
                max_wait_seconds=max_wait_seconds,
            )
        except JobError as error:
            # An import error is the job's own code talking.
            fail(redact(str(error), secret_values(project, os.environ)))


@contextmanager
def stdout_to_stderr() -> Iterator[None]:
    """Everything written to stdout goes to stderr, a child process's too, so
    the document mbr run --json prints is all that stdout holds."""
    sys.stdout.flush()
    kept = os.dup(1)
    try:
        os.dup2(2, 1)
        with redirect_stdout(sys.stderr):
            yield
    finally:
        sys.stdout.flush()
        os.dup2(kept, 1)
        os.close(kept)


def emit_run(result: Result) -> None:
    typer.echo(json.dumps(result.document("mbr run"), indent=2))


def run_refused(job: str, message: str) -> Result:
    """What mbr run --json prints when it ends without a finished run."""
    refusal = Refusal(
        codes.RUN_FAILED,
        "job",
        job,
        message,
        "Fix what it says, then run it again; mbr run --help shows the arguments.",
    )
    return Result(refusals=(refusal,), details={"job": job, "run_id": None})


def run_result(outcome: Outcome) -> Result:
    """What mbr run --json prints of a finished run; its error is redacted."""
    refusals: tuple[Refusal, ...] = ()
    if outcome.status != "passed":
        refusals = (
            Refusal(
                codes.RUN_FAILED,
                "status",
                outcome.status,
                outcome.error or "The run did not pass.",
                f"Read the run: mb ops run {outcome.run_id} --json",
            ),
        )
    return Result(
        refusals=refusals,
        details={
            "run_id": outcome.run_id,
            "job": outcome.job,
            "status": outcome.status,
            "duration_seconds": outcome.duration_seconds,
            "steps": [asdict(step) for step in outcome.steps],
        },
    )


def emit_request(request_id: str | None, json_output: bool) -> NoReturn:
    emit(
        "mbr request",
        Result(details={"request_id": request_id}),
        json_output=json_output,
        text=request_id or "",
    )


@app.command()
@refusing("mbr request")
def request(
    job: Annotated[str, typer.Argument(help="The job's name.")],
    expect: Annotated[
        UUID | None,
        typer.Option("--expect", help="The served run to undo, required for rollback."),
    ] = None,
    trigger: Annotated[
        str,
        typer.Option(
            help="What asks: manual, deploy or bench; the crontab asks as schedule."
        ),
    ] = "manual",
    by: Annotated[str, typer.Option(help="Who asks, in words of your own.")] = "manual",
    arguments: Annotated[
        str | None,
        typer.Option(
            "--args",
            help="kit_preview's arguments, one JSON object: target and sizes.",
        ),
    ] = None,
    unless_passed_or_running: Annotated[
        bool,
        typer.Option(
            help="Do not ask after a passed run, a live run or an untaken request."
        ),
    ] = False,
    json_output: Annotated[
        bool,
        typer.Option(
            "--json", help="Return requests and pending-chain refusals as JSON."
        ),
    ] = False,
) -> None:
    """Ask for a run of a job, which a worker takes once it is free.

    Scheduled requests use MB_RUNNER_REQUEST_SOCKET when set, without DATABASE_URL.
    """
    if job == "model_profiles":
        fail("Use mb model profile to request authorized model work.", code=1)
    if job == "rollback" and expect is None:
        fail(
            "rollback requires --expect <served run id>; "
            "read it with mb ops rollback --json",
            code=1,
        )
    # Only the kit render takes arguments here; the job checks them again.
    if arguments is not None and job != "kit_preview":
        fail("--args is for kit_preview only; mb kit preview passes them")
    requested_arguments = job_arguments(arguments) if arguments is not None else {}
    triggered = trigger_named(trigger)
    if triggered == "schedule" and "MB_RUNNER_REQUEST_SOCKET" in os.environ:
        try:
            requested = request_scheduled_job(required("MB_RUNNER_REQUEST_SOCKET"), job)
        except (OSError, ValueError):
            typer.echo("mbr: scheduled request failed; check the worker", err=True)
            raise typer.Exit(code=1) from None
        emit_request(requested or None, json_output)
    # Its name only: a job that fails to import is still asked for, so the
    # worker records the failure as the run's.
    try:
        locate_job(job, load_project().root)
    except (ProjectError, JobError) as error:
        fail(str(error))
    with psycopg.connect(required("DATABASE_URL"), autocommit=True) as connection:
        try:
            with (
                connection.transaction() if unless_passed_or_running else nullcontext()
            ):
                if unless_passed_or_running:
                    connection.execute(
                        "select pg_advisory_xact_lock(hashtext(%s))",
                        (f"metrics_book.first_request.{job}",),
                    )
                    if connection.execute(
                        "select 1 from run where job = %s and (status = 'passed' or "
                        "(status = 'running' and not pg_try_advisory_xact_lock("
                        "hashtext(%s), hashtext(id::text)))) "
                        "union all select 1 from job_request where job = %s "
                        "and taken_at is null limit 1",
                        (job, records.RUN_LOCK, job),
                    ).fetchone():
                        emit_request(None, json_output)
                requested = records.request_job(
                    connection,
                    job,
                    {"expected_run_id": str(expect)}
                    if job == "rollback"
                    else requested_arguments,
                    by=by,
                    trigger=triggered,
                )
            emit_request(requested, json_output)
        except records.ChainPendingError as error:
            if triggered == "schedule" or unless_passed_or_running:
                emit_request(None, json_output)
            raise RefusalError([CHAIN_PENDING]) from error
        except records.RecordError as error:
            fail(str(error), code=1)


def build_lane_quiet(*, wait: float = 0) -> bool:
    deadline = time.monotonic() + wait
    try:
        while platform.system() == "Linux" and not lane_quiet("build"):
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.01)
        return True
    except Exception:
        return False


def take_and_run(
    connection: records.Connection,
    project: Project,
    git_sha: str,
    *,
    restore_only: bool = False,
    feeds: bool | None = None,
) -> bool:
    """Runs the oldest request no one has taken; False when there is none."""
    if feeds is not True and not build_lane_quiet():
        _lane_quiet_since.pop("build", None)
        if "build" not in _reported_lane_pauses:
            _reported_lane_pauses.add("build")
            try:
                typer.echo("mbr: build_lane_not_quiescent; queue paused", err=True)
            except OSError:
                return False
        return False
    quiet_since = _lane_quiet_since.setdefault("build", time.monotonic())
    if time.monotonic() - quiet_since >= PAUSE_SETTLE_SECONDS:
        _reported_lane_pauses.discard("build")
    request = records.take_request(
        connection, git_sha, restore_only=restore_only, feeds=feeds
    )
    if request is None:
        return False
    _reported_lane_pauses.discard("build")
    if records.settle_deploy_catalog(connection, request, git_sha):
        return True
    started_at = datetime.now(UTC)
    run = Run(connection, project, request.job, request.run_id, git_sha, started_at)
    wait = max_wait(project, request.job, request.args)
    if request.trigger == "schedule":
        # Only the crontab's requests count their time in the queue: after a
        # run that overran, the ones its next times made are skipped, not run
        # late in a row. A manual, deploy or bench request is someone asking
        # now, and runs however long it queued.
        wait -= request.queued_seconds
    with skipped_if_stopped(run):
        if wait <= 0:
            run.finish("skipped", "waited past max_wait_seconds in the queue")
            return True
        try:
            locate_job(request.job, project.root)
            job: Job | JobError | None = None
        except JobError as error:
            # Asked for through the api, which does not know the project's jobs.
            job = error
    # A job that fails to import has its run record why; the worker goes on.
    with suppress(JobError):
        run_when_free(run, job, request.args, wait, request)
    return True


def wait_for_migrations(
    connection: records.Connection, *, timeout_seconds: float = 300
) -> None:
    deadline = time.monotonic() + timeout_seconds
    waiting = False
    while connection.execute("select to_regclass('job_request')").fetchone() == (None,):
        if not waiting:
            typer.echo("Waiting for the api's migrations", err=True)
            waiting = True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            fail("The api's migrations did not finish; restarting the worker", code=1)
        time.sleep(min(2, remaining))


def enqueue_deploy_catalog(
    connection: records.Connection, git_sha: str, *, periodic_observation: bool = False
) -> None:
    """Ask once per image, serializing concurrent starts inside Postgres.

    Revisiting an image does not refresh the catalog; mbr run catalog does. But a
    request that another image's worker took, as after a quick rollback, did nothing
    for this image, which then asks again.
    The worker lets the deploy's own chain go first (records.DEPLOY_CATALOG_HELD).
    So another image's request may still wait: this image asks for itself all the
    same, which gives it its first-seen time and its own grace period, and the
    older request then ends without work.
    """
    wait_for_migrations(connection)
    with connection.transaction():
        # A fresh statement after the lock sees the previous starter's insert.
        # An advisory lock inside the insert would keep its pre-wait snapshot.
        connection.execute(
            "select pg_advisory_xact_lock(hashtext(%s))",
            ("metrics_book.catalog_enqueue",),
        )
        published = connection.execute(
            "select exists (select 1 from run_step s join run r on r.id=s.run_id "
            "where s.name='publish' and s.kind='publish' and s.status='passed' "
            "and r.trigger <> 'bench')"
        ).fetchone()
        if published != (True,):
            # Schedule deadlines need a durable first-seen deployment even
            # before marts exist. A zero-work core run cannot fail a catalog.
            connection.execute(
                "insert into job_request(job,args,trigger,requested_by) "
                "select 'noop',%s,'deploy','worker' "
                "where not exists (select 1 from job_request "
                "where trigger='deploy' and args->>'git_sha'=%s) "
                "and not exists (select 1 from run "
                "where trigger='deploy' and git_sha=%s)",
                (Jsonb({"git_sha": git_sha}), git_sha, git_sha),
            )
            return
        # The observer polls again. Between publish and catalog the same
        # chain already owns this refresh. A stopped runner loses its lock.
        if (
            periodic_observation
            and connection.execute(
                "select 1 from run r join run_step s on s.run_id = r.id "
                "where r.git_sha = %s and r.job = 'chain' and r.status = 'running' "
                "and r.trigger <> 'bench' and s.name = 'publish' "
                "and s.kind = 'publish' and s.status = 'passed' "
                "and not pg_try_advisory_xact_lock("
                "hashtext(%s), hashtext(r.id::text)) limit 1",
                (git_sha, records.RUN_LOCK),
            ).fetchone()
        ):
            return
        connection.execute(
            SQL(
                "insert into job_request (job, args, trigger, requested_by) "
                "select 'catalog', %s, 'deploy', 'worker' "
                "where not exists (select 1 from catalog_sync "
                "where status = 'passed' and git_sha = %s) "
                "and not exists (select 1 from job_request where job = 'catalog' "
                "and ((trigger = 'deploy' and args->>'git_sha' = %s "
                "and not exists (select 1 from run "
                "where run.id = job_request.run_id and run.git_sha <> %s)) "
                "or (taken_at is null and not {deploy_catalog})))"
            ).format(deploy_catalog=records.DEPLOY_CATALOG),
            (Jsonb({"git_sha": git_sha}), git_sha, git_sha, git_sha),
        )


STABLE_CODE = re.compile(r"[a-z][a-z0-9_.]*")


def startup_refusal(error: WarehouseError | RefusalError) -> dict[str, object] | None:
    """The refusal line when it names what it measured; its code is always stable."""
    if isinstance(error, RefusalError):
        formatted = asdict(error.refusals[0])
        if not STABLE_CODE.fullmatch(error.refusals[0].code):
            formatted["code"] = "sync_startup_refused"
        return {"stage": "sync_startup_refused", **formatted}
    if error.field is None or error.value is None or not error.suggestion:
        return None
    code = getattr(error, "code", None) or str(error)
    if not isinstance(code, str) or not STABLE_CODE.fullmatch(code):
        code = "sync_startup_refused"
    refusal: dict[str, object] = {
        "stage": "sync_startup_refused",
        "code": code,
        "field": error.field,
        "value": error.value,
    }
    if error.rule:
        refusal["rule"] = error.rule
    refusal["suggestion"] = error.suggestion
    return refusal


@app.command()
def worker(
    with_scheduler: Annotated[
        bool, typer.Option(help="Also run supercronic on stack.yml's schedules.")
    ] = False,
) -> None:
    """Queue a catalog sync once per image, then run requests oldest first.

    Sync startup refuses credential payloads over 16384 encoded bytes.
    """
    if not with_scheduler:
        enter_lane("worker")
    # Refused before anything is taken: a taken request's run names its code.
    git_sha = required("GIT_SHA")
    database_url = required("DATABASE_URL")
    try:
        project = load_project()
    except ProjectError as error:
        fail(str(error))
    try:
        refuse_unsafe_configured_serving_directory()
        if with_scheduler:
            from metrics_book_runner.sync_startup import delivery_commands

            deliveries = delivery_commands(project)
        elif project.syncs and os.environ.get("MB_SYNC_ENABLED") == "1":
            prepare_sync_inputs(project.stack.warehouse)
    except ServingRefusalError as error:
        fail(str(error), code=1)
    except (WarehouseError, RefusalError) as error:
        if refusal := startup_refusal(error):
            fail(json.dumps(refusal, default=str), code=1)
        fail("sync_startup_refused (WarehouseError)", code=1)
    except Exception as error:
        # Driver errors may contain logins. Refuse before claiming any work.
        fail(f"sync_startup_refused ({type(error).__name__})", code=1)
    feeds = bool(apps_with_feeds(project.root))
    if with_scheduler:
        try:
            rendered = render_crontab(project.stack.schedules, feeds=feeds)
        except ValueError as error:
            fail(str(error))
        with psycopg.connect(database_url, autocommit=True) as connection:
            enqueue_deploy_catalog(connection, git_sha)
        # The crontab only asks for runs; the worker child takes them.
        children = [["supercronic"], [sys.argv[0], "worker"]]
        children.extend(deliveries)
        if feeds:
            children.append([sys.argv[0], "feeds-worker"])
        if os.environ.get("VICTORIAMETRICS_URL"):
            children.append([sys.argv[0], "observe-schedules"])
        with tempfile.TemporaryDirectory(prefix="mbr-") as directory:
            crontab = Path(directory) / "crontab"
            crontab.write_text(rendered)
            crontab.chmod(0o600)
            children[0].append(str(crontab))
            start_secret_report(project, os.environ)
            raise typer.Exit(
                code=supervise(
                    children,
                    project=project,
                    request_socket=os.path.relpath(Path(directory) / "request.sock"),
                )
            )
    store = None
    try:
        store = load_warehouse(project.stack.warehouse)
        store.remove_stale_staging()
    except WarehouseError as error:
        typer.echo(f"serving_bootstrap_failed: {error}", err=True)
    with stoppable(), psycopg.connect(database_url, autocommit=True) as connection:
        enqueue_deploy_catalog(connection, git_sha)
        with tempfile.TemporaryDirectory(prefix="mbr-") as directory:
            path = os.environ.get(
                "MB_RUNNER_REQUEST_SOCKET",
                os.path.relpath(Path(directory) / "request.sock"),
            )
            with scheduled_requests(
                path, database_url, *socket_names(project, feeds=feeds)
            ):
                from metrics_book_runner.jobs import records_refresh, serving_tables
                from metrics_book_runner.jobs.map_tiles import due_check
                from metrics_book_runner.jobs.model_profiles import enqueue_due
                from metrics_book_runner.manual_runs import due_upkeep

                profile_enabled = (
                    project.stack.publish_model_previews
                    or bool(project.stack.model_previews)
                    or (project.root / "access/anonymous.yml").is_file()
                )
                map_tiles_due = due_check(project.root)
                upkeep_due = due_upkeep(project.stack)
                upkeep_due(connection)
                refresh_records = records_refresh.builds_part(store)
                if refresh_records:
                    records_refresh.listen(connection)
                while True:
                    # A feeds run waits on apps, so another worker has those.
                    if not take_and_run(
                        connection, project, git_sha, feeds=False if feeds else None
                    ):
                        upkeep_due(connection)
                        # A saved target next: someone is waiting to see it.
                        if refresh_records and records_refresh.request_due(
                            connection, git_sha
                        ):
                            continue
                        # A manifest this cannot read is the observer's to report.
                        with suppress(
                            WarehouseError, ArtifactError, OSError, ValueError
                        ):
                            # Before the work below, which it would give way to.
                            if serving_tables.request_due(connection, store):
                                continue
                        if profile_enabled:
                            enqueue_due(connection, git_sha)
                        map_tiles_due(connection)
                        if refresh_records:
                            records_refresh.wait_for_save(connection, IDLE_SECONDS)
                        else:
                            time.sleep(IDLE_SECONDS)


@app.command("feeds-worker")
def feeds_worker() -> None:
    """Run the feeds job's requests, beside the builds and never in their way."""
    enter_lane("feeds-worker")
    from metrics_book_runner.feed_fetch import clear, is_stuck

    # What a killed worker left holds an app's token until something ends it. The
    # supervisor starts this again until it is gone.
    if not clear():
        raise typer.Exit(code=1)
    project = load_project()
    git_sha = required("GIT_SHA")
    with (
        stoppable(),
        psycopg.connect(required("DATABASE_URL"), autocommit=True) as connection,
    ):
        while True:
            if not take_and_run(connection, project, git_sha, feeds=True):
                time.sleep(IDLE_SECONDS)
            if is_stuck():
                # The supervisor starts another, which reads nothing until it has
                # stopped what this one could not.
                raise typer.Exit(code=1)


@app.command("jobs")
def list_jobs(json_output: Annotated[bool, typer.Option("--json")] = False) -> None:
    """List available core and project jobs without executing project code."""
    from metrics_book_runner import jobs

    project = load_project()
    names = {module.name for module in pkgutil.iter_modules(jobs.__path__)}
    names.update(
        path.stem
        for path in (project.root / "jobs").glob("*.py")
        if not path.stem.startswith("_")
    )
    rows = [
        {"job": name, "source": locate_job(name, project.root)}
        for name in sorted(names)
    ]
    typer.echo(
        json.dumps(rows) if json_output else "\n".join(row["job"] for row in rows)
    )


@app.command("restore-worker")
def restore_worker() -> None:
    """Run core restore tests only, without project jobs or a scheduler."""
    ready = Path("/tmp/restore-ready")
    ready.unlink(missing_ok=True)
    if not all(
        os.environ.get(name)
        for name in (
            "BACKUP_AGE_IDENTITY",
            "RESTORE_DATABASE_URL",
            "RESTORE_REQUEST_DATABASE_URL",
            "RESTORE_ADMIN_DATABASE_URL",
        )
    ):
        typer.echo(
            "restore: restore_configuration_required: check missing names "
            "with mb secrets check, configure /restore on the host, then start "
            "mb secrets start --container restore with Infisical. For env or sops, "
            "use the operator's reviewed host startup mapping for restore; "
            "for sops, mb secrets init prepares the restore file first.",
            err=True,
        )
        with stoppable():
            while True:
                time.sleep(IDLE_SECONDS)
    from metrics_book_runner.restore import (
        RestoreError,
        end_other_sessions,
        target,
        terminate,
    )

    # Restored tables from an interrupted run are no refusal here: the next locked
    # cleanup removes them, and refuses whatever it cannot.
    reported = False
    with stoppable():
        while True:
            try:
                # First, and on every pass: a killed worker's archive may still be
                # writing to the disk live Postgres shares, and may have moved its
                # role so that target() refuses. Only the admin login can end it then.
                terminate()
                sandbox, _ = target()
                with sandbox:
                    end_other_sessions(sandbox)
                break
            except (RestoreError, psycopg.Error):
                # Driver errors can contain connection details; keep guidance fixed.
                if not reported:
                    typer.echo(
                        "restore: restore_target_refused: sandbox unavailable or "
                        "unsafe. No requests taken; retrying. If it stays refused, "
                        "follow the reset in docs/operations/backup-restore.md.",
                        err=True,
                    )
                    reported = True
                time.sleep(IDLE_SECONDS)
    project = load_project()
    with (
        stoppable(),
        psycopg.connect(
            required("RESTORE_REQUEST_DATABASE_URL"), autocommit=True
        ) as connection,
    ):
        wait_for_migrations(connection)
        ready.touch(mode=0o600)
        try:
            while True:
                if not take_and_run(
                    connection, project, required("GIT_SHA"), restore_only=True
                ):
                    time.sleep(IDLE_SECONDS)
        finally:
            ready.unlink(missing_ok=True)


def schedule_observe_interval(override: float | None) -> float:
    """The production interval, or a shorter one that only tests pass."""
    if override is None:
        return SCHEDULE_OBSERVE_SECONDS
    if not 1 <= override <= SCHEDULE_OBSERVE_SECONDS:
        fail(
            f"--test-observe-seconds {override} is outside 1 to "
            f"{SCHEDULE_OBSERVE_SECONDS}"
        )
    return override


@app.command()
def observe_schedules(
    test_observe_seconds: Annotated[
        float | None,
        typer.Option(
            "--test-observe-seconds",
            hidden=True,
            help="Tests only: observe every N seconds, from 1 to 30.",
        ),
    ] = None,
) -> None:
    """Publish schedule deadlines every 30 seconds, independently of job work."""
    interval = schedule_observe_interval(test_observe_seconds)
    enter_lane("observe-schedules")
    if not os.environ.get("VICTORIAMETRICS_URL"):
        return
    project = load_project()
    database_url, git_sha = required("DATABASE_URL"), required("GIT_SHA")
    with stoppable():
        while True:
            try:
                with psycopg.connect(
                    database_url,
                    autocommit=True,
                    connect_timeout=10,
                    options="-c lock_timeout=5s -c statement_timeout=10s",
                    application_name="metrics_book_schedule_observer",
                ) as connection:
                    enqueue_deploy_catalog(
                        connection, git_sha, periodic_observation=True
                    )
                    try:
                        missing = load_warehouse(
                            project.stack.warehouse
                        ).serving_catalog_missing()
                    except (WarehouseError, OSError) as error:
                        typer.echo(
                            "mbr: schedule observation failed "
                            f"({type(error).__name__}); "
                            "retrying",
                            err=True,
                        )
                        missing = True
                    report_schedules(
                        connection,
                        project.stack.schedules,
                        git_sha,
                        os.environ,
                        datetime.now(UTC),
                        serving_catalog_missing=missing,
                    )
            except (psycopg.Error, WarehouseError, OSError) as error:
                typer.echo(
                    "mbr: schedule observation failed "
                    f"({type(error).__name__}); "
                    "retrying",
                    err=True,
                )
            time.sleep(interval)


# How often the supervisor says again that a lane is still stopped.
STOPPED_ALERT_SECONDS = 60


def alert_lane(lane: Lane) -> None:
    try:
        typer.echo(f"mbr: {lane}_lane_stopped; cleanup required", err=True)
    except OSError:
        # Broken diagnostics must not release a stopped lane's live locks.
        typer.echo(f"mbr: {lane}_lane_stopped; stderr unavailable")
    now = datetime.now(UTC)
    if lane == "sync":
        from metrics_book_runner.sync_monitoring import SyncHealth, report_sync_health

        report_sync_health(SyncHealth(now, now, False), os.environ, now)
    elif lane == "actions":
        from metrics_book_runner.sync_monitoring import report_action_lane

        report_action_lane(os.environ, stopped=True)
    else:
        report(
            Outcome("chain", "", "failed", now, now, "build_lane_stopped"), os.environ
        )


def park_lane(lane: Lane) -> NoReturn:
    # Local macOS runs cannot host isolated lanes. Refuse recovery there instead
    # of waiting forever for a Linux-only process-credential proof.
    if platform.system() != "Linux":
        raise typer.Exit(code=1)
    while True:
        alert_lane(lane)
        if stop_other_processes(lane=lane).quiescent:
            # The failure latch lives for this process's lifetime. Its supervisor
            # must start a fresh interpreter, after independently proving cleanup.
            raise typer.Exit(code=1)
        time.sleep(30)


@app.command("sync-worker")
def sync_worker(
    state_uri: Annotated[
        str, typer.Option(help="Private uid-1003 dlt state file URI.")
    ],
) -> None:
    """Run the core sync lane, with notifications. Release preflight must authorize
    its startup."""
    enter_lane("sync-worker")
    from metrics_book_runner.identity import is_worker
    from metrics_book_runner.sync_worker import work

    project = load_project()
    if not project.syncs and not any(
        project.stack.notifications.get(channel) is True
        for channel in ("email", "slack")
    ):
        return
    if not is_worker():
        fail("sync_worker_identity: use the checked Linux jobs runtime", code=1)
    try:
        work(project, state_uri, required("DATABASE_URL"), required("GIT_SHA"))
    except typer.Exit:
        raise
    except (Exception, LockLost) as error:
        # Driver diagnostics and CLI traceback locals may contain login values.
        typer.echo(f"mbr: sync_worker_stopped ({type(error).__name__})", err=True)
        raise typer.Exit(code=1) from None


@app.command("action-worker")
def action_worker() -> None:
    """Send what people and agents queued with actions, beside the syncs and never
    behind them. Release preflight must authorize its startup."""
    enter_lane("action-worker")
    from metrics_book.project.connection_operations import has_connection_actions
    from metrics_book_runner.identity import is_worker
    from metrics_book_runner.sync_worker import work_actions

    project = load_project()
    if not has_connection_actions(project.root):
        return
    if not is_worker():
        fail("action_worker_identity: use the checked Linux jobs runtime", code=1)
    try:
        work_actions(project)
    except typer.Exit:
        raise
    except Exception as error:
        # Driver diagnostics and CLI traceback locals may contain login values.
        typer.echo(f"mbr: action_worker_stopped ({type(error).__name__})", err=True)
        raise typer.Exit(code=1) from None


def supervise(
    argvs: Sequence[Sequence[str]],
    *,
    project: Project | None = None,
    request_socket: str | None = None,
) -> int:
    """Keep peer lanes alive; restart a failed lane only after proven cleanup."""
    environment = dict(os.environ)
    if request_socket is not None:
        environment["MB_RUNNER_REQUEST_SOCKET"] = request_socket

    lanes = {tuple(argv): lane_of(argv) for argv in argvs}
    environments = {
        tuple(argv): lane_environment(lanes[tuple(argv)], project, environment)
        for argv in argvs
    }

    def launch(argv: Sequence[str]) -> subprocess.Popen[bytes]:
        selected = lanes[tuple(argv)]
        if selected in ("sync", "actions"):
            values = environments[tuple(argv)]
            credentials = sync_credentials(
                values, worker=True, action=selected == "actions"
            )
            return start_with_credentials(
                lambda fd: [*argv, "--mb-sync-credentials-fd", str(fd)],
                environment={k: v for k, v in values.items() if k not in credentials},
                credentials=credentials,
            )
        return subprocess.Popen(
            child_command(argv, maintenance=True) if argv[0] == "supercronic" else argv,
            env=environments[tuple(argv)],
        )

    children = {}
    stopped_lanes: dict[Lane, Sequence[str]] = {}
    parked_lanes: set[Lane] = set()

    def park_refused(lane: Lane, error: ValueError) -> None:
        cause = (
            str(error) if STABLE_CODE.fullmatch(str(error)) else type(error).__name__
        )
        typer.echo(f"mbr: {lane}_lane_launch_refused ({cause})", err=True)
        parked_lanes.add(lane)

    for argv in argvs:
        try:
            child = launch(argv)
        except ValueError as error:
            refused = lanes[tuple(argv)]
            if refused not in ("sync", "actions"):
                raise
            stopped_lanes[refused] = argv
            park_refused(refused, error)
            alert_lane(refused)
            continue
        children[child.pid] = (child, argv)
    stopping = False
    stopped_helpers: dict[tuple[str, ...], float] = {}
    last_recovery = 0.0
    alerted: dict[Lane, float] = {}

    def forward(signum: int, frame: FrameType | None) -> None:
        nonlocal stopping
        stopping = True
        for pid in children:
            try:
                os.kill(pid, signum)
            except ProcessLookupError:
                continue

    signal.signal(signal.SIGTERM, forward)
    signal.signal(signal.SIGINT, forward)
    while children or stopped_lanes or stopped_helpers:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            pid, status = 0, 0
        if pid:
            ended = children.pop(pid, None)
            if ended is None:
                continue
            child, argv = ended
            child.returncode = os.waitstatus_to_exitcode(status)
            selected = lanes[tuple(argv)]
            lane: Lane | None = (
                selected if selected in ("build", "sync", "actions") else None
            )
            if not stopping and lane is not None:
                stopped_lanes[lane] = argv
                alert_lane(lane)
                with suppress(OSError):
                    typer.echo(
                        f"mbr: {lane} lane process {pid} exited {child.returncode}",
                        err=True,
                    )
            else:
                # Non-lane helper exits retain the legacy standalone contract.
                # In the jobs runtime they must not tear down a healthy lane.
                has_lane = stopped_lanes or any(
                    lanes[tuple(child)] in ("build", "sync", "actions")
                    for _, child in children.values()
                )
                if not has_lane or stopping:
                    forward(signal.SIGTERM, None)
                    for child_pid, (child, _) in list(children.items()):
                        _, code = os.waitpid(child_pid, 0)
                        child.returncode = os.waitstatus_to_exitcode(code)
                    result = os.waitstatus_to_exitcode(status)
                    return result if result >= 0 else 128 - result
                stopped_helpers[tuple(argv)] = time.monotonic() + 2
        if not stopping and time.monotonic() - last_recovery >= 2:
            for helper, due in list(stopped_helpers.items()):
                if time.monotonic() < due:
                    continue
                try:
                    child = launch(helper)
                except OSError:
                    stopped_helpers[helper] = time.monotonic() + 2
                    typer.echo("mbr: helper_restart_refused; retrying", err=True)
                    continue
                children[child.pid] = (child, helper)
                del stopped_helpers[helper]
                typer.echo(
                    f"mbr: supervisor_helper_restarted: {' '.join(helper)}", err=True
                )
            for lane, argv in list(stopped_lanes.items()):
                if lane in parked_lanes:
                    continue
                if stop_other_processes(lane=lane).quiescent:
                    try:
                        # A killed worker cannot unlink its private listener.
                        # Its supervisor owns this path and has proved it dead.
                        if lane == "build" and request_socket is not None:
                            Path(request_socket).unlink(missing_ok=True)
                        child = launch(argv)
                    except (OSError, ValueError) as error:
                        if isinstance(error, ValueError) and lane == "build":
                            raise
                        if isinstance(error, ValueError):
                            park_refused(lane, error)
                            continue
                        typer.echo("mbr: lane_restart_refused; retrying", err=True)
                        continue
                    children[child.pid] = (child, argv)
                    del stopped_lanes[lane]
                    alerted.pop(lane, None)
                    with suppress(OSError):
                        typer.echo(
                            f"mbr: {lane} lane restarted after proven cleanup; "
                            f"pid={child.pid}",
                            err=True,
                        )
            last_recovery = time.monotonic()
            for lane in stopped_lanes:
                # Said once it can be lost, and only a lane that works says otherwise.
                since = alerted.setdefault(lane, last_recovery)
                if last_recovery - since >= STOPPED_ALERT_SECONDS:
                    alert_lane(lane)
                    alerted[lane] = last_recovery
        if stopping and not children:
            return 143
        time.sleep(0.05)
    return 0
