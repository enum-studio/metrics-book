import os
import time
from dataclasses import asdict

import psycopg

from metrics_book_runner.backup import backup_root, resolve_backup
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.ops.results import record_result
from metrics_book_runner.restore import (
    STATEMENT_SECONDS,
    RestoreError,
    clean,
    final_cleanup,
    restore,
    statement_deadline,
    target,
    watched_sandbox,
)

# Cleanup's share of the job's deadline, which is what releases the build lock.
CLEANUP_SECONDS = 20.0


def job_seconds() -> float:
    try:
        seconds = float(os.environ.get("RESTORE_TIMEOUT_SECONDS", "600"))
    except ValueError:
        raise RestoreError(
            "restore_target_refused", "RESTORE_TIMEOUT_SECONDS"
        ) from None
    if not 5 <= seconds <= 600:
        raise RestoreError("restore_target_refused", "RESTORE_TIMEOUT_SECONDS")
    return seconds


def run(context: JobContext) -> None:
    context._confirm_locks("restore_test")
    started = time.monotonic()
    backup_id: str | None = None
    failures: list[RestoreError] = []
    values: dict[str, object] = {"bytes": None}

    def failed(error: Exception) -> None:
        if isinstance(error, RestoreError):
            failure = error
        elif isinstance(error, psycopg.errors.QueryCanceled):
            # The server's timer and the client's deadline are the same 10 seconds.
            failure = statement_deadline(STATEMENT_SECONDS)
        elif isinstance(error, psycopg.Error):
            failure = RestoreError("restore_sandbox_failed", "RESTORE_DATABASE_URL")
        else:
            failure = RestoreError("restore_failed", "backup_id")
        if failure.refusal not in [earlier.refusal for earlier in failures]:
            failures.append(failure)
        values.update(failure.measurements)

    identity = os.environ.get("BACKUP_AGE_IDENTITY", "")
    seconds = 0.0
    try:
        if not identity or len(identity.encode()) > 4096:
            raise RestoreError("restore_identity_required", "BACKUP_AGE_IDENTITY")
        seconds = job_seconds()
    except RestoreError as error:
        failed(error)
    else:
        work_deadline = started + seconds - min(CLEANUP_SECONDS, seconds / 2)
        try:
            with watched_sandbox(work_deadline, seconds):
                connection, environment = target()
                try:
                    clean(context, connection)
                    try:
                        selected = (
                            context.args["backup_id"] if context.args else "latest"
                        )
                        if not isinstance(selected, str):
                            raise ValueError
                        archive = resolve_backup(
                            backup_root(os.environ["BACKUP_URI"]), selected
                        )
                    except (KeyError, ValueError, OSError):
                        raise RestoreError(
                            "restore_archive_refused", "backup_id"
                        ) from None
                    backup_id = archive.id
                    values["bytes"] = archive.ciphertext.stat().st_size
                    values.update(
                        restore(
                            context,
                            archive,
                            identity,
                            connection,
                            environment,
                            work_deadline,
                        )
                    )
                finally:
                    connection.close()
        except (ValueError, OSError, psycopg.Error, StepFailed) as error:
            failed(error)
        try:
            # Whatever the work took, a stopped server cannot hold the lock for long.
            final_cleanup(
                context,
                min(
                    started + seconds,
                    time.monotonic() + min(CLEANUP_SECONDS, seconds / 2),
                ),
            )
        except (ValueError, OSError, psycopg.Error) as error:
            failed(error)
    values["wall_ms"] = round((time.monotonic() - started) * 1000)
    checks = [
        {**asdict(failure.refusal), "passed": False, "evidence": "failed"}
        for failure in failures
    ] or [
        {
            "code": "restore_verified",
            "field": "backup_id",
            "value": backup_id,
            "rule": "Migration version, required tables and sentinel counts match.",
            "suggestion": "Keep the monthly restore schedule enabled.",
            "passed": True,
            "evidence": "measured",
        }
    ]
    record_result(
        context,
        []
        if backup_id is None
        else [
            {
                "kind": "restore",
                "name": backup_id,
                "values": values,
            }
        ],
        checks=checks,
    )
    if failures:
        # A failed cleanup comes last: the reset it names is what must happen next.
        raise failures[-1] from None
