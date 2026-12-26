"""load: runs every dlt pipeline package in the project's pipelines/ into the warehouse.

Each package runs as pipeline `<package>` into dataset `raw_<package>`
(docs/standards/pipelines.md), in a child process of the runner: run_step
measures its CPU time and memory, and a crash in one source cannot take the
runner down. With the argument `sources` it runs these packages and no other.
The child is this module run with `--child`. It writes what dlt's
trace says about each resource to a JSON file, and the parent records one
`dlt_resource` step per resource from it.

The child builds its destination from the project's stack.yml and the
environment, as the runner does, so the warehouse's credentials never travel
on its command line. A source's own arguments and secrets reach it as
`SOURCES__<PACKAGE>__<ARG>` variables, which dlt reads.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import argparse
import contextlib
import importlib
import json
import os
import resource
import shutil
import stat
import sys
import tempfile
import time
from collections.abc import (
    Callable,
    Collection,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import ExitStack
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from secrets import token_hex
from typing import TYPE_CHECKING, Any

import dlt
from dlt.common.metrics import EMPTY_DATA_WRITER_METRICS, StepMetrics
from dlt.common.pipeline import ExtractInfo, LoadInfo, NormalizeInfo, StepInfo
from dlt.common.schema.typing import TTableSchema
from dlt.common.schema.utils import get_root_table
from dlt.extract import DltSource

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import load_project
from metrics_book.project.pipelines import FILE as PIPELINE_SETTINGS
from metrics_book.project.pipelines import (
    LAKE_STORE,
    PSEUDONYMIZE_KEY,
    PipelineSettings,
    load_pipeline_settings,
)
from metrics_book.project.pipelines import find_packages as find_packages
from metrics_book.record_publish import (
    published_period_types,
    published_types,
    record_source,
)
from metrics_book.sizing import (
    MIN_SCRATCH_CEILING_BYTES,
    SCRATCH_CEILING,
    SCRATCH_CEILING_RULE,
)
from metrics_book_runner.artifacts import (
    DIRECTORY_FLAGS,
    ArtifactError,
    fields,
    read_json,
)
from metrics_book_runner.artifacts import directory as open_directory
from metrics_book_runner.context import (
    JobContext,
    StepFailed,
    remove_as_child,
    validate_pipeline_packages,
)
from metrics_book_runner.descendants import DescendantsSurvived, refuse_after_failure
from metrics_book_runner.disk_floor import (
    BUILD_DISK_FLOOR,
    DEFAULT_BUILD_DISK_FLOOR_BYTES,
    WATCH_INTERVAL_SECONDS,
    ByteSettingError,
    free_bytes,
    refuse_if_below,
)
from metrics_book_runner.disk_floor import byte_setting as read_byte_setting
from metrics_book_runner.feed_read import apps_with_feeds
from metrics_book_runner.identity import is_worker
from metrics_book_runner.pipeline_privacy import apply as apply_column_maps
from metrics_book_runner.pipeline_privacy import settings_key
from metrics_book_runner.pipeline_values import apply as apply_plain_values
from metrics_book_runner.pipeline_values import (
    tables_declared,
    tables_named,
    watch_pages,
)
from metrics_book_runner.records import Connection
from metrics_book_runner.refusals import StepRefusal, refusal_in
from metrics_book_runner.warehouses import load_warehouse

if TYPE_CHECKING:
    from sqlalchemy import Engine

MODULE = "metrics_book_runner.jobs.load"
PIPELINES_FOLDER = "pipelines"
# Where dlt keeps its files while it works: a folder on disk, so dlt spills to
# disk and not into the container's memory. Unset, as on a developer machine,
# it is the system's temporary folder. docs/decisions/runner.md, dlt in
# production, says why each limit is what it is.
SCRATCH_URI = "LOAD_SCRATCH_URI"
# Unset, a package's ceiling follows the scratch folder's disk
# (SCRATCH_CEILING_RULE): half of what is free above the build floor when it
# starts, so the rows it loads into the warehouse, on the same disk, still fit
# beside its files. Never below the fixed 8 GiB it was; a smaller disk stops at
# the floor first. mb sizing show names the rule and the setting.
SCRATCH_PREFIX = "mb_load_"
# The feeds job's folders beside them (jobs/feeds.py). It reads its apps while a
# load runs, so a load never clears these away.
FEEDS_PREFIX = "mb_feeds_"
# Where each feed goes on from, which outlives the run.
FEED_STATE_FOLDER = "mb_feed_state"
# The worker's folders in the scratch tree, all group 1000, setgid. A child
# enters the root and adds nothing; in a load's folder, sticky, it adds entries
# and renames none of the worker's; in a package's folder it works freely.
SCRATCH_ROOT_MODE = 0o2750
LOAD_FOLDER_MODE = 0o3770
PACKAGE_FOLDER_MODE = 0o2770
# dlt settings the core decides for every package. Load packages are deleted
# once loaded, and so are a merge's staging copies; normalize runs in the
# child's own process, never a pool that multiplies its memory.
CORE_DLT_SETTINGS: Mapping[str, str] = {
    "LOAD__DELETE_COMPLETED_JOBS": "true",
    "LOAD__TRUNCATE_STAGING_DATASET": "true",
    "NORMALIZE__WORKERS": "1",
}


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
    # Records each pipeline.yml column was dropped or pseudonymized in, by
    # column; empty when the resource names none.
    before_load: dict[str, dict[str, int]] = field(default_factory=dict)
    # Whether the resource handed dlt anything, an empty page included: it asked
    # its source. One that yields nothing at all did not, such as a source that
    # waits for its login or a file that has not changed.
    answered: bool = False
    # Whether its source had nothing new: the resource handed over an empty page, no
    # row even before a filter, and fills one root table. Of several the answer does
    # not say which it is about, and one that was renamed keeps its old table.
    nothing_new: bool = False

    @property
    def wall_ms(self) -> int:
        return self.extract_ms + self.normalize_ms + self.load_ms


def run(context: JobContext) -> None:
    sources = context.args.get("sources")
    if sources is not None:
        # First of all: a load refused before it begins failed for these alone.
        asked = sources if isinstance(sources, list) else []
        context.record_step(
            LOAD_ASKED,
            "ops",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail={"sources": [name for name in asked if isinstance(name, str)]},
        )
    load_packages(context, sources=sources)


def load_records(context: JobContext, types: Collection[str]) -> None:
    """Loads only these published record types, each into its own table of
    raw_records, as the chain's load would; the other types' tables and every
    pipeline's are left as the last load left them. A records_refresh run does
    this, so its start step has a name of its own: the chain's skip_load reads
    the last full load by LOAD_STARTED (refuse_unless_complete)."""
    load_packages(context, records_only=frozenset(types))


def load_packages(
    context: JobContext,
    *,
    records_only: frozenset[str] | None = None,
    sources: object = None,
) -> None:
    """Every source, or those of `sources` alone. The published records are part of
    a load of every source: a records_refresh loads them by themselves."""
    root = context.project.root
    scratch = scratch_root()
    floor = byte_setting(BUILD_DISK_FLOOR, DEFAULT_BUILD_DISK_FLOOR_BYTES)
    # A set ceiling is read, and refused if malformed, before anything loads.
    pinned = pinned_ceiling()
    if scratch is not None:
        # The load holds the build lock, so no other load is using these.
        remove_stale_scratch(scratch)
    context.warehouse.clear_stale_build()
    with load_folder(scratch) as (work, work_fd):
        packages = (
            [] if records_only is not None else find_packages(root / PIPELINES_FOLDER)
        )
        # A load of named sources touches those alone, so it makes no table for a feed.
        feeds = records_only is None and sources is None and bool(apps_with_feeds(root))
        validate_pipeline_packages(packages)
        if "records" in packages:
            raise PipelineError("pipelines.reserved_name: rename pipelines/records")
        if sources is not None:
            packages = named_packages(sources, packages)
        # Every package's settings are read before the first one loads, so a
        # bad pipeline.yml stops the load before it changes the warehouse.
        settings = {
            package: load_pipeline_settings(root, package) for package in packages
        }
        if any(setting.store == LAKE_STORE for setting in settings.values()):
            context.warehouse.refuse_unsafe_raw_lake()
        definitions = published_types(root) if sources is None else {}
        if records_only is not None:
            definitions = {
                name: fields
                for name, fields in definitions.items()
                if name in records_only
            }
        if definitions:
            packages.append("records")
        fed = [app.name for app in apps_with_feeds(root)] if feeds else []
        if fed and FEED_TABLES_STEP in packages:
            raise PipelineError(
                f"pipelines.reserved_name: rename pipelines/{FEED_TABLES_STEP}"
            )
        context.warehouse.prepare_load([f"raw_{name}" for name in (*packages, *fed)])
        for package in packages:
            result = work / f"{package}.json"
            source_path = f"pipelines/{package}/__init__.py"
            context.warehouse.refuse_unsafe_build_file()
            refuse_if_below(work_fd, floor)
            ceiling = scratch_ceiling(work_fd, floor, pinned)
            # An earlier package's child could have moved the folder; every
            # path below is used only while it still names the one held open.
            refuse_moved(work, work_fd)
            package_work = work / package
            package_fd = shared_folder(work_fd, package)
            os.close(shared_folder(package_fd, "tmp"))
            package_settings = settings.get(package, PipelineSettings())
            try:
                if package == packages[0]:
                    # Every refusal that leaves the warehouse as it was is
                    # behind it; nothing is loaded if this cannot be recorded.
                    context.record_step(
                        LOAD_STARTED if records_only is None else RECORDS_LOAD_STARTED,
                        "ops",
                        started_at=datetime.now(UTC),
                        wall_ms=0,
                        status="passed",
                        detail={
                            "sources": packages,
                            **({PART: True} if sources is not None else {}),
                        },
                    )
                record_arguments: list[str] = []
                if package == "records":
                    inputs = package_work / "records"
                    started, tick = datetime.now(UTC), time.monotonic()
                    status, rows = "failed", None
                    # Read before the rows, so a save after this read asks
                    # for a records_refresh (records_refresh.py). The step
                    # keeps them for publish to mark served.
                    record_versions = read_record_versions(
                        context.connection, definitions
                    )
                    try:
                        rows = write_record_inputs(inputs, definitions)
                        status = "passed"
                    finally:
                        context.record_step(
                            RECORDS_READ_STEP,
                            "dlt_pipeline",
                            started_at=started,
                            wall_ms=round((time.monotonic() - tick) * 1000),
                            status=status,
                            rows=rows,
                            detail={
                                "original_file_path": "records",
                                "phase": "extract",
                                VERSIONS_DETAIL: record_versions,
                            },
                        )
                    record_arguments = ["--records-input", str(inputs)]
                    for name in definitions:
                        record_arguments += ["--records-type", name]
                context.run_watched_step(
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
                        # dlt's working folder: on disk, this package's own,
                        # removed once the package is done. Starting empty is
                        # right: dlt restores a pipeline's state and schema
                        # from the destination.
                        "DLT_DATA_DIR": str(package_work / "dlt"),
                        # No tool of the stack calls home.
                        "RUNTIME__DLTHUB_TELEMETRY": "false",
                        # A source's own temporary files go to disk beside
                        # dlt's and count the same. DuckDB reads no TMPDIR: a
                        # source points its temp_directory here itself.
                        "TMPDIR": str(package_work / "tmp"),
                    },
                    timeout_seconds=package_settings.timeout_minutes * 60,
                    watch=ScratchWatch(work_fd, package_fd, floor, ceiling),
                    secrets=package_secrets(package_settings),
                )
            finally:
                os.close(package_fd)
                # After a failed cleanup something may still write there. It
                # is left to the one removal of the load's folder, which says
                # so if it cannot.
                with contextlib.suppress(DescendantsSurvived):
                    refuse_after_failure()
                    remove_scratch(work, work_fd, [package])
            refuse_moved(work, work_fd)
            for report in read_reports(result):
                if not before_load_named(report, package_settings):
                    raise ArtifactError(
                        "resource report counts columns its pipeline.yml does not name"
                    )
                detail: dict[str, object] = {
                    "original_file_path": (
                        f"records/{report.name}.yml"
                        if package == "records"
                        else source_path
                    ),
                    "extract_ms": report.extract_ms,
                    "normalize_ms": report.normalize_ms,
                    "load_ms": report.load_ms,
                    "tables": report.tables,
                    "answered": report.answered,
                    "nothing_new": report.nothing_new,
                }
                if report.before_load:
                    detail["before_load"] = report.before_load
                step = f"{package}.{report.name}"
                if package_settings.frozen and warn_if_frozen_loads(
                    context, package, step, report.tables
                ):
                    detail["frozen_source_loaded"] = True
                context.record_step(
                    step,
                    "dlt_resource",
                    started_at=datetime.fromisoformat(report.started_at),
                    wall_ms=report.wall_ms,
                    status="passed",
                    rows=report.rows,
                    detail=detail,
                )
        if fed:
            ensure_feed_tables(context, fed, (work, work_fd), floor, pinned)


def ensure_feed_tables(
    context: JobContext,
    apps: Sequence[str],
    folder: tuple[Path, int],
    floor: int,
    pinned: int | None,
) -> None:
    """A table for every declared feed, empty until the feeds job loads it, so a
    model on a feed builds before the app has answered once. Asks no app anything.

    What goes wrong while they are made stops neither the next app nor the run: the
    tables that were there still are, and the build says so where one it reads is not.
    What the warehouse refuses stops the run, for a build could then read tables that
    are not this app's."""
    context.warehouse.refuse_unsafe_build_file()
    started, tick = datetime.now(UTC), time.monotonic()
    try:
        result = run_load_child(
            context,
            FEED_TABLES_STEP,
            folder,
            ["--feed-tables", *apps],
            floor=floor,
            ceiling=scratch_ceiling(folder[1], floor, pinned),
        )
    except (StepFailed, StepRefusal, TimeoutError) as error:
        # Its own step says how it ended.
        failed = dict.fromkeys(apps, f"feeds.tables_failed: {type(error).__name__}")
    else:
        made = fields(read_json(result), {"failed": dict, "refused": list})
        if made["refused"]:
            said = str(made["refused"][0])
            # The child ended well, and the run stops here: this step says so.
            record_feed_tables(context, FEED_TABLES_STEP, started, tick, said)
            raise PipelineError(said)
        failed = made["failed"]
    for app in apps:
        if app in failed:
            said = str(failed[app])
            print(
                f"mbr: the tables of the feeds of {app} could not be made ready, and "
                f"the run goes on without: {said}",
                file=sys.stderr,
            )
            step = f"{FEED_TABLES_STEP}.{app}"
            record_feed_tables(context, step, started, tick, said)


