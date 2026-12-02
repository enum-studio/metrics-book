"""load: runs every dlt pipeline package in the project's pipelines/ into the warehouse.

Each package runs as pipeline `<package>` into dataset `raw_<package>`
(docs/standards/pipelines.md), in a child process of the runner: run_step
measures its CPU time and memory, and a crash in one source cannot take the
runner down. The child is this module run with `--child`. It writes what dlt's
trace says about each resource to a JSON file, and the parent records one
`dlt_resource` step per resource from it.

The child builds its destination from the project's stack.yml and the
environment, as the runner does, so the warehouse's credentials never travel
on its command line. A source's own arguments and secrets reach it as
`SOURCES__<PACKAGE>__<ARG>` variables, which dlt reads.
"""

import argparse
import importlib
import json
import os
import sys
import tempfile
import time
from collections.abc import Iterable, Mapping, Sequence
from contextlib import ExitStack
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import TYPE_CHECKING, Any

import dlt
from dlt.common.metrics import EMPTY_DATA_WRITER_METRICS, StepMetrics
from dlt.common.pipeline import StepInfo
from dlt.common.schema.utils import get_root_table
from dlt.extract import DltSource

from metrics_book.project import load_project
from metrics_book.record_publish import (
    published_period_types,
    published_types,
    record_source,
)
from metrics_book_runner.artifacts import ArtifactError, fields, read_json
from metrics_book_runner.context import JobContext, validate_pipeline_packages
from metrics_book_runner.identity import share_directory
from metrics_book_runner.warehouses import load_warehouse

if TYPE_CHECKING:
    from sqlalchemy import Engine

MODULE = "metrics_book_runner.jobs.load"
PIPELINES_FOLDER = "pipelines"


class PipelineError(Exception):
    pass


@dataclass(frozen=True)
class ResourceReport:
    """One resource's share of a pipeline run, in milliseconds per phase.

    A phase is the span from the first to the last moment dlt worked on the
    resource's tables in it, so a resource that dlt works on in parallel with
    others counts the time it waited as well.
    """

    name: str
    started_at: str  # ISO 8601, UTC
    extract_ms: int
    normalize_ms: int
    load_ms: int
    rows: int  # rows of the resource's own table, as normalize counted them
    tables: dict[str, int]  # rows of every table the resource writes, children too

    @property
    def wall_ms(self) -> int:
        return self.extract_ms + self.normalize_ms + self.load_ms


def run(context: JobContext) -> None:
    root = context.project.root
    with tempfile.TemporaryDirectory(prefix="mb_load_") as directory:
        work = Path(directory).resolve()
        share_directory(work)
        packages = find_packages(root / PIPELINES_FOLDER)
        validate_pipeline_packages(packages)
        if "records" in packages:
            raise PipelineError("pipelines.reserved_name: rename pipelines/records")
        definitions = published_types(root)
        if definitions:
            packages.append("records")
        for package in packages:
            result = work / f"{package}.json"
            source_path = f"pipelines/{package}/__init__.py"
            context.warehouse.refuse_unsafe_build_file()
            record_arguments: list[str] = []
            if package == "records":
                inputs = work / "records"
                started, tick = datetime.now(UTC), time.monotonic()
                status, rows = "failed", None
                try:
                    rows = write_record_inputs(inputs, definitions)
                    status = "passed"
                finally:
                    context.record_step(
                        "records_read",
                        "dlt_pipeline",
                        started_at=started,
                        wall_ms=round((time.monotonic() - tick) * 1000),
                        status=status,
                        rows=rows,
                        detail={"original_file_path": "records", "phase": "extract"},
                    )
                record_arguments = ["--records-input", str(inputs)]
            context.run_step(
                package,
                "dlt_pipeline",
                [
                    sys.executable,
                    "-m",
                    MODULE,
                    "--child",
                    package,
                    "--project-root",
                    str(root),
                    "--result",
                    str(result),
                    *record_arguments,
                ],
                env={
                    # The runner's container has no home to keep dlt's state in.
                    # Starting empty is right: dlt restores a pipeline's state
                    # and schema from the destination.
                    "DLT_DATA_DIR": str(work / "dlt"),
                    # No tool of the stack calls home.
                    "RUNTIME__DLTHUB_TELEMETRY": "false",
                },
            )
            for report in read_reports(result):
                context.record_step(
                    f"{package}.{report.name}",
                    "dlt_resource",
                    started_at=datetime.fromisoformat(report.started_at),
                    wall_ms=report.wall_ms,
                    status="passed",
                    rows=report.rows,
                    detail={
                        "original_file_path": (
                            f"records/{report.name}.yml"
                            if package == "records"
                            else source_path
                        ),
                        "extract_ms": report.extract_ms,
                        "normalize_ms": report.normalize_ms,
                        "load_ms": report.load_ms,
                        "tables": report.tables,
                    },
                )


