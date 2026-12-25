"""The crontab supercronic runs, with project and core schedules."""

import errno
import json
import os
import re
import signal
import socket
import sys
import threading
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import datetime

import croniter
import psycopg
from psycopg.types.json import Jsonb

from metrics_book.project import Schedule
from metrics_book.project.schedules import (
    effective_schedules as effective_schedules,
)
from metrics_book.project.schedules import (
    maintenance_refusal,
    next_job_deadline,
)
from metrics_book.project.schedules import (
    next_occurrence as next_occurrence,
)
from metrics_book.project.schedules import (
    schedule_heartbeat_seconds as schedule_heartbeat_seconds,
)
from metrics_book_runner.records import (
    ChainPendingError,
    Connection,
    RecordError,
    request_job,
)
from metrics_book_runner.report import monitoring_headers, reviewed_job, send

# Core jobs the worker schedules hourly; a project schedule cannot replace them.
HOURLY_JOBS = ("expire_query_results", "usage")
# As HOURLY_JOBS, in a project whose apps declare a feed (feed_read.py).
FEEDS_JOB = "feeds"
FEEDS_CRON = "0 * * * *"


def scheduled_names(schedules: Sequence[Schedule]) -> list[tuple[str, Schedule]]:
    """Every effective schedule and the name its crontab line asks for: the job,
    or for an entry with sources the job and the entry's number in stack.yml, like
    load:2. The sources themselves stay in the worker, which reads stack.yml."""
    return [
        (f"{entry.job}:{schedules.index(entry)}" if entry.sources else entry.job, entry)
        for entry in effective_schedules(schedules)
    ]


def _receive_line(client: socket.socket, deadline: float) -> bytes:
    message = b""
    while b"\n" not in message and len(message) <= 256:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("scheduled request timed out")
        client.settimeout(remaining)
        chunk = client.recv(257 - len(message))
        if not chunk:
            break
        message += chunk
    return message


def request_scheduled_job(path: str, job: str) -> str:
    deadline = time.monotonic() + 5
    while True:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(max(0.001, deadline - time.monotonic()))
            try:
                client.connect(path)
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("schedule socket backlog stayed full") from None
                time.sleep(0.01)
                continue
            client.settimeout(max(0.001, deadline - time.monotonic()))
            client.sendall(job.encode() + b"\n")
            response = _receive_line(client, deadline)
        if response == b"skipped\n":
            return ""
        if not re.fullmatch(rb"[0-9a-f-]{36}\n", response):
            raise ValueError("scheduled request refused")
        return response.decode().strip()


@contextmanager
def scheduled_requests(
    path: str,
    database_url: str,
    jobs: Mapping[str, float],
    sources: Mapping[str, Sequence[str]] | None = None,
) -> Iterator[None]:
    # Four bounded handlers let an idle connection expire without blocking cron.
    stopped = threading.Event()
    failure_lock = threading.Lock()
    refusal_lock = threading.Lock()
    refusal_count = 0
    next_refusal_log = 0.0

    def log_refusal() -> None:
        nonlocal refusal_count, next_refusal_log
        with refusal_lock:
            refusal_count += 1
            now = time.monotonic()
            if now >= next_refusal_log:
                print(
                    "mbr: scheduled request refused or unanswered "
                    f"count={refusal_count}",
                    file=sys.stderr,
                )
                refusal_count = 0
                next_refusal_log = now + 60

    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(path)
        listener.listen(16)
        listener.settimeout(0.2)

        def serve() -> None:
            while not stopped.is_set():
                try:
                    client, _ = listener.accept()
                except TimeoutError:
                    continue
                except OSError as error:
                    if stopped.is_set():
                        return
                    print(
                        f"mbr: schedule accept failed ({type(error).__name__})",
                        file=sys.stderr,
                    )
                    if error.errno in {
                        errno.EINTR,
                        errno.ECONNABORTED,
                        errno.EMFILE,
                        errno.ENFILE,
                        errno.ENOBUFS,
                        errno.ENOMEM,
                    }:
                        stopped.wait(0.05)
                        continue
                    # A dead listener must stop the worker, not silently lose cron.
                    with failure_lock:
                        if not stopped.is_set():
                            stopped.set()
                            os.kill(os.getpid(), signal.SIGTERM)
                    return
                with client:
                    response = b"refused\n"
                    try:
                        message = _receive_line(client, time.monotonic() + 0.1)
                        if (
                            not re.fullmatch(
                                rb"[a-z][a-z0-9_]*(:[0-9]{1,4})?\n", message
                            )
                            or len(message) > 256
                        ):
                            raise ValueError("invalid scheduled job name")
                        name = message[:-1].decode()
                        if name not in jobs:
                            raise ValueError("job has no schedule")
                        job = name.partition(":")[0]
                        named = (sources or {}).get(name)
                        arguments = {"sources": list(named)} if named else {}
                        with (
                            psycopg.connect(
                                database_url,
                                autocommit=True,
                                connect_timeout=2,
                                options="-c statement_timeout=2s -c lock_timeout=2s",
                                application_name="metrics_book_schedule_socket",
                            ) as connection,
                            connection.transaction(),
                        ):
                            # The transaction lock serializes admission across workers,
                            # including a restart; manual requests do not take it.
                            connection.execute(
                                "select pg_advisory_xact_lock(hashtextextended(%s, 0))",
                                ("schedule_socket:" + job,),
                            )
                            pending = connection.execute(
                                "select 1 from job_request where job = %s "
                                "and args = %s "
                                "and trigger = 'schedule' "
                                "and requested_by = 'schedule' "
                                "and taken_at is null and completed_at is null "
                                "and requested_at > clock_timestamp() "
                                "- make_interval(secs => %s) limit 1",
                                (job, Jsonb(arguments), jobs[name]),
                            ).fetchone()
                            if pending is not None and job != "chain":
                                raise ValueError("scheduled request already pending")
                            response = (
                                request_job(
                                    connection,
                                    job,
                                    arguments,
                                    by="schedule",
                                    trigger="schedule",
                                )
                                + "\n"
                            ).encode()
                    except ChainPendingError:
                        response = b"skipped\n"
                    except (OSError, ValueError, psycopg.Error, RecordError):
                        log_refusal()
                    try:
                        client.sendall(response)
                    except OSError:
                        log_refusal()

        threads = [
            threading.Thread(target=serve, name="scheduled_requests") for _ in range(4)
        ]
        try:
            for thread in threads:
                thread.start()
            yield
        finally:
            stopped.set()
            for thread in threads:
                if thread.ident is not None:
                    thread.join()