def record_feed_tables(
    context: JobContext, step: str, started: datetime, tick: float, said: str
) -> None:
    """A failed step. One named after an app says that the run went on: whoever asks
    where a run stopped passes over it, and over the child's own beside it."""
    context.record_step(
        step,
        "ops",
        started_at=started,
        wall_ms=round((time.monotonic() - tick) * 1000),
        status="failed",
        detail={
            "error": "feeds.tables_failed",
            "said": said,
        },
    )


def run_load_child(
    context: JobContext,
    name: str,
    folder: tuple[Path, int],
    arguments: Sequence[str],
    *,
    floor: int,
    ceiling: int,
) -> Path:
    """This module's child for an app's feeds, in a folder of its own that goes with
    it; the file it wrote its result to."""
    work, work_fd = folder
    result = work / f"{name}.json"
    refuse_moved(work, work_fd)
    child_work = work / name
    child_fd = shared_folder(work_fd, name)
    try:
        os.close(shared_folder(child_fd, "tmp"))
        context.run_watched_step(
            name,
            "dlt_pipeline",
            [
                sys.executable,
                "-m",
                MODULE,
                "--child",
                name,
                "--project-root",
                str(context.project.root),
                "--result",
                str(result),
                *arguments,
            ],
            env={
                "DLT_DATA_DIR": str(child_work / "dlt"),
                "RUNTIME__DLTHUB_TELEMETRY": "false",
                "TMPDIR": str(child_work / "tmp"),
            },
            timeout_seconds=FEED_LOAD_SECONDS,
            watch=ScratchWatch(work_fd, child_fd, floor, ceiling),
        )
    finally:
        os.close(child_fd)
        with contextlib.suppress(DescendantsSurvived):
            refuse_after_failure()
            remove_scratch(work, work_fd, [name])
    refuse_moved(work, work_fd)
    return result


