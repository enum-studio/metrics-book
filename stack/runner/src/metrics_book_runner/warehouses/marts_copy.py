"""The supervisor's side of `marts_copy`: finished marts from a cloud warehouse into
the restored lake (D4 to D8 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

The child (marts_copy_child.py) runs as the step identity and holds the cloud
owner's credential. It gets one JSON document over a pipe it inherits, with the plan
and the credential, so neither its arguments nor its environment hold a secret. It
answers over a second pipe with a word from FAILURES and the name of a mart of the
plan. Anything else is refused as malformed and never repeated, since it could hold
a row's values.
"""

import json
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from metrics_book.output import codes
from metrics_book_runner.context import (
    MARTS_COPY_STEP,
    JobContext,
    StepFailed,
    refuse_live_steps,
)
from metrics_book_runner.disk_floor import (
    FloorWatch,
    build_floor_bytes,
    refuse_if_below,
)
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import cloud_sql, lake
from metrics_book_runner.warehouses.cloud_source import SourceTable
from metrics_book_runner.warehouses.lake_steps import STEP_TIMEOUT_SECONDS, existing

CHILD_SCRIPT = Path(__file__).with_name("marts_copy_child.py")
# A reply is one short object, and a pipe holds this much without a reader.
MAX_REPLY_BYTES = 4096
LARGEST_NAMED = 5
# A copy slower than this is stuck: D7 measured about four times as much.
SLOWEST_BYTES_PER_SECOND = 10 * 1024**2
LEAST_BILLED_BYTES = 10 * 1024**2
# A day's change then rewrites one month's file. DuckLake's month() is the month of
# the year alone, so the year stands before it.
PARTITION_PARTS = {
    "hour": ("year", "month"),
    "day": ("year", "month"),
    "month": ("year", "month"),
    "year": ("year",),
}
LIMIT_SETTING = "warehouse.settings.max_copy_bytes_per_run"
CAP_SETTING = "warehouse.settings.max_bytes_billed_per_query"
DEADLINE_SETTING = "warehouse.settings.job_timeout_seconds"
AGAIN = "Run the job again; the served marts did not change."
# The rule and the suggestion for each word the child may answer with, but
# rows_differ, which has a code of its own.
FAILURES: Mapping[str, tuple[str, str]] = {
    "plan_refused": (
        "The step takes only plain names and the lake's own column types",
        "Treat it as a fault of the core: the supervisor checks the same plan.",
    ),
    "lake_unopened": (
        "The step opens the lake that lake_prepare restored",
        f"{AGAIN} If it happens again, check the build volume.",
    ),
    "write_failed": (
        "Every row of a mart fits its column's type and the lake's disk",
        "Free disk on the host and check the mart's column types, then run the "
        "job again.",
    ),
    "read_failed": ("The warehouse streams each mart to its end", AGAIN),
    "access_refused": (
        "The service account may run queries, open read sessions and read the "
        "run's dataset",
        "Give it the BigQuery User role on the project, then run the job again.",
    ),
    "not_found": (
        "Each mart is a table of the run's dataset until it is copied",
        "Look for what deleted it, then run the job again.",
    ),
    "query_over_cap": (
        f"Reading one mart bills at most {CAP_SETTING}",
        f"Raise {CAP_SETTING} in stack.yml, or make the mart smaller.",
    ),
    "query_timeout": (
        f"The query of one mart ends within {DEADLINE_SETTING}",
        f"Raise {DEADLINE_SETTING} in stack.yml, or run the job again.",
    ),
    "quota_exceeded": (
        "The Google Cloud project has quota left for queries",
        "Wait for the quota to reset or raise it, then run the job again.",
    ),
    "unexpected": (
        "The step ends with a reason it knows",
        f"{AGAIN} If it happens again, report it as a fault of the core.",
    ),
}
ROWS_DIFFER = "rows_differ"


@dataclass(frozen=True)
class BigQuerySource:
    project: str
    location: str
    dataset: str
    maximum_bytes_billed: int
    job_timeout_seconds: int


