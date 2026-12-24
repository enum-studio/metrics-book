"""The supervisor's side of copy_raw: what only a cloud warehouse holds into the build
file, before a project moves to duckdb (D16 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

dlt says how it would make each raw table here, from its own stored schema, so its next
load finds the tables it expects. A dbt snapshot's types follow the marts lake's. Each
dataset is one step (raw_copy_child.py), which gets its plan and the credential as
marts_copy does.
"""

import json
import re
import time
from collections.abc import Callable, Collection, Mapping, Sequence
from contextlib import suppress
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from metrics_book.output import codes
from metrics_book_runner.context import RAW_COPY_STEP, JobContext, refuse_live_steps
from metrics_book_runner.disk_floor import (
    FloorWatch,
    build_floor_bytes,
    free_bytes,
    refuse_if_below,
)
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    cloud_sql,
    marts_copy,
    native,
)
from metrics_book_runner.warehouses.cloud_source import SourceColumn, SourceTable
from metrics_book_runner.warehouses.lake_steps import existing
from metrics_book_runner.warehouses.raw_copies import (
    RESULT_STEP,
    START_STEP,
    Held,
    MadeColumn,
)

CHILD_SCRIPT = Path(__file__).with_name("raw_copy_child.py")
# Copied after the rows they speak of, the position last. A copy that stopped then
# leaves a source that loads its rows again, never one that skips rows it lacks.
DLT_TABLES = ("_dlt_version", "_dlt_loads", "_dlt_pipeline_state")
UNDONE = "Run copy_raw again; it goes on with the tables that are not copied yet."
AGAIN = "'{\"again\": true}'"
FAILURES: Mapping[str, tuple[str, str]] = {
    **{
        code: (rule, suggestion.replace(marts_copy.AGAIN, UNDONE))
        for code, (rule, suggestion) in marts_copy.FAILURES.items()
        if code != "lake_unopened"
    },
    "build_unopened": (
        "The step opens the build file, which no other process has open",
        f"{UNDONE} If it happens again, look for what else has it open.",
    ),
    "write_failed": (
        "Every value fits the column dlt or dbt has for it, and the build file's disk "
        "has room",
        "Free disk on the host. If there is room, look in BigQuery for a value that "
        "the column's declared type does not hold, then run copy_raw again.",
    ),
    "access_refused": (
        "The service account may run queries, open read sessions and read the dataset",
        "Give it the BigQuery User role on the project, then run copy_raw again.",
    ),
    "not_found": (
        "Each table is there until it is copied",
        "Look for what deleted it, then run copy_raw again.",
    ),
}
# What DuckDB may hold for a type the warehouse has, though not every value of it: the
# step compares each value with what it wrote.
NARROWER = {
    "BIGINT": {"TINYINT", "SMALLINT", "INTEGER", "HUGEINT"},
    "TIMESTAMP WITH TIME ZONE": {
        "TIMESTAMP",
        "TIMESTAMP_S",
        "TIMESTAMP_MS",
        "TIMESTAMP_NS",
    },
}
DECIMAL = re.compile(r"DECIMAL\((\d+), ?(\d+)\)")
NOTE = (
    "After the switch each pipeline and each dbt snapshot continues from what was "
    "copied here. If a run in the cloud warehouse is served after this copy, run "
    "copy_raw again before the switch: the first chain on duckdb refuses otherwise. "
    "This server now holds raw rows, before any mask."
)


@dataclass(frozen=True)
class Part:
    """The tables of one dataset, and the schema of the build file they go into. In a
    raw dataset dlt made every table, and made says how it makes each one here."""

    dataset: str
    schema: str
    tables: tuple[SourceTable, ...]
    made: Mapping[str, tuple[MadeColumn, ...]] | None = None


@dataclass(frozen=True)
class Item:
    """One table, as the child gets it and as the records name it."""

    part: Part
    source: SourceTable
    plan: Mapping[str, Any]
    skipped: bool

    @property
    def place(self) -> tuple[str, str]:
        return self.part.schema, self.source.name

    @property
    def modified(self) -> str:
        changed = self.source.modified
        return "" if changed is None else changed.astimezone(UTC).isoformat()

    @property
    def billed(self) -> int:
        return cloud_sql.billed_bytes(self.source.logical_bytes)