def named_packages(sources: object, packages: list[str]) -> list[str]:
    """The packages a load was asked for by name, in the order it loads them."""
    asked = sources if isinstance(sources, list) else []
    unknown = [source for source in asked if source not in packages]
    if asked and not unknown:
        return [package for package in packages if package in asked]
    found = f"no source {unknown[0]!r}" if unknown else "not a list of sources"
    raise RefusalError(
        [
            Refusal(
                codes.LOAD_SOURCES_INVALID,
                "args.sources",
                found[:256],
                "sources lists packages of the project's pipelines/, at least one.",
                f"Name any of: {', '.join(packages)}. Without sources, load loads all."
                if packages
                else "The project has no source yet: add one in pipelines/.",
            )
        ],
        f"{codes.LOAD_SOURCES_INVALID}: {found}",
    )


def warn_if_frozen_loads(
    context: JobContext, package: str, step: str, tables: Mapping[str, int]
) -> bool:
    """Whether a resource of a source that says it is frozen brought rows again,
    which the run's log then says: a page counts its inputs as never behind, so a
    source that still loads must not carry the mark. Its first rows are the copy."""
    if not any(tables.values()):
        return False
    before = context.connection.execute(
        "select 1 from run_step s join run r on r.id = s.run_id "
        "where s.kind = 'dlt_resource' and s.name = %s and s.status = 'passed' "
        "and r.trigger <> 'bench' and exists (select 1 from jsonb_each("
        "case when jsonb_typeof(s.detail->'tables') = 'object' "
        "then s.detail->'tables' else '{}'::jsonb end) as t(name, rows) "
        "where t.rows > '0'::jsonb) limit 1",
        (step,),
    ).fetchone()
    if before is None:
        return False
    print(
        f"mbr: pipelines.frozen_source_loaded: {step} brought new rows, and "
        f"{PIPELINES_FOLDER}/{package}/{PIPELINE_SETTINGS} says it is frozen. "
        "Remove frozen if the source still loads.",
        file=sys.stderr,
    )
    return True


