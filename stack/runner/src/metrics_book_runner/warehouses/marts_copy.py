"""The supervisor's side of `marts_copy`: finished marts from a cloud warehouse into
the restored lake (D4 to D8 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

A mart is copied whole or by the partitions that changed (changed_partitions.py).

The child (marts_copy_child.py) runs as the step identity and holds the cloud
owner's credential. It gets one JSON document over a pipe it inherits, with the plan
and the credential, so neither its arguments nor its environment hold a secret. It
answers over a second pipe with a word from FAILURES and the name of a mart of the
plan, or with the positions in the plan of the marts whose rows differ. Anything else
is refused as malformed and never repeated, since it could hold a row's values.
"""

import json
import logging
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import asdict, dataclass
from datetime import datetime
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
from metrics_book_runner.warehouses.changed_partitions import (
    OVER_ITS_PARTITIONS,
    ROWS_DIFFERED,
    Layout,
    Read,
    ServedMart,
    decide,
)
from metrics_book_runner.warehouses.cloud_source import Partition, SourceTable
from metrics_book_runner.warehouses.lake_steps import (
    STEP_TIMEOUT_SECONDS,
    Wanted,
    existing,
)

CHILD_SCRIPT = Path(__file__).with_name("marts_copy_child.py")
# A reply is one short object, and a pipe holds this much without a reader.
MAX_REPLY_BYTES = 4096
LARGEST_NAMED = 5
# A copy slower than this is stuck: D7 measured about four times as much.
SLOWEST_BYTES_PER_SECOND = 10 * 1024**2
# A mart larger than this that is copied whole gives a warning.
LARGE_WHOLE_MART_BYTES = 1024**3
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
QUERY_OVER_CAP = "query_over_cap"
# The rule and the suggestion for each word the child may answer with, but
# rows_differ, which has a code of its own.
FAILURES: Mapping[str, tuple[str, str]] = {
    "plan_refused": (
        "The step takes only plain names and the lake's own column types",
        "Treat it as a fault of the core: the supervisor checks the same plan.",
    ),
    "lake_unopened": (
        "The step opens the lake that lake_restore made, a folder of plain files",
        f"{AGAIN} If it happens again, look in the lake's folder on the build volume "
        "for a link, or a folder the step cannot read, such as lost+found at the root "
        "of a disk.",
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
    QUERY_OVER_CAP: (
        f"Reading one mart bills at most {CAP_SETTING}, and no more than BigQuery's "
        "own record of what is read",
        f"Raise {CAP_SETTING} in stack.yml or make the mart smaller if it is larger "
        "than that. If it is not, run the job again.",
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
    elif table.filter_required:
        raise plan_refusal(
            f"{name}.require_partition_filter",
            "true",
            "A mart that requires a filter on its partition is partitioned by a date "
            "or time column, so that the copy can ask for all of it",
        )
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


def layout(mart: Mapping[str, Any]) -> Layout:
    """The planned mart as the lake's own catalog would describe it."""
    column, parts = mart["partition"] or ("", ())
    return Layout(
        tuple((name, kind.replace(", ", ",")) for name, kind in mart["columns"]),
        tuple((column, part) for part in parts),
        tuple(mart["sort"]),
    )


def read_plan(
    mart: Mapping[str, Any], read: Read, table: SourceTable
) -> dict[str, Any]:
    """The mart as the child reads it: whole, or the changed dates as UTC text."""
    changed = None
    if read.whole is None:
        changed = {
            "ranges": [[edge.isoformat() for edge in dates] for dates in read.ranges],
            "nulls": read.nulls,
        }
    return {
        **mart,
        "changed": changed,
        "filter_required": table.filter_required,
        # What was reserved. BigQuery refuses a query that would read more, such as
        # one whose condition does not keep it to the partitions.
        "most_bytes": cloud_sql.billed_bytes(read.logical_bytes),
    }


def refuse_over_limit(reads: Mapping[str, Read], total: int, limit: int) -> None:
    """total is what the run reads: these marts, and what an earlier step read."""
    if total <= limit:
        return
    largest = sorted(reads, key=lambda name: -reads[name].logical_bytes)[:LARGEST_NAMED]
    named = ", ".join(f"{name} ({reads[name].logical_bytes})" for name in largest)
    raise StepRefusal(
        codes.COPY_OVER_LIMIT,
        field=LIMIT_SETTING,
        value=total,
        rule=f"One run copies at most {limit} bytes from the warehouse. The largest "
        f"marts, in bytes: {named}",
        suggestion=f"Raise {LIMIT_SETTING} in stack.yml, or keep fewer rows or "
        "columns in the largest marts. Of a mart with materialized='incremental' and "
        "partition_by on a date or time column, a run copies only what changed.",
    )


def malformed(size: int) -> StepRefusal:
    return StepRefusal(
        codes.COPY_REPLY_MALFORMED,
        field=MARTS_COPY_STEP,
        value=size,
        rule="The step answers with one known word and marts of its plan. The value "
        "is the reply's size in bytes; its text is not repeated",
        suggestion="Treat it as an incident: something other than the core answered.",
    )


def rows_differ(marts: Sequence[SourceTable]) -> StepRefusal:
    others = ", ".join(mart.name for mart in marts[1:])
    return StepRefusal(
        codes.COPY_ROWS_DIFFER,
        field=marts[0].name,
        value=marts[0].rows,
        rule="The lake holds as many rows of a mart as the warehouse says it "
        "has, which is the value here"
        + (f". It also differs for {others}" * bool(others)),
        suggestion="Look for what writes to the run's dataset while the job "
        "runs, then run the job again. Nothing was copied.",
    )


def read_reply(
    reply: bytes,
    failed: StepFailed | None,
    marts: Sequence[str],
    step: str = MARTS_COPY_STEP,
    failures: Mapping[str, tuple[str, str]] = FAILURES,
) -> list[str]:
    """The marts whose rows differ, of a step that then copied nothing. An empty list
    when it says that it copied every mart. Raises for any other answer."""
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
        return []
    if not isinstance(document, dict) or "code" not in document:
        raise malformed(len(reply))
    code = document["code"]
    if code == ROWS_DIFFER and set(document) == {"code", "marts"}:
        positions = document["marts"]
        if (
            not isinstance(positions, list)
            or not positions
            or any(type(each) is not int for each in positions)
            or positions != sorted(set(positions))
            or not 0 <= positions[0] <= positions[-1] < len(marts)
        ):
            raise malformed(len(reply))
        return [marts[each] for each in positions]
    if set(document) != {"code", "mart"}:
        raise malformed(len(reply))
    mart = document["mart"]
    if mart is not None and (type(mart) is not str or mart not in marts):
        raise malformed(len(reply))
    if type(code) is not str or code not in failures:
        raise malformed(len(reply))
    rule, suggestion = failures[code]
    raise StepRefusal(
        codes.COPY_FAILED,
        field=mart or step,
        value=code,
        rule=rule,
        suggestion=suggestion,
    )


def time_limit(total: int) -> float:
    """Seconds one copy of total bytes may take."""
    return max(STEP_TIMEOUT_SECONDS, total / SLOWEST_BYTES_PER_SECOND)


def step_detail(reads: Mapping[str, Read]) -> dict[str, object]:
    """What the step's record says of each mart, one that needed no read included."""
    marts = {}
    for name, read in reads.items():
        marts[name] = {
            "read": "partitions" if read.whole is None else "whole",
            "bytes": read.logical_bytes,
            **({"partitions": read.partitions} if read.whole is None else {}),
            **({} if read.whole is None else {"reason": read.whole}),
        }
    return {"marts": marts}


def warn_of_large_whole_marts(reads: Mapping[str, Read]) -> None:
    for name, read in reads.items():
        if read.whole is not None and read.logical_bytes > LARGE_WHOLE_MART_BYTES:
            logging.getLogger(__name__).warning(
                "marts_copy reads all %s bytes of %s, because %s. A mart with "
                "materialized='incremental' and partition_by on a date or time column "
                "is copied by its changed partitions",
                read.logical_bytes,
                name,
                read.whole,
            )


def copy_marts(
    context: JobContext,
    *,
    settings: lake.LakeSettings,
    tables: Sequence[SourceTable],
    sorted_by: Mapping[str, tuple[str, ...]],
    before: Mapping[str, Mapping[str, Partition]],
    started: Mapping[str, datetime | None],
    after: Mapping[str, Mapping[str, Partition]],
    count: Callable[[Sequence[Wanted]], Mapping[str, ServedMart]],
    source: BigQuerySource,
    credential: str,
    reserve: Callable[[int], None],
    max_copy_bytes: int,
    memory_limit: str,
    threads: int,
) -> None:
    """Copies what changed of the marts into the lake lake_restore made, in one
    transaction. A mart of the lake that is not in tables is left alone.

    before and after are the warehouse's partitions of the marts this run started
    from, before dbt built and now. started is each such table's own time before dbt.
    count says how the lake holds a mart. reserve
    takes bytes from the project's daily limit or refuses.

    When rows differ and each such mart was copied by its partitions, those marts are
    read whole in a second step. So is every mart copied by its partitions when
    BigQuery would read more for one than those hold. There is never a third."""
    cloud_sql.refuse_name(source.dataset)
    marts = {
        table.name: mart_plan(table, sorted_by.get(table.name, ())) for table in tables
    }
    wanted = [
        (table.name, table.partition_column, table.partition_grain)
        for table in tables
        if table.name in before
        and table.partition_column is not None
        and table.partition_grain is not None
    ]
    served = count(wanted) if wanted else {}
    reads = {
        table.name: decide(
            table,
            layout(marts[table.name]),
            served.get(table.name),
            before.get(table.name),
            after.get(table.name, {}),
            started.get(table.name),
        )
        for table in tables
    }
    warn_of_large_whole_marts(reads)
    by_name = {table.name: table for table in tables}
    floor = build_floor_bytes()
    disk = existing(settings.folder)
    extension = lake.extension_directory()

    def step(already_read: int) -> list[str]:
        """One step over reads, and the marts whose rows differ after it."""
        plan = [name for name in by_name if not reads[name].nothing]
        if not plan:
            return []
        total = sum(read.logical_bytes for read in reads.values())
        refuse_over_limit(reads, already_read + total, max_copy_bytes)
        # The lake's compressed files are smaller than the warehouse's logical bytes.
        # What is over covers the sort's spill, and the floor watch covers the rest.
        refuse_if_below(disk, floor + total)
        reserve(sum(cloud_sql.billed_bytes(reads[name].logical_bytes) for name in plan))
        refuse_live_steps()
        return run_copy_step(
            context,
            {
                "folder": str(settings.folder),
                "extension": extension,
                "memory": memory_limit,
                "threads": threads,
                "source": asdict(source),
                "credential": credential,
                "marts": [
                    read_plan(marts[name], reads[name], by_name[name]) for name in plan
                ],
            },
            plan,
            watch=FloorWatch([disk], floor),
            timeout_seconds=time_limit(total),
            detail=step_detail(reads),
        )

    reason = ROWS_DIFFERED
    try:
        differing = step(0)
    except StepRefusal as error:
        read = reads.get(error.refused.field)
        over = (error.code, error.refused.value) == (codes.COPY_FAILED, QUERY_OVER_CAP)
        if (
            not over
            or read is None
            or read.whole is not None
            # The project's own cap refuses the whole mart as well.
            or cloud_sql.billed_bytes(by_name[error.refused.field].logical_bytes)
            > source.maximum_bytes_billed
        ):
            raise
        logging.getLogger(__name__).warning(
            "marts_copy reads each mart whole that it would have read by partitions, "
            "because BigQuery would have read more of %s than its changed ones hold",
            error.refused.field,
        )
        reason = OVER_ITS_PARTITIONS
        differing = [
            name
            for name, read in reads.items()
            if read.whole is None and not read.nothing
        ]
    if differing and all(reads[name].whole is None for name in differing):
        first = sum(read.logical_bytes for read in reads.values())
        again = {
            name: Read(by_name[name].logical_bytes, whole=reason) for name in differing
        }
        warn_of_large_whole_marts(again)
        reads |= again
        differing = step(first)
    if differing:
        raise rows_differ([by_name[name] for name in differing])


def run_copy_step(
    context: JobContext,
    plan: Mapping[str, Any],
    marts: Sequence[str],
    *,
    step: tuple[str, str] = (MARTS_COPY_STEP, "dbt_build"),
    script: Path | None = None,
    failures: Mapping[str, tuple[str, str]] = FAILURES,
    watch: Callable[[], None],
    timeout_seconds: float,
    detail: Mapping[str, object],
) -> list[str]:
    """Starts a step that holds the credential, and reads its answer. step is its
    name and kind, script what it runs: marts_copy, or raw_copy.py's."""
    name, kind = step
    handover = Handover(json.dumps(plan).encode())

    def watched() -> None:
        handover.feed()
        watch()

    failed: StepFailed | None = None
    try:
        try:
            context.run_watched_step(
                name,
                kind,
                [
                    sys.executable,
                    "-I",
                    str(script or CHILD_SCRIPT),
                    *(str(descriptor) for descriptor in handover.child_ends),
                ],
                {},
                timeout_seconds=timeout_seconds,
                watch=watched,
                pass_fds=handover.child_ends,
                detail=detail,
            )
        except StepFailed as error:
            failed = error
        reply = handover.reply()
    finally:
        handover.close(*tuple(handover.open))
    return read_reply(reply, failed, marts, name, failures)