def find_packages(pipelines: Path) -> list[str]:
    """The packages in name order; a folder without __init__.py is not one."""
    if not pipelines.is_dir():
        return []
    return sorted(
        path.name for path in pipelines.iterdir() if (path / "__init__.py").is_file()
    )


def read_reports(result: Path) -> list[ResourceReport]:
    document = fields(read_json(result), {"resources": list})
    reports = []
    shape = {
        "name": str,
        "started_at": str,
        "extract_ms": int,
        "normalize_ms": int,
        "load_ms": int,
        "rows": int,
        "tables": dict,
    }
    for value in document["resources"]:
        report = fields(value, shape)
        if set(report) != set(shape) or any(
            type(count) is not int for count in report["tables"].values()
        ):
            raise ArtifactError("resource report has an invalid shape")
        reports.append(ResourceReport(**report))
    return reports


def load_in_child(
    package: str, project_root: Path, result: Path, records_input: Path | None = None
) -> None:
    if records_input is not None:
        data = record_source(
            records_input,
            published_types(project_root),
            period_types=published_period_types(project_root),
        )
    else:
        sys.path.insert(0, str(project_root / PIPELINES_FOLDER))
        sys.path.append(str(project_root / "python_packages"))
        module = importlib.import_module(package)
        source = getattr(module, "source", None)
        if not callable(source):
            raise PipelineError(
                f"{PIPELINES_FOLDER}/{package}/__init__.py defines no source(); "
                "decorate a function named source with @dlt.source"
            )
        data = source()
    if not isinstance(data, DltSource):
        raise PipelineError(
            f"{PIPELINES_FOLDER}/{package}: source() returned "
            f"{type(data).__name__}, not a dlt source; decorate it with @dlt.source"
        )
    warehouse = load_warehouse(load_project(project_root).stack.warehouse)
    pipeline = dlt.pipeline(
        pipeline_name=package,
        destination=warehouse.dlt_destination(),
        dataset_name=f"raw_{package}",
    )
    if records_input is None:
        loaded = pipeline.run(data, loader_file_format=warehouse.dlt_loader_file_format)
    else:
        # A run-level format overrides the record resource's preferred writer
        # in the pinned dlt, breaking empty JSONL tables on DuckDB.
        loaded = pipeline.run(data)
    loaded.raise_on_failed_jobs()
    reports = report_resources(pipeline, data)
    result.write_text(json.dumps({"resources": [asdict(r) for r in reports]}))


def record_engine() -> "Engine":
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url

    return create_engine(
        make_url(os.environ["DATABASE_URL"]).set(drivername="postgresql+psycopg"),
        json_deserializer=lambda text: json.loads(text, parse_float=Decimal),
    )