def unknown(field: str, value: object, rule: str, suggestion: str) -> WarehouseRefusal:
    return WarehouseRefusal(
        codes.COPY_RAW_UNKNOWN,
        field=field,
        value=value,
        rule=rule,
        suggestion=suggestion,
    )


def type_refusal(place: str, column: SourceColumn, kind: str | None) -> Exception:
    wanted = f"dlt has {kind} for it on DuckDB" if kind else "DuckDB has no type for it"
    return WarehouseRefusal(
        codes.COPY_TYPE_REFUSED,
        field=f"{place}.{column.name}",
        value=column.declared,
        rule=f"A copy keeps every value. {place}.{column.name} is {column.declared}, "
        f"and {wanted}.",
        suggestion="In BigQuery, move the column's values into a column of a type "
        "that DuckDB has, or drop it if nobody needs it, then run copy_raw again.",
    )


def digits(kind: str) -> tuple[int, int] | None:
    """A decimal's digits before and after the point."""
    if (found := DECIMAL.fullmatch(kind)) is None:
        return None
    precision, scale = int(found[1]), int(found[2])
    return precision - scale, scale


def must_compare(place: str, column: SourceColumn, kind: str) -> bool:
    """Whether the step has to compare each value with what it wrote, because kind may
    not hold them all. A type that is another thing altogether refuses."""
    if column.lake == kind:
        return False
    whole, held = digits(column.lake), digits(kind)
    if whole and held:
        if whole[0] <= held[0] and whole[1] <= held[1]:
            return False
    elif column.as_text and held and held[1] == 0:
        # A whole number reads the same as text. dlt keeps its largest ones this way.
        return True
    elif kind in NARROWER.get(column.lake, ()):
        return True
    raise type_refusal(place, column, kind)


def snapshot_plan(place: str, table: SourceTable) -> dict[str, Any]:
    for column in table.columns:
        if not column.lake or (column.as_text and digits(column.lake) is None):
            raise type_refusal(place, column, None)
    return marts_copy.mart_plan(table, ())


def raw_plan(
    place: str, table: SourceTable, made: Mapping[str, tuple[MadeColumn, ...]]
) -> dict[str, Any]:
    """The table as dlt makes it on DuckDB. A table or column of BigQuery that dlt's
    stored schema does not have refuses: dlt would never load it again, and leaving it
    out would lose it without a word."""
    if table.name not in made:
        raise unknown(
            place,
            table.name,
            f"dlt's stored schema names every table of a raw dataset, and not {place}.",
            "Drop the table in BigQuery if nobody needs it. If somebody does, copy it "
            "to a dataset of your own first. Then run copy_raw again.",
        )
    columns = {column.name: column for column in made[table.name]}
    compared, read = {}, []
    for column in table.columns:
        if (known := columns.get(column.name)) is None:
            raise unknown(
                f"{place}.{column.name}",
                column.name,
                f"dlt's stored schema names every column of {place}, and not "
                f"{column.name}.",
                "Drop the column in BigQuery if nobody needs it, then run copy_raw "
                "again.",
            )
        if must_compare(place, column, known.kind):
            compared[column.name] = column.lake
        read.append(replace(column, lake=known.kind))
    names = {column.name for column in table.columns}
    return {
        **marts_copy.mart_plan(replace(table, columns=tuple(read)), ()),
        "added": [
            [column.name, column.kind]
            for column in made[table.name]
            if column.name not in names
        ],
        "required": [name for name, column in columns.items() if not column.nullable],
        "compared": compared,
    }


