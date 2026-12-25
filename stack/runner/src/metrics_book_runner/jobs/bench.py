"""Benchmark reviewed models using only the core's bundled sample source."""

import json
import os
import resource
import shutil
import signal
import sys
import tempfile
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from types import FrameType

import yaml

from metrics_book.project import load_project, parse_yaml
from metrics_book.record_publish import published_types
from metrics_book.templates.library import library_root
from metrics_book_runner.catalog.dbt import (
    generate_artifacts,
    mart_relations,
    read_artifacts,
    read_dbt,
)
from metrics_book_runner.catalog.graph import downstream_datasets
from metrics_book_runner.catalog.library import read_library
from metrics_book_runner.catalog.reports import read_reports
from metrics_book_runner.catalog.semantic import read_semantic
from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.catalog.terms import read_terms
from metrics_book_runner.context import (
    BASE_STEP_ENVIRONMENT,
    BENCHMARK_DEADLINE,
    JobContext,
)
from metrics_book_runner.identity import share_directory
from metrics_book_runner.jobs import load, transform
from metrics_book_runner.jobs.catalog import core_checkout
from metrics_book_runner.ops.results import record_result
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    child_environment,
    load_warehouse,
    local_file_uri,
)

WALL_CAP_SECONDS = 900.0
# The schema the chain's load job publishes declared record types into. A
# benchmark loads each one typed and empty, never the live records.
RECORDS_SCHEMA = "raw_records"
MAX_BENCHMARK_BYTES = 8 * 1024**3


class BenchmarkTimeoutError(TimeoutError, KeyboardInterrupt):
    """Make psycopg cancel active work while preserving the timeout contract."""


@contextmanager
def environment(values: Mapping[str, str]) -> Iterator[None]:
    previous = {key: os.environ.get(key) for key in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


@contextmanager
def deadline_guard(deadline: float) -> Iterator[None]:
    def expired(signum: int, frame: FrameType | None) -> None:
        raise BenchmarkTimeoutError("step_timeout")

    delay, interval = signal.getitimer(signal.ITIMER_REAL)
    previous_deadline = time.monotonic() + delay
    token = BENCHMARK_DEADLINE.set(deadline)
    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, max(0.000001, deadline - time.monotonic()))
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        if delay:
            signal.setitimer(
                signal.ITIMER_REAL,
                max(0.000001, previous_deadline - time.monotonic()),
                interval,
            )
        BENCHMARK_DEADLINE.reset(token)


def load_sample(context: JobContext) -> None:
    result = context.project.root / "load.json"
    argv = [sys.executable, "-m", load.MODULE, "--child", "sample_ecommerce"]
    argv.extend(["--project-root", str(context.project.root), "--result", str(result)])
    context.run_step(
        "sample_ecommerce",
        "dlt_pipeline",
        argv,
        env={
            # The step can write scratch marts, while artifacts stay worker-private.
            "DLT_DATA_DIR": str(local_file_uri("MARTS_URI") / ".dlt"),
            "RUNTIME__DLTHUB_TELEMETRY": "false",
        },
    )
    for report in load.read_reports(result):
        context.record_step(
            f"sample_ecommerce.{report.name}",
            "dlt_resource",
            started_at=datetime.fromisoformat(report.started_at),
            wall_ms=report.wall_ms,
            status="passed",
            rows=report.rows,
        )


def load_records(context: JobContext) -> None:
    """Loads every published record type typed and empty, as the chain's load
    job does before the first record, so models over `raw_records` build. The
    child gets empty inputs: a benchmark never reads the live records."""
    definitions = published_types(context.project.root)
    if not definitions:
        return
    inputs = context.project.root / "records_input"
    inputs.mkdir()
    for name in definitions:
        (inputs / f"{name}.jsonl").touch()
    result = context.project.root / "records.json"
    context.run_step(
        "records",
        "dlt_pipeline",
        [
            sys.executable,
            "-m",
            load.MODULE,
            "--child",
            "records",
            "--project-root",
            str(context.project.root),
            "--result",
            str(result),
            "--records-input",
            str(inputs),
            *(
                argument
                for name in definitions
                for argument in ("--records-type", name)
            ),
        ],
        env={
            "DLT_DATA_DIR": str(local_file_uri("MARTS_URI") / ".dlt"),
            "RUNTIME__DLTHUB_TELEMETRY": "false",
        },
    )


def catalog(context: JobContext) -> None:
    out = context.project.root / "catalog"
    generate_artifacts(context, out)
    manifest, tables = read_artifacts(out)
    sources = read_sources(context.project.root, context.warehouse)
    graph = read_dbt(manifest, tables, sources, context.warehouse.sql_dialect).graph
    aliases = {relation: name for name, relation in mart_relations(manifest).items()}
    graph = read_semantic(context.project.root, graph, mart_aliases=aliases)
    graph = read_terms(context.project.root, graph)
    graph = read_reports(context.project.root, graph)
    downstream_datasets(
        read_library(context.project.root, graph, core_checkout=core_checkout())
    )


def measured(
    context: JobContext, name: str, kind: str, work: Callable[[], None]
) -> None:
    context._confirm_locks(name)
    started_at, start = datetime.now(UTC), time.monotonic()
    before = resource.getrusage(resource.RUSAGE_SELF)
    status = "failed"
    try:
        work()
        status = "passed"
    finally:
        after = resource.getrusage(resource.RUSAGE_SELF)
        context.record_step(
            name,
            kind,
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            cpu_ms=round(
                (after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime)
                * 1000
            ),
            peak_rss_bytes=None,
        )