def read_record_versions(
    connection: Connection, names: Collection[str]
) -> dict[str, int]:
    """Each type's saved-records version (record_publish_change) as of now."""
    return dict(
        connection.execute(
            "select type, version from record_publish_change where type = any(%s)",
            (list(names),),
        ).fetchall()
    )


# The load step that makes the feeds' tables. No app takes the name (CORE_NAMES), and
# no pipeline of a project with a feed.
FEED_TABLES_STEP = "feed_tables"
# How long rows already read may take to load, while no build can start.
FEED_LOAD_SECONDS = 1800
VERSIONS_DETAIL = "record_versions"
RECORDS_READ_STEP = "records_read"
# The versions this run's records load read, now served: no records_refresh is
# asked for them. A run whose publish failed marks nothing, so its saves wait for
# the next good chain.
MARK_SERVED = """
update record_publish_change change set
  served_version = greatest(change.served_version, loaded.version::bigint),
  requested_version = greatest(change.requested_version, loaded.version::bigint)
from run_step s, jsonb_each_text(s.detail->'record_versions') as loaded(type, version)
where s.run_id = %s and s.kind = 'dlt_pipeline' and s.name = 'records_read'
  and s.status = 'passed' and change.type = loaded.type
"""


def mark_records_served(context: JobContext) -> None:
    """Called once the run's publish passed."""
    context.connection.execute(MARK_SERVED, (context.run_id,))