class Handover:
    """The two pipes of one step: the plan in, the reply out."""

    def __init__(self, plan: bytes) -> None:
        self.left = memoryview(plan)
        self.plan_reader, self.plan_writer = os.pipe()
        self.reply_reader, self.reply_writer = os.pipe()
        # A plan can be larger than a pipe holds. Written as the step is watched, it
        # never blocks the worker on a step that stopped reading.
        os.set_blocking(self.plan_writer, False)
        os.set_blocking(self.reply_reader, False)
        self.open = {
            self.plan_reader,
            self.plan_writer,
            self.reply_reader,
            self.reply_writer,
        }

    @property
    def child_ends(self) -> tuple[int, int]:
        return self.plan_reader, self.reply_writer

    def close(self, *descriptors: int) -> None:
        for descriptor in descriptors:
            if descriptor in self.open:
                self.open.remove(descriptor)
                os.close(descriptor)

    def feed(self) -> None:
        """Called while the step runs, so the step holds its own copy of its ends."""
        self.close(*self.child_ends)
        if self.plan_writer not in self.open:
            return
        try:
            while self.left:
                self.left = self.left[os.write(self.plan_writer, self.left) :]
        except BlockingIOError:
            return
        except BrokenPipeError:
            # The step ended before it read its plan; its exit says that it failed.
            self.left = self.left[:0]
        self.close(self.plan_writer)

    def reply(self) -> bytes:
        """What the step wrote before it ended, up to one byte past the most."""
        self.close(self.reply_writer)
        parts = b""
        with suppress(BlockingIOError):
            while len(parts) <= MAX_REPLY_BYTES and (
                data := os.read(self.reply_reader, MAX_REPLY_BYTES + 1)
            ):
                parts += data
        return parts


def plan_refusal(field: str, value: str | None, rule: str) -> StepRefusal:
    return StepRefusal(
        codes.COPY_PLAN_REFUSED,
        field=field,
        value=value,
        rule=rule,
        suggestion="Change the model or its config, then run the job again.",
    )


def mart_plan(table: SourceTable, sorted_by: Sequence[str]) -> dict[str, Any]:
    """One mart as the child reads it, refused here where a sentence can say why."""
    name = cloud_sql.refuse_name(table.name)
    names = [cloud_sql.refuse_name(column.name) for column in table.columns]
    for column in table.columns:
        # record_type_ok reads a decimal as publish writes it, without a space.
        if not lake.record_type_ok(column.lake.replace(", ", ",")):
            raise plan_refusal(
                f"{name}.{column.name}",
                column.declared,
                "A mart's column has a type the lake holds",
            )
    partition = None
    if table.partition_column is not None:
        parts = PARTITION_PARTS.get(table.partition_grain or "")
        if parts is None or table.partition_column not in names:
            raise plan_refusal(
                f"{name}.partition_by",
                table.partition_column,
                "A mart is partitioned by the hour, day, month or year of one of "
                "its columns",
            )
        partition = [table.partition_column, parts]
    first = () if table.partition_column is None else (table.partition_column,)
    sort = list(dict.fromkeys(sorted_by or (*first, *table.clustering)))
    for column_name in sort:
        if column_name not in names:
            raise plan_refusal(
                f"{name}.sorted_by", column_name, "A mart is sorted by its own columns"
            )
    return {
        "name": name,
        "columns": [[column.name, column.lake] for column in table.columns],
        "rows": table.rows,
        "partition": partition,
        "sort": sort,
    }


def refuse_over_limit(tables: Sequence[SourceTable], total: int, limit: int) -> None:
    if total <= limit:
        return
    largest = sorted(tables, key=lambda table: -table.logical_bytes)[:LARGEST_NAMED]
    named = ", ".join(f"{table.name} ({table.logical_bytes})" for table in largest)
    raise StepRefusal(
        codes.COPY_OVER_LIMIT,
        field=LIMIT_SETTING,
        value=total,
        rule=f"One run copies at most {limit} bytes from the warehouse. The largest "
        f"marts, in bytes: {named}",
        suggestion=f"Raise {LIMIT_SETTING} in stack.yml, or keep fewer rows or "
        "columns in the largest marts.",
    )


def malformed(size: int) -> StepRefusal:
    return StepRefusal(
        codes.COPY_REPLY_MALFORMED,
        field=MARTS_COPY_STEP,
        value=size,
        rule="The step answers with one known word and a mart of its plan. The value "
        "is the reply's size in bytes; its text is not repeated",
        suggestion="Treat it as an incident: something other than the core answered.",
    )