def report_schedules(
    connection: Connection,
    schedules: Sequence[Schedule],
    git_sha: str,
    environ: Mapping[str, str],
    now: datetime,
    *,
    serving_catalog_missing: bool = False,
) -> None:
    schedules = effective_schedules(schedules)
    if not (origin := environ.get("VICTORIAMETRICS_URL")) or not schedules:
        return
    # The worker enqueues its deploy catalog before starting the companion.
    # Existing runs anchor an image whose catalog already completed.
    row = connection.execute(
        """select coalesce(
            (select min(requested_at) from job_request
                where trigger = 'deploy' and args->>'git_sha' = %s),
            (select min(started_at) from run
                where git_sha = %s and trigger = 'deploy'))""",
        (git_sha, git_sha),
    ).fetchone()
    observed = row[0] if row is not None else None
    # By the sources too: a load of one source says nothing about a load of all.
    successes: dict[tuple[str, tuple[str, ...]], datetime] = {
        (job, tuple(sources or ())): at
        for job, sources, at in connection.execute(
            """select request.job, request.args->'sources', max(request.requested_at)
            from job_request request
            join run on run.id = request.run_id and run.job = request.job
            where request.trigger = 'schedule' and run.status = 'passed'
                and run.trigger = 'schedule'
            group by request.job, request.args->'sources'"""
        ).fetchall()
    }
    deadlines: dict[str, datetime] = {}
    for schedule in schedules:
        job = reviewed_job(schedule.job, environ)
        anchor = successes.get((schedule.job, schedule.sources), observed)
        if anchor is None:
            print(
                f"mbr: schedule {job} omitted (ScheduleHistoryMissing)", file=sys.stderr
            )
            continue
        try:
            deadline = next_job_deadline(
                schedule.cron, anchor, schedule.max_wait_seconds
            )
        except (croniter.CroniterError, OverflowError) as error:
            print(
                f"mbr: schedule {job} omitted ({type(error).__name__})", file=sys.stderr
            )
            continue
        deadlines[job] = min(deadlines.get(job, deadline), deadline)
    lines = []
    for job, deadline in sorted(deadlines.items()):
        label = f'{{job="{job}"}}'
        lines += [
            f"job_next_deadline_timestamp_seconds{label} {deadline.timestamp():.3f}",
            f"job_schedule_observed_timestamp_seconds{label} {now.timestamp():.3f}",
        ]
    lines.append(f"metrics_book_serving_catalog_missing {int(serving_catalog_missing)}")
    if lines:
        send(
            "VICTORIAMETRICS_URL",
            origin,
            path="/api/v1/import/prometheus",
            content="\n".join(lines) + "\n",
            headers=monitoring_headers(environ),
        )


def hourly_jobs(*, feeds: bool) -> tuple[str, ...]:
    return (*HOURLY_JOBS, FEEDS_JOB) if feeds else HOURLY_JOBS


def render_crontab(schedules: Sequence[Schedule], *, feeds: bool = False) -> str:
    """Each entry asks for a run, which a worker then takes.

    A line only inserts a job_request, so a run that overlaps the next one's
    time waits for the build lock in the worker rather than starting twice.
    Cron text becomes shell input in supercronic. Validate its characters and
    recurrence here even when the caller bypasses the project check.
    """
    for index, entry in enumerate(schedules):
        if not re.fullmatch(r"[a-z][a-z0-9_]*", entry.job):
            raise ValueError(f"schedules[{index}].job must be snake_case")
        try:
            if not re.fullmatch(r"[0-9A-Za-z*/,-]+( [0-9A-Za-z*/,-]+){4}", entry.cron):
                raise ValueError("cron needs five space-separated fields")
            next(croniter.croniter(entry.cron))
        except (ValueError, croniter.CroniterError) as error:
            raise ValueError(
                f"schedules[{index}].cron cannot schedule safely"
            ) from error
    refusals = [
        maintenance_refusal(entry, index) for index, entry in enumerate(schedules)
    ]
    lines = ["# refusal " + json.dumps(refusal) for refusal in refusals if refusal]
    lines += ["# Rendered by mbr worker; project schedules come from stack.yml."]
    lines += [
        f"{schedule.cron} mbr request {name} --trigger schedule --by schedule"
        for name, schedule in scheduled_names(schedules)
        if schedule.job not in hourly_jobs(feeds=feeds)
    ]
    lines += [
        f"{FEEDS_CRON} mbr request {job} --trigger schedule --by schedule"
        for job in hourly_jobs(feeds=feeds)
    ]
    return "\n".join(lines) + "\n"
