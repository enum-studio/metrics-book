"""Bounds for executing reviewed compiled models without publishing them."""

import json
import os
import shutil
import tempfile
import threading
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote, urlsplit

import duckdb
import sqlglot
from sqlglot import exp
from sqlglot.errors import SqlglotError

from metrics_book_runner.artifacts import ArtifactError, read_file
from metrics_book_runner.identity import share_directory
from metrics_book_runner.warehouses import (
    WarehouseError,
    local_file_uri,
    refuse_unless_run_id,
)

TIMEOUT_MS = 30_000
MAX_PLAN_BYTES = 256 * 1024
# An unknown function is refused even when sqlglot can parse it. In particular,
# a SELECT must not smuggle a write, extension load or outbound read in a call.
SAFE_FUNCTIONS = frozenset().union(
    ("count", "sum", "avg", "min", "max"),
    ("row_number", "rank", "dense_rank", "lag", "lead", "first_value", "last_value"),
    ("concat", "concat_ws", "length", "lower", "upper", "replace", "substring", "trim"),
    ("abs", "ceil", "floor", "round", "greatest", "least"),
    ("case", "cast", "coalesce", "nullif"),
    ("date_add", "date_diff", "date_trunc", "extract"),
)


def validate_sql(sql: str, dialect: str) -> None:
    if len(sql.encode()) > MAX_PLAN_BYTES:
        raise WarehouseError("diagnostics_sql")
    try:
        statements = sqlglot.parse(sql, read=dialect)
    except SqlglotError:
        raise WarehouseError("diagnostics_sql") from None
    if len(statements) != 1 or not isinstance(statements[0], exp.Query):
        raise WarehouseError("diagnostics_sql")
    for node in statements[0].walk():
        if isinstance(
            node, (exp.DDL, exp.DML, exp.Command, exp.Into, exp.Lock, exp.Operator)
        ):
            raise WarehouseError("diagnostics_sql")
        if isinstance(node, exp.Func):
            name = node.name if isinstance(node, exp.Anonymous) else node.sql_name()
            if name.lower() not in SAFE_FUNCTIONS or isinstance(node.parent, exp.Dot):
                raise WarehouseError("diagnostics_sql")
        if isinstance(node, exp.Table) and (
            not isinstance(node.this, exp.Identifier)
            or any(character in node.name for character in "/\\:")
        ):
            raise WarehouseError("diagnostics_sql")


def bounded_plan(plan: str) -> str:
    if len(plan.encode()) > MAX_PLAN_BYTES:
        raise WarehouseError("diagnostics_plan_too_large")
    return plan


@contextmanager
def cancellation(
    connection: duckdb.DuckDBPyConnection,
    *,
    timeout_ms: int | None = None,
) -> Iterator[None]:
    expired, finished = threading.Event(), threading.Event()

    def interrupt() -> None:
        expired.set()
        # Repeating closes the gap between binding the relation and executing it.
        while not finished.is_set():
            connection.interrupt()
            finished.wait(0.01)

    deadline_ms = TIMEOUT_MS if timeout_ms is None else timeout_ms
    timer = threading.Timer(deadline_ms / 1000, interrupt)
    timer.start()
    try:
        yield
    except duckdb.Error:
        code = "diagnostics_timeout" if expired.is_set() else "diagnostics_failed"
        raise WarehouseError(code) from None
    finally:
        # Do not let a late interrupt reach a closed connection or another query.
        finished.set()
        timer.cancel()
        timer.join()
    if expired.is_set():
        raise WarehouseError("diagnostics_timeout")


def remaining_seconds() -> float:
    from metrics_book_runner.context import BENCHMARK_DEADLINE

    deadline = BENCHMARK_DEADLINE.get()
    remaining = 900.0 if deadline is None else float(deadline) - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("step_timeout")
    return remaining


def connection_options() -> str:
    milliseconds = max(1, int(remaining_seconds() * 1000))
    return f"-c statement_timeout={milliseconds} -c lock_timeout={milliseconds}"


def safe_build_file(path: Path) -> None:
    if path.resolve() != path or (path.exists() and path.stat().st_nlink > 1):
        raise WarehouseError("benchmark_path")


def scratch_root(overrides: Mapping[str, str]) -> Path:
    """The benchmark's scratch folder, from the locations it was given."""
    return Path(unquote(urlsplit(overrides["BUILD_ARTIFACTS_URI"]).path)).parent


def fail_benchmark(overrides: Mapping[str, str]) -> None:
    (scratch_root(overrides) / "FAILED").touch()


@contextmanager
def benchmark_directories(
    run_id: str, kind: str, threads: int, step_folders: Sequence[str] = ()
) -> Iterator[Mapping[str, str]]:
    """The benchmark's scratch folder, removed when the block ends.

    `step_folders` names folders under it that a step makes closed to the
    worker, such as a lake (mode 0750 by the step's umask): the step identity
    removes them, since the worker's group cannot write there."""
    refuse_unless_run_id(run_id)
    remaining_seconds()
    parent = local_file_uri("BUILD_ARTIFACTS_URI").resolve().parent
    # Require headroom before sharing the live build filesystem.
    if shutil.disk_usage(parent).free < 12 * 1024**3:
        raise WarehouseError("benchmark_disk_capacity")
    root = Path(tempfile.mkdtemp(prefix=f"benchmark-{run_id}-", dir=parent))
    # Steps traverse this parent; writable directories are shared explicitly.
    root.chmod(0o750)
    (root / "benchmark_run_id").write_text(run_id)
    for name in ("marts", "artifacts", "build"):
        (root / name).mkdir(mode=0o700)
        if name == "artifacts":
            (root / name).chmod(0o700)
        else:
            share_directory(root / name)
    try:
        yield {
            "BUILD_ARTIFACTS_URI": (root / "artifacts").as_uri(),
            "MARTS_URI": (root / "marts").as_uri(),
            "MB_BENCHMARK_WAREHOUSE_CONFIG": json.dumps(
                {
                    "type": kind,
                    "settings": {"benchmark_run_id": run_id, "threads": threads},
                }
            ),
        }
    finally:
        if not (root / "FAILED").exists():
            try:
                remaining_seconds()
                closed = [
                    str(root / name)
                    for name in step_folders
                    if os.path.lexists(root / name)
                ]
                if closed:
                    # Local, because the context imports this package.
                    from metrics_book_runner.context import remove_as_child

                    remove_as_child(closed)
                shutil.rmtree(root)
            except BaseException:
                root.mkdir(exist_ok=True)
                (root / "FAILED").touch()
                raise


def benchmark_root(run_id: object) -> Path:
    if not isinstance(run_id, str):
        raise WarehouseError("benchmark_config")
    refuse_unless_run_id(run_id)
    marts, artifacts = (
        local_file_uri("MARTS_URI"),
        local_file_uri("BUILD_ARTIFACTS_URI"),
    )
    root = artifacts.parent
    try:
        if (
            (root / "FAILED").exists()
            or marts != root / "marts"
            or artifacts != root / "artifacts"
            or any(
                path.resolve() != path for path in (marts, artifacts, root / "build")
            )
            or read_file(root / "benchmark_run_id").decode() != run_id
        ):
            raise WarehouseError("benchmark_path")
    except (OSError, ArtifactError):
        raise WarehouseError("benchmark_path") from None
    return root