def read_reply(
    reply: bytes, failed: StepFailed | None, tables: Mapping[str, SourceTable]
) -> None:
    """Returns when the step says it copied every mart, and raises otherwise."""
    if failed is not None and not reply:
        # Killed, or ended before it could answer.
        raise failed
    if len(reply) > MAX_REPLY_BYTES:
        raise malformed(len(reply))
    try:
        document = json.loads(reply)
    except (ValueError, RecursionError):
        raise malformed(len(reply)) from None
    if failed is None:
        if document != {"copied": True}:
            raise malformed(len(reply))
        return
    if not isinstance(document, dict) or set(document) != {"code", "mart"}:
        raise malformed(len(reply))
    code, mart = document["code"], document["mart"]
    if mart is not None and (type(mart) is not str or mart not in tables):
        raise malformed(len(reply))
    if code == ROWS_DIFFER and mart is not None:
        raise StepRefusal(
            codes.COPY_ROWS_DIFFER,
            field=mart,
            value=tables[mart].rows,
            rule="The lake holds as many rows of a mart as the warehouse says it "
            "has, which is the value here",
            suggestion="Look for what writes to the run's dataset while the job "
            "runs, then run the job again. Nothing was copied.",
        )
    if type(code) is not str or code not in FAILURES:
        raise malformed(len(reply))
    rule, suggestion = FAILURES[code]
    raise StepRefusal(
        codes.COPY_FAILED,
        field=mart or MARTS_COPY_STEP,
        value=code,
        rule=rule,
        suggestion=suggestion,
    )


def time_limit(total: int) -> float:
    """Seconds one copy of total bytes may take."""
    return max(STEP_TIMEOUT_SECONDS, total / SLOWEST_BYTES_PER_SECOND)


def copy_marts(
    context: JobContext,
    *,
    settings: lake.LakeSettings,
    tables: Sequence[SourceTable],
    sorted_by: Mapping[str, tuple[str, ...]],
    source: BigQuerySource,
    credential: str,
    reserve: Callable[[int], None],
    max_copy_bytes: int,
    memory_limit: str,
    threads: int,
) -> None:
    """Copies every mart whole into the lake lake_prepare restored, in one
    transaction. A mart of the lake that is not in tables is left alone.

    reserve takes the bytes from the project's daily limit or refuses."""
    if not tables:
        return
    cloud_sql.refuse_name(source.dataset)
    marts = [mart_plan(table, sorted_by.get(table.name, ())) for table in tables]
    total = sum(table.logical_bytes for table in tables)
    refuse_over_limit(tables, total, max_copy_bytes)
    floor = build_floor_bytes()
    disk = existing(settings.folder)
    # The lake's compressed files are smaller than the warehouse's logical bytes.
    # What is over covers the sort's spill, and the floor watch covers the rest.
    refuse_if_below(disk, floor + total)
    plan = {
        "folder": str(settings.folder),
        "extension": lake.extension_directory(),
        "memory": memory_limit,
        "threads": threads,
        "source": asdict(source),
        "credential": credential,
        "marts": marts,
    }
    # BigQuery bills each query for at least this much.
    reserve(sum(max(table.logical_bytes, LEAST_BILLED_BYTES) for table in tables))
    refuse_live_steps()
    handover = Handover(json.dumps(plan).encode())
    floor_watch = FloorWatch([disk], floor)

    def watch() -> None:
        handover.feed()
        floor_watch()

    failed: StepFailed | None = None
    try:
        try:
            context.run_watched_step(
                MARTS_COPY_STEP,
                "dbt_build",
                [
                    sys.executable,
                    "-I",
                    str(CHILD_SCRIPT),
                    *(str(descriptor) for descriptor in handover.child_ends),
                ],
                {},
                timeout_seconds=time_limit(total),
                watch=watch,
                pass_fds=handover.child_ends,
            )
        except StepFailed as error:
            failed = error
        reply = handover.reply()
    finally:
        handover.close(*tuple(handover.open))
    read_reply(reply, failed, {table.name: table for table in tables})