def items(part: Part, held: Held, *, again: bool) -> list[Item]:
    """The part's tables in the order they are copied. A table counts as copied when
    BigQuery did not change it since, and the build file has the rows it had then."""
    found = []
    for table in part.tables:
        place = f"{part.dataset}.{table.name}"
        plan = (
            snapshot_plan(place, table)
            if part.made is None
            else raw_plan(place, table, part.made)
        )
        item = Item(part, table, plan, skipped=False)
        copied = held.copied.get(item.place)
        done = copied is not None and (copied.modified, copied.rows) == (
            item.modified,
            table.rows,
        )
        found.append(replace(item, skipped=done and item.modified != "" and not again))
    last = {name: position for position, name in enumerate(DLT_TABLES, 1)}
    return sorted(found, key=lambda item: (last.get(item.source.name, 0), item.place))


def refuse_in_use(part: Part, held: Held) -> None:
    """Without `again`, copy_raw replaces only what it put there itself: other rows
    may be the only ones of their kind, such as those a load on duckdb added."""
    names = {table.name for table in part.tables}
    for (schema, name), rows in held.tables.items():
        if schema != part.schema or (part.made is None and name not in names):
            continue
        copied = held.copied.get((schema, name))
        if copied is not None and copied.rows == rows and name in names:
            continue
        raise WarehouseRefusal(
            codes.COPY_RAW_IN_USE,
            field=f"{schema}.{name}",
            value=rows,
            rule=f"copy_raw replaces only tables that it copied and that are still in "
            f"{part.dataset}. The build file has {rows} rows in {schema}.{name} that "
            "came from somewhere else, or were changed since.",
            suggestion="If nobody needs what the build file holds, start over with "
            f"mbr run copy_raw --args {AGAIN}. It replaces all of "
            + ("that table." if part.made is None else f"{schema}."),
        )


def refuse_over_cap(copying: Sequence[Item], cap: int) -> None:
    for item in copying:
        if item.billed > cap:
            raise StepRefusal(
                codes.COPY_OVER_LIMIT,
                field=marts_copy.CAP_SETTING,
                value=item.billed,
                rule=f"One query bills at most {cap} bytes, and reading all of "
                f"{item.part.dataset}.{item.source.name} bills the value here",
                suggestion=f"Raise {marts_copy.CAP_SETTING} in stack.yml for the copy.",
            )


def described(item: Item, result: str) -> dict[str, object]:
    return {
        "table": f"{item.part.dataset}.{item.source.name}",
        "into": ".".join(item.place),
        "rows": item.source.rows,
        "bytes": item.source.logical_bytes,
        "billed_bytes": 0 if item.skipped else item.billed,
        "result": result,
    }