def write_record_inputs(
    directory: Path, definitions: Mapping[str, list[dict[str, Any]]]
) -> int:
    from dlt.sources.sql_database import sql_database

    directory.mkdir()
    count = 0
    # Only the trusted worker holds DATABASE_URL. A project step receives
    # published rows, never a credential for the app database.
    with ExitStack() as stack:
        engine = record_engine()
        stack.callback(engine.dispose)
        source = sql_database(
            credentials=engine,
            schema="public",
            table_names=["record_published"],
            reflection_level="minimal",
        )
        outputs = {
            name: stack.enter_context((directory / f"{name}.jsonl").open("w"))
            for name in definitions
        }
        for row in source.resources["record_published"]:
            if row["type"] in outputs:
                outputs[row["type"]].write(json.dumps(row, default=str) + "\n")
                count += 1
    return count


def report_resources(pipeline: dlt.Pipeline, data: DltSource) -> list[ResourceReport]:
    trace = pipeline.last_trace
    assert trace is not None  # a run that returned has traced itself
    schema = pipeline.default_schema
    tables_of: dict[str | None, list[str]] = {}
    root_tables_of: dict[str | None, list[str]] = {}
    for table_name in schema.data_table_names():
        resource = get_root_table(schema.tables, table_name).get("resource")
        tables_of.setdefault(resource, []).append(table_name)
        if "parent" not in schema.tables[table_name]:
            root_tables_of.setdefault(resource, []).append(table_name)
    normalized = trace.last_normalize_info
    # No normalize step ran when nothing was extracted.
    row_counts = normalized.row_counts if normalized else {}
    extracted = metrics_of(trace.last_extract_info)
    normalizing = metrics_of(normalized)
    loading = metrics_of(trace.last_load_info)

    reports = []
    for name in data.resources.selected:
        tables = tables_of.get(name, [])
        written = [
            resource_metrics
            for step in extracted
            if (resource_metrics := step["resource_metrics"].get(name))
            and resource_metrics != EMPTY_DATA_WRITER_METRICS
        ]
        normalize_spans = [
            (table_metrics.created, table_metrics.last_modified)
            for step in normalizing
            for table in tables
            if (table_metrics := step["table_metrics"].get(table))
        ]
        load_spans = [
            (job.started_at.timestamp(), job.finished_at.timestamp())
            for step in loading
            for job in step["job_metrics"].values()
            if job.table_name in tables and job.finished_at
        ]
        # A resource that yielded nothing wrote no file, so it has no start of its own.
        started = (
            datetime.fromtimestamp(min(m.created for m in written), UTC)
            if written
            else trace.started_at
        )
        reports.append(
            ResourceReport(
                name=name,
                started_at=started.isoformat(),
                extract_ms=span_ms((m.created, m.last_modified) for m in written),
                normalize_ms=span_ms(normalize_spans),
                load_ms=span_ms(load_spans),
                rows=sum(row_counts.get(t, 0) for t in root_tables_of.get(name, [])),
                tables={table: row_counts.get(table, 0) for table in tables},
            )
        )
    return reports


def metrics_of[Metrics: StepMetrics](info: StepInfo[Metrics] | None) -> list[Metrics]:
    """Every metrics entry of a step, whichever load package it belongs to."""
    if info is None:
        return []
    return [entry for entries in info.metrics.values() for entry in entries]


def span_ms(spans: Iterable[tuple[float, float]]) -> int:
    """From the earliest start to the latest end; 0 when there is no span."""
    empty = EMPTY_DATA_WRITER_METRICS
    found = [span for span in spans if span != (empty.created, empty.last_modified)]
    if not found:
        return 0
    first = min(start for start, _ in found)
    last = max(end for _, end in found)
    return round((last - first) * 1000)


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Runs one pipeline package.")
    parser.add_argument("--child", required=True, metavar="PACKAGE")
    parser.add_argument("--project-root", required=True, type=Path)
    parser.add_argument("--result", required=True, type=Path)
    parser.add_argument("--records-input", type=Path)
    arguments = parser.parse_args(argv)
    load_in_child(
        arguments.child,
        arguments.project_root,
        arguments.result,
        arguments.records_input,
    )


if __name__ == "__main__":
    main()