# Recorded before a load's first source starts, so a load that failed, was
# killed or could not record a step is still known to have begun.
LOAD_STARTED = "load_started"
# The sources a load was asked for by name, before anything could refuse them.
LOAD_ASKED = "load_asked"
# In LOAD_STARTED's detail: true for a load of the sources it names and no other.
PART = "part"
# A records_refresh run's load of some record types. It is no full load, so the
# chain's skip_load never builds from it alone.
RECORDS_LOAD_STARTED = "records_load_started"
# The latest load: whether its run passed or went on to build, where a run that
# stopped once dbt had said what it would build counts too, and the sources
# whose last step in it passed. A run that did neither was stopped by something,
# and what it left in the warehouse is unknown. So is what a later load left
# that did not record its start: one by an older core, or a project's own job.
# A load of some sources (PART) after it counts for those alone: each is as
# whole as the newest of them left it, which is whole only if that run passed.
LAST_LOAD = """
with latest as (
  select s.id, s.run_id, s.name, r.status = 'passed' or exists (
      select 1 from run_step b
      where b.run_id = r.id and b.kind = 'dbt_build'
        and b.name in ('dbt select', 'dbt build')
    ) as complete
  from run_step s join run r on r.id = s.run_id
  where s.kind = 'ops' and s.name = %s and r.trigger <> 'bench'
    and s.detail->'part' is distinct from 'true'::jsonb
  order by s.id desc limit 1
), part as (
  select s.id, s.run_id, r.status = 'passed' as whole, s.detail->'sources' as sources
  from latest join run_step s on s.id > latest.id and s.name = latest.name
    join run r on r.id = s.run_id
  where s.kind = 'ops' and r.trigger <> 'bench' and s.detail->'part' = 'true'::jsonb
), newest as (
  select distinct on (named.source) named.source, part.whole
  from part cross join jsonb_array_elements_text(part.sources) as named(source)
  order by named.source, part.id desc
)
select latest.run_id::text, latest.complete, array(
    select ended.name from (
      select distinct on (s.name) s.name, s.status from run_step s
      where s.run_id = latest.run_id and s.kind = 'dlt_pipeline' and s.id > latest.id
      order by s.name, s.id desc
    ) ended where ended.status = 'passed'
      and ended.name not in (select source from newest)
    union all select source from newest where whole
  ), exists (
    select 1 from run_step s join run r on r.id = s.run_id
    where s.kind = 'dlt_pipeline' and s.id > latest.id
      and s.run_id <> latest.run_id and r.trigger <> 'bench'
      and s.run_id not in (select run_id from part)
      -- A records_refresh replaces whole record tables. Once its records step
      -- passed, the rows it left are as complete as the full load's, whatever
      -- its build did after. A step is recorded once its child ends, so a run
      -- killed during the load has none, and counts as a load that stopped:
      -- no step is null, never 'passed', and the row stays in.
      -- A feeds run leaves whole tables whatever becomes of it: each one is
      -- replaced or merged in one transaction, from rows checked before.
      and r.job <> 'feeds'
      and not (r.job = 'records_refresh' and (
        select p.status from run_step p where p.run_id = r.id
          and p.kind = 'dlt_pipeline' and p.name = 'records'
        order by p.id desc limit 1) is not distinct from 'passed')
  ), array(select source from newest where not whole order by source)
from latest
"""


SKIP_LOAD_FIELD = "args.skip_load"
SKIP_LOAD_SUGGESTION = "Run the chain without skip_load, so it loads the sources first."


def refuse_unless_complete(
    context: JobContext,
    *,
    field: str = SKIP_LOAD_FIELD,
    suggestion: str = SKIP_LOAD_SUGGESTION,
) -> None:
    """Refuses to build from the rows already loaded unless the last load got
    to its end and loaded every source the project has now. A load that failed
    or was killed may have replaced one table and emptied the next."""
    root = context.project.root
    sources = find_packages(root / PIPELINES_FOLDER)
    if published_types(root):
        sources.append("records")
    if not sources:
        return
    row = context.connection.execute(LAST_LOAD, (LOAD_STARTED,)).fetchone()
    run_id, complete, loaded, followed, broken = row or (None, False, [], False, [])
    missing = [source for source in sources if source not in loaded]
    if complete and not missing and not followed:
        return
    if run_id is None:
        found = "no load is on record"
    elif followed:
        found = f"a load after run {run_id} did not record its start"
    elif broken := [source for source in missing if source in broken]:
        found = f"the last load of {', '.join(broken)} did not pass"
    elif missing:
        found = f"run {run_id} did not load {', '.join(missing)}"
    else:
        found = f"run {run_id} stopped before its build"
    raise RefusalError(
        [
            Refusal(
                codes.CHAIN_LOAD_INCOMPLETE,
                field,
                found[:256],
                "The last load of all sources must have passed or gone on to build, "
                "and the newest load of each source must have passed.",
                suggestion,
            )
        ],
        f"{codes.CHAIN_LOAD_INCOMPLETE}: {found}",
    )