def copy_parts(
    context: JobContext,
    *,
    parts: Sequence[Part],
    not_built: Sequence[str],
    not_copied: Sequence[str],
    held: Callable[[Collection[str]], Held],
    build_path: Path,
    source: marts_copy.BigQuerySource,
    credential: Callable[[], str],
    reserve: Callable[[int], None],
    memory_limit: str,
    threads: int,
    plan: bool,
    again: bool,
) -> None:
    """Copies each part in a step of its own, or only says what that would take. held
    says what the build file holds, and reserve takes bytes from the daily limit."""
    started_at, start = datetime.now(UTC), time.monotonic()
    schemas = {part.schema for part in parts}
    before = held(schemas)
    if not again:
        for part in parts:
            refuse_in_use(part, before)
    every = [items(part, before, again=again) for part in parts]
    copying = [item for part in every for item in part if not item.skipped]
    refuse_over_cap(copying, source.maximum_bytes_billed)
    disk, floor = existing(build_path.parent), build_floor_bytes()
    # DuckDB compresses, so the warehouse's logical bytes are more than it will write.
    needed = sum(item.source.logical_bytes for item in copying) + floor

    def record(status: str, result: Callable[[Item], str]) -> None:
        tables = [described(item, result(item)) for part in every for item in part]
        done = [table for table in tables if table["result"] in ("copied", "to_copy")]
        detail = {
            "plan": plan,
            "billed_bytes": sum(item.billed for item in copying),
            "needed_disk_bytes": needed,
            "free_disk_bytes": free_bytes(disk),
            "tables": tables,
            "snapshots_not_built": list(not_built),
            "incremental_models_not_copied": list(not_copied),
            "note": NOTE,
        }
        context.record_step(
            RESULT_STEP,
            "ops",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=None if plan else sum(int(str(table["rows"])) for table in done),
            bytes=None if plan else sum(int(str(table["bytes"])) for table in done),
            detail=detail,
        )
        print(json.dumps(detail, indent=2), flush=True)

    if plan:
        record("passed", lambda item: "skipped" if item.skipped else "to_copy")
        return

    def finish(status: str) -> None:
        after = held(schemas)

        def result(item: Item) -> str:
            if item.skipped:
                return "skipped"
            # Until a table's turn comes, its record is the one an earlier copy left,
            # or none after `again` dropped the schema.
            copied = after.copied.get(item.place)
            new = copied is not None and copied != before.copied.get(item.place)
            return "copied" if new else "not_copied"

        record(status, result)

    try:
        refuse_if_below(disk, needed)
        if copying:
            context.record_step(
                START_STEP,
                "ops",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
            )
        for each in every:
            wanted = [item for item in each if not item.skipped]
            if wanted:
                copy_part(
                    context,
                    wanted,
                    build_path=build_path,
                    source=replace(source, dataset=wanted[0].part.dataset),
                    credential=credential,
                    reserve=reserve,
                    memory_limit=memory_limit,
                    threads=threads,
                    start_over=again and wanted[0].part.made is not None,
                    watch=FloorWatch([disk], floor),
                )
    except BaseException:
        # What stopped the copy is what a person has to read, also when it left a
        # build file that says nothing.
        with suppress(WarehouseError, native.WarehouseRefusalError):
            finish("failed")
        raise
    finish("passed")


def copy_part(
    context: JobContext,
    wanted: Sequence[Item],
    *,
    build_path: Path,
    source: marts_copy.BigQuerySource,
    credential: Callable[[], str],
    reserve: Callable[[int], None],
    memory_limit: str,
    threads: int,
    start_over: bool,
    watch: Callable[[], None],
) -> None:
    """One dataset's tables, each in a transaction of its own. What the day's limit
    cannot take of a large project waits, dataset by dataset, for the next day."""
    names = [item.source.name for item in wanted]
    reserve(sum(item.billed for item in wanted))
    refuse_live_steps()
    try:
        differing = marts_copy.run_copy_step(
            context,
            {
                "file": str(build_path),
                "memory": memory_limit,
                "threads": threads,
                "source": asdict(source),
                "credential": credential(),
                "start_over": start_over,
                "marts": [
                    {
                        **item.plan,
                        "schema": item.part.schema,
                        "modified": item.modified,
                        "texts": [
                            column.name
                            for column in item.source.columns
                            if column.as_text
                        ],
                        "filter_required": item.source.filter_required,
                        "most_bytes": item.billed,
                    }
                    for item in wanted
                ],
            },
            names,
            step=(RAW_COPY_STEP, "ops"),
            script=CHILD_SCRIPT,
            failures=FAILURES,
            watch=watch,
            timeout_seconds=marts_copy.time_limit(
                sum(item.source.logical_bytes for item in wanted)
            ),
            detail={"dataset": source.dataset, "tables": names},
        )
    except StepRefusal as error:
        refused = error.refused
        if refused.field not in names:
            raise
        raise StepRefusal(
            refused.code,
            field=f"{source.dataset}.{refused.field}",
            value=refused.value,
            rule=refused.rule,
            suggestion=refused.suggestion,
        ) from None
    for name in differing:
        item = wanted[names.index(name)]
        raise StepRefusal(
            codes.COPY_ROWS_DIFFER,
            field=f"{source.dataset}.{name}",
            value=item.source.rows,
            rule="The build file gets as many rows of a table as the warehouse says it "
            "has, which is the value here",
            suggestion="Look for what else writes to the dataset, then run copy_raw "
            f"again. {'.'.join(item.place)} is as it was before.",
        )
