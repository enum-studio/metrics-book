"""Return bounded dlt state metadata to the trusted jobs-host observer."""

from __future__ import annotations

import json
import os
import re
import signal
import sys
from pathlib import Path
from types import FrameType
from typing import cast

import psycopg

from metrics_book.ops.sync import local_observer
from metrics_book.remote.config import resolve_origin
from metrics_book_runner.protection import (
    CoreLimitError,
    ProcessProtectionError,
    SubreaperError,
    protect_process,
)
from metrics_book_runner.sync_monitoring import local_sync_status

SYNC_NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
OBSERVER_REASONS = frozenset(
    {
        "sync_observer_deadline",
        "sync_observer_statement_timeout",
        "sync_observer_database_unavailable",
        "sync_observer_database_error",
        "sync_observer_core_limit",
        "sync_observer_containment",
        "sync_observer_protection",
        "sync_observer_unavailable",
        "sync_observer_output_bound",
        "sync_observer_busy",
    }
)
OBSERVER_REFUSAL_REASONS = {"sync.busy": "sync_observer_busy"}


class ObserverDeadlineError(Exception):
    # The local status adapter catches OSError, including TimeoutError. The alarm
    # must unwind its lane lock and child cleanup without losing the deadline.
    pass


def _catalog_name(name: str) -> bool:
    path = Path("/project/catalog/syncs.json")
    catalog = json.loads(path.read_text(encoding="utf-8"))
    syncs = catalog.get("syncs") if isinstance(catalog, dict) else None
    return isinstance(syncs, list) and any(
        isinstance(sync, dict)
        and isinstance(sync.get("name"), str)
        and SYNC_NAME.fullmatch(sync["name"])
        and sync["name"] == name
        for sync in syncs
    )


def observe(name: str) -> dict[str, bool | int]:
    protect_process()
    if os.geteuid() != 1001 or not SYNC_NAME.fullmatch(name) or not _catalog_name(name):
        raise ValueError("sync_observer_refused")
    database = os.environ.get("DATABASE_URL")
    state_uri = os.environ.get("SYNC_STATE_URI")
    configured_origin = os.environ.get("SYNC_API_ORIGIN")
    if not database or not state_uri or not configured_origin:
        raise ValueError("sync_observer_unavailable")
    origin = resolve_origin(configured_origin)
    with (
        psycopg.connect(
            database,
            connect_timeout=2,
            options="-c statement_timeout=1500ms -c default_transaction_read_only=on",
            autocommit=True,
        ) as connection,
        local_sync_status(connection, state_uri, origin=origin),
    ):
        observe_local = local_observer.get()
        if observe_local is None:
            raise ValueError("sync_observer_unavailable")
        state = observe_local(name, origin)
        return {
            "pending": cast(bool, state["pending"]),
            "extracted_packages": cast(int, state["extracted_packages"]),
            "normalized_packages": cast(int, state["normalized_packages"]),
            "completed_packages": cast(int, state["completed_packages"]),
            "bytes": cast(int, state["bytes"]),
            "possible_ambiguity": cast(bool, state["possible_ambiguity"]),
        }


def _deadline(signum: int, frame: FrameType | None) -> None:
    raise ObserverDeadlineError


def _failure_reason(error: Exception) -> str:
    """Choose a fixed token; database tokens cover connect-time errors only.

    psycopg errors inside local_sync_status are already converted to
    SyncRefusedError, so their original error classes are unavailable here.
    """
    if isinstance(error, (ObserverDeadlineError, TimeoutError)):
        return "sync_observer_deadline"
    if isinstance(error, psycopg.errors.QueryCanceled):
        return "sync_observer_statement_timeout"
    if isinstance(error, psycopg.OperationalError):
        return "sync_observer_database_unavailable"
    if isinstance(error, psycopg.Error):
        return "sync_observer_database_error"
    if isinstance(error, CoreLimitError):
        return "sync_observer_core_limit"
    if isinstance(error, SubreaperError):
        return "sync_observer_containment"
    if isinstance(error, ProcessProtectionError):
        return "sync_observer_protection"
    from metrics_book_runner.sync_preview import SyncRefusedError

    if isinstance(error, SyncRefusedError):
        return OBSERVER_REFUSAL_REASONS.get(error.code, "sync_observer_unavailable")
    return "sync_observer_unavailable"


def main(argv: list[str] | None = None) -> int:
    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 1:
        return 2
    previous = signal.signal(signal.SIGALRM, _deadline)
    signal.alarm(8)
    try:
        result = observe(arguments[0])
        signal.alarm(0)
        rendered = json.dumps(result, separators=(",", ":"))
        if len(rendered.encode("utf-8")) > 4096:
            print("sync observer refused: sync_observer_output_bound", file=sys.stderr)
            return 1
        print(rendered)
        return 0
    except Exception as error:
        signal.alarm(0)
        print(f"sync observer refused: {_failure_reason(error)}", file=sys.stderr)
        return 1
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


if __name__ == "__main__":
    raise SystemExit(main())