def scratch_root() -> Path | None:
    """The folder LOAD_SCRATCH_URI names, made if missing; None when unset.

    On the stack its parent, the build volume's top folder, belongs to the
    child's uid, which can therefore rename it and put another folder or a
    link in its place. So it counts only while the worker owns it."""
    uri = os.environ.get(SCRATCH_URI)
    if not uri:
        return None
    if not uri.startswith("file:///"):
        raise PipelineError(f"{SCRATCH_URI} must be a local file URI")
    path = Path.from_uri(uri)
    if path.is_symlink():
        raise PipelineError(f"{SCRATCH_URI} must not be a symlink")
    created = False
    with contextlib.suppress(FileExistsError):
        path.mkdir()
        created = True
    path = path.parent.resolve() / path.name
    with scratch_directory(path) as descriptor:
        if is_worker():
            if not created:
                refuse_another_folder(descriptor)
            os.fchmod(descriptor, SCRATCH_ROOT_MODE)
    return path


def refuse_another_folder(descriptor: int) -> None:
    """A child can rename another of the worker's folders, such as a build's
    private evidence, into the scratch root's place. Changing its mode would
    open it, so a private folder or one holding other things is refused."""
    private = not stat.S_IMODE(os.fstat(descriptor).st_mode) & 0o077
    names = os.listdir(descriptor)
    known = (SCRATCH_PREFIX, FEEDS_PREFIX, FEED_STATE_FOLDER)
    if private or any(not name.startswith(known) for name in names):
        raise PipelineError(
            f"{SCRATCH_URI} names a folder that is not a load's scratch root; "
            "point it at a folder of its own, after checking what is in this one"
        )


@contextlib.contextmanager
def scratch_directory(path: Path) -> Iterator[int]:
    """The scratch root, opened without following a link, owned by this user."""
    try:
        descriptor = os.open(path, DIRECTORY_FLAGS)
    except OSError as error:
        raise PipelineError(f"{SCRATCH_URI} must be a folder, not a link") from error
    try:
        if os.fstat(descriptor).st_uid != os.geteuid():
            raise PipelineError(
                f"{SCRATCH_URI} names a folder the runner does not own; remove "
                "it and rerun, after finding what made it"
            )
        yield descriptor
    finally:
        os.close(descriptor)


def shared_folder(parent: int, name: str) -> int:
    """Makes a folder the child's uid writes in, under an open folder."""
    os.mkdir(name, dir_fd=parent)
    descriptor = os.open(name, DIRECTORY_FLAGS, dir_fd=parent)
    if is_worker():
        os.fchmod(descriptor, PACKAGE_FOLDER_MODE)
    return descriptor


@contextlib.contextmanager
def load_folder(
    root: Path | None, prefix: str = SCRATCH_PREFIX
) -> Iterator[tuple[Path, int]]:
    """This load's own folder and a descriptor of it. The worker makes,
    measures and removes through descriptors, so a child that moves a folder
    above cannot turn those onto another one."""
    with ExitStack() as stack:
        if root is None:
            parent = Path(tempfile.gettempdir()).resolve()
            parent_fd = os.open(parent, DIRECTORY_FLAGS)
            stack.callback(os.close, parent_fd)
        else:
            parent = root
            parent_fd = stack.enter_context(scratch_directory(root))
        name = f"{prefix}{token_hex(8)}"
        os.mkdir(name, 0o700, dir_fd=parent_fd)
        # A removal that fails, as under a source that still writes, is raised.
        stack.callback(shutil.rmtree, name, dir_fd=parent_fd)
        work_fd = os.open(name, DIRECTORY_FLAGS, dir_fd=parent_fd)
        stack.callback(os.close, work_fd)
        if is_worker():
            os.fchmod(work_fd, LOAD_FOLDER_MODE)
        yield parent / name, work_fd


def refuse_moved(path: Path, descriptor: int) -> None:
    """Stops the load once path, walked without following a link, no longer
    names the folder the worker holds open."""
    with contextlib.suppress(ArtifactError), open_directory(path) as current:
        if os.path.samestat(os.fstat(current), os.fstat(descriptor)):
            return
    raise PipelineError(
        "the load's scratch folder was moved while a pipeline ran; check the "
        f"pipeline's code, remove the folder {SCRATCH_URI} names and rerun"
    )


def pinned_ceiling() -> int | None:
    """The operator's ceiling; None when it follows the disk."""
    setting = byte_setting(SCRATCH_CEILING, -1)
    return setting if setting >= 0 else None


