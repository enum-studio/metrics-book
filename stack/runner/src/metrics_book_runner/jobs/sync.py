"""Installed core child for one grant-authorized export, never a project job."""

import json
import os
import resource
import sys
from collections.abc import Mapping
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from metrics_book_runner.context import JobContext

GRANT_URL_VARIABLE = "SYNC_GRANT_DATABASE_URL"
RESULT_URL_VARIABLE = "SYNC_RESULT_WRITER_DATABASE_URL"


def take_credentials() -> dict[str, str]:
    from metrics_book_runner.context import (
        SYNC_ACCESS_NAMES,
        SYNC_MASKING_NAMES,
        SYNC_READER_NAMES,
    )

    # Bootstrap delivers secrets after exec. Remove them before dlt or any
    # library can start a subprocess, including its configuration probes.
    names = (
        SYNC_ACCESS_NAMES
        | SYNC_READER_NAMES
        | SYNC_MASKING_NAMES
        | {name for name in os.environ if name.startswith("DESTINATION__")}
    )
    return {name: os.environ.pop(name) for name in names if name in os.environ}


def run(ctx: "JobContext") -> None:
    raise ValueError("sync_requires_sync_worker")


def limit_resources() -> None:
    resource.setrlimit(resource.RLIMIT_CPU, (120, 120))
    resource.setrlimit(resource.RLIMIT_AS, (2 * 1024**3, 2 * 1024**3))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024**2, 64 * 1024**2))
    os.nice(10)


def invoke(
    credentials: Mapping[str, str], request: dict[str, object]
) -> dict[str, object]:
    import psycopg

    from metrics_book.definition_digest import definition_digest
    from metrics_book.project import load_project
    from metrics_book_runner import sync_destination
    from metrics_book_runner.context import MASKING_KEY_VARIABLE
    from metrics_book_runner.protection import _read_facts
    from metrics_book_runner.sync_control import SyncControl
    from metrics_book_runner.sync_preview import SyncRefusedError
    from metrics_book_runner.warehouses import load_warehouse
    from metrics_book_runner.warehouses.export import PublishedInput

    project = load_project(Path(str(request["root"])))
    definition = next(
        (s for s in project.syncs if s.name == request["sync_name"]), None
    )
    if definition is None:
        raise SyncRefusedError("sync.definition_changed")
    if definition_digest(project.root) != request["definition_digest"]:
        raise SyncRefusedError(
            "sync.definition_changed",
            suggestion="Wait for a publish from the deployed commit, then rerun.",
            reason="definition_digest",
        )
    credential = ""
    if request["mode"] in ("run", "resume"):
        try:
            values = [credentials[name] for name in definition.destination.secret_names]
        except KeyError as error:
            raise SyncRefusedError(
                "sync.invalid",
                field="destination.secret_names",
                value=str(error.args[0]),
                rule="Every declared destination credential must be present",
                suggestion="Supply every declared destination secret to this sync.",
            ) from None
        credential = values[0]
    limit_resources()
    source = PublishedInput(
        str(request["source_run_id"]),
        str(request["git_sha"]),
        definition.model,
        tuple(definition.columns),
        definition.primary_key,
        str(request["evidence"]).encode(),
    )
    # Only the Warehouse module chooses the reader implementation. Its factory
    # captures the scoped reader login; clear it before any operation starts.
    reader = "WAREHOUSE_EXPORT_READER_DATABASE_URL"
    if reader in credentials:
        os.environ[reader] = credentials[reader]
    os.environ["MARTS_URI"] = str(request["marts_uri"])
    try:
        warehouse = load_warehouse(project.stack.warehouse)
    finally:
        os.environ.pop(reader, None)
    options = "-c statement_timeout=1500ms -c lock_timeout=500ms"
    with (
        psycopg.connect(
            credentials[GRANT_URL_VARIABLE],
            autocommit=True,
            connect_timeout=2,
            options=options,
        ) as consumer,
        psycopg.connect(
            credentials[RESULT_URL_VARIABLE],
            autocommit=True,
            connect_timeout=2,
            options=options,
        ) as writer,
    ):
        control = SyncControl(
            consumer,
            writer,
            definition,
            source,
            str(request["invocation_run_id"]),
            str(request["definition_digest"]),
            tuple(definition.columns),
            # The sync's own masking key, never AUTH_SECRET.
            credentials.get(MASKING_KEY_VARIABLE),
        )
        facts = _read_facts(request["facts"])
        uri, mode = str(request["state_uri"]), request["mode"]
        failed = request.get("failed_run_id")
        if mode == "run":
            result = sync_destination.run(uri, control, credential, warehouse, facts)
            return asdict(result)
        if mode == "resume":
            result = sync_destination.resume(
                uri, control, credential, warehouse, str(failed), facts
            )
            return asdict(result)
        if mode == "discard":
            discarded = sync_destination.discard(
                uri, control, str(failed), facts, dry_run=request.get("dry_run") is True
            )
            return {} if discarded is None else {"discard_preview": asdict(discarded)}
        if mode == "preview":
            preview = sync_destination.preview(
                uri,
                control,
                warehouse,
                facts,
                failed=None if failed is None else str(failed),
            )
            return asdict(preview)
        raise SyncRefusedError("sync.invalid")


def main() -> None:
    credentials = take_credentials()
    from metrics_book_runner.sync_preview import SyncRefusedError

    try:
        raw = sys.stdin.buffer.read(40 * 1024**2 + 1)
        if len(raw) > 40 * 1024**2:
            raise SyncRefusedError("sync.invalid")
        with (
            open(os.devnull, "w") as quiet,
            redirect_stdout(quiet),
            redirect_stderr(quiet),
        ):
            result = invoke(credentials, json.loads(raw))
        print(json.dumps({"status": "passed", "detail": result}))
    except SyncRefusedError as error:
        print(
            json.dumps(
                {
                    "status": "failed",
                    "detail": {
                        "code": error.code,
                        "refusal_reason": error.reason,
                        "load_ids": error.load_ids,
                        "outcome": error.outcome,
                        "attempted_requests": error.attempted_requests,
                        "attempted_bytes": error.attempted_bytes,
                        "acknowledged_rows": error.acknowledged_rows,
                    },
                }
            )
        )
    except Exception as error:
        # Native and dlt diagnostics can contain credentials or row values, so
        # the message stays here. The class name carries neither and says
        # which step gave out, such as a timeout or a refused connection.
        print(
            json.dumps(
                {
                    "status": "failed",
                    "detail": {
                        "code": "sync.unavailable",
                        "cause": type(error).__name__,
                    },
                }
            )
        )


if __name__ == "__main__":
    main()