def check_capacity(context: JobContext) -> None:
    if context.warehouse.benchmark_size_bytes() > MAX_BENCHMARK_BYTES:
        raise WarehouseError("benchmark_disk_capacity")


def isolated_target(context: JobContext) -> AbstractContextManager[Mapping[str, str]]:
    """The warehouse's place for a benchmark. One that bills has none, and its reason
    is the result, so that whoever asked reads it."""
    try:
        return context.warehouse.benchmark_environment(context.run_id)
    except WarehouseRefusal as refusal:
        check = {
            name: getattr(refusal, name)
            for name in ("code", "field", "value", "rule", "suggestion")
        }
        record_result(
            context, [], checks=[{**check, "passed": False, "evidence": "failed"}]
        )
        raise


def run(context: JobContext) -> None:
    deadline = time.monotonic() + WALL_CAP_SECONDS
    work_deadline = deadline - min(60.0, WALL_CAP_SECONDS / 2)
    with deadline_guard(deadline):
        scale = Decimal(str(context.args.get("scale", 1)))
        if not scale.is_finite() or not 0 < scale <= 10:
            raise ValueError(
                "benchmark scale must be finite, greater than 0 and at most 10"
            )
        context._confirm_locks("benchmark")
        with (
            isolated_target(context) as overrides,
            environment(overrides),
            tempfile.TemporaryDirectory(prefix="mb_bench_") as directory,
        ):
            root = Path(directory)
            share_directory(root)
            for folder in ("transform", "semantic", "terms", "records"):
                if (context.project.root / folder).is_dir():
                    shutil.copytree(
                        context.project.root / folder,
                        root / folder,
                        ignore=shutil.ignore_patterns(
                            ".env*",
                            "*.key",
                            ".git",
                            ".anfra",
                            "target",
                            "logs",
                            "profiles.yml",
                        ),
                    )
            source_schemas: set[str] = set()
            for path in sorted((root / "transform").rglob("*.y*ml")):
                if "dbt_packages" in path.relative_to(root / "transform").parts:
                    continue
                document = yaml.safe_load(path.read_text())
                if isinstance(document, dict):
                    for source in document.get("sources", []):
                        source_schemas.add(source.get("schema", source["name"]))
            if source_schemas - {RECORDS_SCHEMA} != {"raw_sample_ecommerce"}:
                raise ValueError("benchmark requires only sample model sources")
            source = library_root() / "ecommerce/sample_data/sample_ecommerce"
            shutil.copytree(
                source,
                root / "pipelines/sample_ecommerce",
                ignore=shutil.ignore_patterns("__pycache__"),
            )
            document = parse_yaml(
                "stack.yml", (context.project.root / "stack.yml").read_text(newline="")
            )
            document["warehouse"] = json.loads(
                overrides["MB_BENCHMARK_WAREHOUSE_CONFIG"]
            )
            document["schedules"] = []
            (root / "stack.yml").write_text(yaml.safe_dump(document))
            (root / "secrets.yml").write_text("[]\n")
            project = load_project(root)
            child = {
                name: os.environ[name]
                for name in BASE_STEP_ENVIRONMENT
                if name in os.environ
                and name != "HOME"
                and os.environ[name] not in context.secret_values
            }
            child.update(overrides)
            child.update(
                {
                    "HOME": str(root),
                    "SOURCES__SAMPLE_ECOMMERCE__SEED": "42",
                    "SOURCES__SAMPLE_ECOMMERCE__SCALE": str(scale),
                    "SOURCES__SAMPLE_ECOMMERCE__END_DATE": "2026-10-24",
                }
            )
            inherited = child_environment(
                project.stack.warehouse, "dlt_pipeline", set()
            ).inherited
            child.update(
                {name: os.environ[name] for name in inherited if name in os.environ}
            )
            scratch = JobContext(
                connection=context.connection,
                run_id=context.run_id,
                project=project,
                warehouse=load_warehouse(project.stack.warehouse),
                git_sha=context.git_sha,
                args=context.args,
                secret_values=context.secret_values,
                build_artifacts_uri=overrides["BUILD_ARTIFACTS_URI"],
                benchmark_environment=child,
            )
            scratch.live_build_artifacts_uri = context.live_build_artifacts_uri
            with deadline_guard(work_deadline):
                load_sample(scratch)
                load_records(scratch)
                check_capacity(scratch)
                transform.run(scratch)
                check_capacity(scratch)
                measured(
                    scratch,
                    "publish",
                    "publish",
                    lambda: scratch.warehouse.publish(
                        scratch.run_id,
                        manifest=scratch.saved_manifest,
                        export_models=(),
                    ),
                )
                check_capacity(scratch)
                measured(scratch, "catalog", "lineage", lambda: catalog(scratch))
                check_capacity(scratch)
        record_result(
            context,
            [
                {
                    "kind": "benchmark",
                    "name": "sample_ecommerce",
                    "values": {
                        "scale": str(scale),
                        "seed": 42,
                        "end_date": "2026-10-24",
                        "document_embeddings_disabled": True,
                    },
                }
            ],
        )