def scratch_ceiling(work: int, floor: int, pinned: int | None) -> int:
    """The most one package's files may take: the operator's setting, or half
    the free disk above the floor under the load's folder (SCRATCH_CEILING_RULE).
    """
    if pinned is not None:
        return pinned
    return max(MIN_SCRATCH_CEILING_BYTES, (free_bytes(work) - floor) // 2)


def byte_setting(name: str, default: int) -> int:
    try:
        return read_byte_setting(name, default)
    except ByteSettingError as error:
        raise PipelineError(str(error)) from error


def remove_stale_scratch(root: Path, prefix: str = SCRATCH_PREFIX) -> None:
    """Removes what an earlier load left when it was killed mid-run."""
    with scratch_directory(root) as descriptor:
        stale = [
            name
            for name in os.listdir(descriptor)
            if name.startswith(prefix)
            and stat.S_ISDIR(
                os.stat(name, dir_fd=descriptor, follow_symlinks=False).st_mode
            )
        ]
        remove_scratch(root, descriptor, stale)


def remove_scratch(parent: Path, descriptor: int, names: Sequence[str]) -> None:
    """Removes folders under an open one, never following a link. A folder the
    source made with tempfile is its own uid's and mode 0700, which the worker
    cannot enter, so on the stack the child's uid removes first, by path,
    running no project code and able to delete nothing a child could not. The
    worker then removes what is left through the descriptor."""
    if not names:
        return
    if is_worker():
        remove_as_child([str(parent / name) for name in names])
    for name in names:
        shutil.rmtree(name, ignore_errors=True, dir_fd=descriptor)


def used_bytes(folder: int) -> int:
    """The disk the files under an open folder take, without following links."""
    total = 0
    # A folder removed while measured ends the walk; the next poll measures.
    with contextlib.suppress(OSError):
        for _, directories, files, current in os.fwalk(".", dir_fd=folder):
            for name in (*directories, *files):
                with contextlib.suppress(OSError):
                    info = os.stat(name, dir_fd=current, follow_symlinks=False)
                    total += info.st_blocks * 512
    return total


@dataclass
class ScratchWatch:
    """Polled by run_step while a package loads: stops it once dlt's files
    pass the ceiling, or the disk under them falls below the floor."""

    work: int  # descriptors of the load's folder and the package's
    package_work: int
    floor: int
    ceiling: int
    clock: Callable[[], float] = time.monotonic
    checked: float = float("-inf")

    def __call__(self) -> None:
        now = self.clock()
        if now - self.checked < WATCH_INTERVAL_SECONDS:
            return
        self.checked = now
        used = used_bytes(self.package_work)
        if used > self.ceiling:
            raise StepRefusal(
                codes.LOAD_SCRATCH_CEILING,
                field=SCRATCH_CEILING,
                value=used,
                rule=f"A pipeline's working files take at most {self.ceiling} "
                f"bytes: {SCRATCH_CEILING} when set, else {SCRATCH_CEILING_RULE}",
                suggestion="Load less at once: an incremental cursor, a smaller "
                "first window or fewer columns (pipeline.yml drop). Or free disk "
                f"on the host; an operator can set {SCRATCH_CEILING} "
                "(deploy/vm.md).",
            )
        refuse_if_below(self.work, self.floor)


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
        "before_load": dict,
        "answered": bool,
        "nothing_new": bool,
    }
    for value in document["resources"]:
        report = fields(value, shape)
        if (
            set(report) != set(shape)
            or any(type(count) is not int for count in report["tables"].values())
            or not valid_before_load(report["before_load"])
        ):
            raise ArtifactError("resource report has an invalid shape")
        reports.append(ResourceReport(**report))
    return reports


def valid_before_load(value: dict[str, object]) -> bool:
    return set(value) <= {"drop", "pseudonymize"} and all(
        isinstance(counts, dict)
        and all(
            isinstance(column, str) and type(count) is int
            for column, count in counts.items()
        )
        for counts in value.values()
    )


def package_secrets(settings: PipelineSettings) -> tuple[str, ...]:
    """The secrets a package's child receives: the pseudonymize key, only
    when its pipeline.yml pseudonymizes a column."""
    return (PSEUDONYMIZE_KEY,) if settings.pseudonymizes else ()


def before_load_named(report: ResourceReport, settings: PipelineSettings) -> bool:
    """The child counts only the columns the package's pipeline.yml names."""
    columns = settings.resources.get(report.name)
    named = {
        "drop": set(columns.drop) if columns else set(),
        "pseudonymize": set(columns.pseudonymize) if columns else set(),
    }
    return all(
        set(counts) <= named[kind]
        for kind, counts in report.before_load.items()
        if isinstance(counts, dict)
    )


def configure_dlt(settings: PipelineSettings) -> None:
    """Sets the core's dlt settings and the package's own, before dlt reads
    its configuration. Environment variables are dlt's first provider."""
    os.environ.update(CORE_DLT_SETTINGS)
    package = {
        "DATA_WRITER__BUFFER_MAX_ITEMS": settings.buffer_max_items,
        "DATA_WRITER__FILE_MAX_BYTES": settings.file_max_bytes,
        "EXTRACT__WORKERS": settings.extract_workers,
    }
    os.environ.update({k: str(v) for k, v in package.items() if v is not None})


def load_in_child(
    package: str,
    project_root: Path,
    result: Path,
    records_input: Path | None = None,
    record_types: Collection[str] = (),
) -> None:
    # A records load names the types it loads; one that names none would load
    # an empty source, so it is refused before anything starts.
    if records_input is not None and not record_types:
        raise ValueError("records child: name each type to load with --records-type")
    settings = (
        PipelineSettings()
        if records_input is not None
        else load_pipeline_settings(project_root, package)
    )
    configure_dlt(settings)
    # Derived and out of the environment before any project code runs; the
    # value stays readable in /proc/self/environ, as the source's own
    # credentials do.
    key = settings_key(settings, os.environ.get("PIPELINES_PSEUDONYMIZE_KEY"))
    os.environ.pop(PSEUDONYMIZE_KEY, None)
    if records_input is not None:
        # The parent names the types it read; a records_refresh run names one.
        data = record_source(
            records_input,
            {
                name: fields
                for name, fields in published_types(project_root).items()
                if name in record_types
            },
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
    declared = tables_declared(data)
    pages = watch_pages(data)
    maps = apply_column_maps(data, settings, key)
    warehouse = load_warehouse(load_project(project_root).stack.warehouse)
    in_lake = settings.store == LAKE_STORE
    warehouse.refuse_moved_raw(f"raw_{package}", in_lake=in_lake)
    destination = (
        warehouse.dlt_lake_destination if in_lake else warehouse.dlt_destination
    )
    pipeline = dlt.pipeline(
        pipeline_name=package,
        destination=destination(),
        dataset_name=f"raw_{package}",
    )
    # A run-level format overrides the record resource's preferred writer in
    # the pinned dlt, which keeps a record type's declared columns without a row
    # on every warehouse.
    loader_file_format = (
        warehouse.dlt_loader_file_format if records_input is None else None
    )
    values = apply_plain_values(data, loader_file_format)
    steps = run_steps(pipeline, destination, data, loader_file_format)
    steps.loaded.raise_on_failed_jobs()
    reports = [
        replace(report, before_load=maps[report.name].counts.as_detail())
        if report.name in maps
        else report
        for report in report_resources(pipeline, data, steps)
    ]
    named = tables_named(data, declared, pages)
    tables = pipeline.default_schema.tables
    reports = [
        replace(
            report,
            answered=values[report.name].answered,
            nothing_new=(watched := pages.get(report.name)) is not None
            and watched.nothing_new
            and page_vouches(report, named, tables),
        )
        for report in reports
    ]
    result.write_text(json.dumps({"resources": [asdict(r) for r in reports]}))


def page_vouches(
    report: ResourceReport,
    named: Mapping[str, set[str] | None],
    tables: Mapping[str, TTableSchema],
) -> bool:
    """Whether an empty page can mean that the rows of the resource's table still
    stand: it has one root table, which the page did not empty, and no other resource
    of the source writes to its tables, or may do so."""
    roots = [tables[table] for table in report.tables if "parent" not in tables[table]]
    return (
        len(roots) == 1
        and roots[0].get("write_disposition") != "replace"
        and not any(
            written is None or written & report.tables.keys()
            for name, written in named.items()
            if name != report.name
        )
    )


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


@dataclass(frozen=True)
class RunSteps:
    started: datetime
    extracted: ExtractInfo
    normalized: NormalizeInfo | None
    loaded: LoadInfo


def run_steps(
    pipeline: dlt.Pipeline,
    destination: Callable[[int], Any],
    data: DltSource,
    loader_file_format: Any,
) -> RunSteps:
    """pipeline.run's steps one by one, so the warehouse is opened for the load
    step knowing the peak memory this process reached in extract and normalize:
    a Parquet footer pyarrow decoded there can hold gigabytes that a DuckDB in
    the same process must leave room for. DLT_DATA_DIR starts empty, so there
    is no pending package for run to finish first."""
    started = datetime.now(UTC)
    if pipeline.config.restore_from_destination and not pipeline.dev_mode:
        pipeline.sync_destination()
    extracted = pipeline.extract(data, loader_file_format=loader_file_format)
    normalized = pipeline.normalize()
    loaded = pipeline.load(destination(peak_memory_bytes()))
    return RunSteps(started, extracted, normalized, loaded)


def peak_memory_bytes() -> int:
    """The peak resident memory of this process so far, which getrusage gives
    in KiB on Linux and in bytes on macOS."""
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak if sys.platform == "darwin" else peak * 1024


def report_resources(
    pipeline: dlt.Pipeline, data: DltSource, steps: RunSteps
) -> list[ResourceReport]:
    schema = pipeline.default_schema
    tables_of: dict[str | None, list[str]] = {}
    root_tables_of: dict[str | None, list[str]] = {}
    for table_name in schema.data_table_names():
        resource = get_root_table(schema.tables, table_name).get("resource")
        tables_of.setdefault(resource, []).append(table_name)
        if "parent" not in schema.tables[table_name]:
            root_tables_of.setdefault(resource, []).append(table_name)
    normalized = steps.normalized
    # No normalize step ran when nothing was extracted.
    row_counts = normalized.row_counts if normalized else {}
    extracted = metrics_of(steps.extracted)
    normalizing = metrics_of(normalized)
    loading = metrics_of(steps.loaded)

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
            else steps.started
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
    parser.add_argument("--records-type", action="append", default=[])
    parser.add_argument("--feeds-input", type=Path)
    parser.add_argument("--feed-tables", nargs="+", metavar="APP")
    arguments = parser.parse_args(argv)
    if arguments.feeds_input is not None or arguments.feed_tables is not None:
        from metrics_book_runner import feed_load

        raise SystemExit(
            feed_load.child(
                arguments.project_root,
                arguments.result,
                arguments.feeds_input,
                arguments.feed_tables or (),
            )
        )
    try:
        load_in_child(
            arguments.child,
            arguments.project_root,
            arguments.result,
            arguments.records_input,
            arguments.records_type,
        )
    except Exception as error:
        refusal = refusal_in(error)
        if refusal is None:
            raise
        print(refusal.json(), file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
