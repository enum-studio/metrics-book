"""feeds: reads every declared feed of the project's apps and loads it.

Hourly where an app declares a feed, in a worker of its own (`mbr feeds-worker`),
and never part of the chain. The run holds the feeds lane's lock, so two never
overlap, and no build waits for an app: only the load of rows already read takes the
build lock, one app at a time (docs/decisions/runner.md, app feeds).

An app that fails keeps its last good tables and stops no other app; the run then
ends failed, so somebody sees it. Every line and step names an app, a feed, counts,
a rule and columns: never an answer, a value, an `after` or the credential.
"""

import json
import os
import shutil
import stat
import sys
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from metrics_book.output.codes import APPS_FEED_TYPE_CHANGED
from metrics_book.project.app_files import AppFile
from metrics_book.project.app_origins import project_origins
from metrics_book_runner import records
from metrics_book_runner.artifacts import (
    DIRECTORY_FLAGS,
    ArtifactError,
    fields,
    read_json,
)
from metrics_book_runner.context import JobContext, LockLost, StepFailed
from metrics_book_runner.disk_floor import (
    BUILD_DISK_FLOOR,
    DEFAULT_BUILD_DISK_FLOOR_BYTES,
    refuse_if_below,
)
from metrics_book_runner.feed_fetch import reading
from metrics_book_runner.feed_load import INPUT
from metrics_book_runner.feed_read import (
    Budget,
    Feed,
    FeedError,
    Fetched,
    State,
    apps_with_feeds,
    feeds_of,
    fetch,
    goes_on,
    token_name,
    undeclared_said,
)
from metrics_book_runner.jobs.load import (
    FEED_STATE_FOLDER,
    FEEDS_PREFIX,
    PipelineError,
    ResourceReport,
    byte_setting,
    load_folder,
    pinned_ceiling,
    read_reports,
    refuse_moved,
    remove_stale_scratch,
    run_load_child,
    scratch_ceiling,
    scratch_directory,
    scratch_root,
)
from metrics_book_runner.lock import build_lock, holds_run_locks
from metrics_book_runner.refusals import StepRefusal

# A chain can take its time, and the rows are read already: waiting costs nobody
# anything but the next feeds run.
BUILD_LOCK_WAIT_SECONDS = 3600.0


class FeedsFailed(Exception):  # noqa: N818 - matches StepFailed
    pass


class AppPaused(Exception):  # noqa: N818 - no failure: the app is left out
    pass


@dataclass
class Run:
    context: JobContext
    folder: tuple[Path, int]
    states: int | None  # the open folder of our notes
    floor: int
    failed: list[str] = field(default_factory=list)

    def fail(
        self, feed: Feed, started: datetime, tick: float, error: Exception
    ) -> None:
        """Says and records why a feed was not loaded, in words that are ours."""
        detail: dict[str, object] = {"original_file_path": f"apps/{feed.app}.yml"}
        if isinstance(error, FeedError):
            said = str(error)
            detail |= {"error": error.code, **error.detail}
        elif isinstance(error, StepRefusal):
            said = str(error)
            detail |= {"error": error.code, "refusal": asdict(error.refused)}
        else:
            said = f"feeds.failed: {type(error).__name__}"
            detail |= {"error": "feeds.failed", "cause": type(error).__name__}
        self.failed.append(feed.step)
        print(f"mbr: {feed.step}: {said}", file=sys.stderr)
        self.record(feed.step, started, tick, "failed", detail)

    def miss(self, app: str) -> None:
        """After the steps of its feeds, one for the app as for a pipeline whose load
        failed: the Pipelines screen reads how an app stands from it. A load that
        failed has left that step itself."""
        last = self.context.connection.execute(
            "select status from run_step where run_id = %s and name = %s "
            "and kind = 'dlt_pipeline' order by id desc limit 1",
            (self.context.run_id, app),
        ).fetchone()
        if last == ("failed",):
            return
        self.record(
            app,
            datetime.now(UTC),
            time.monotonic(),
            "failed",
            {
                "original_file_path": f"apps/{app}.yml",
                "error": "feeds.not_loaded",
                "feeds": sorted(
                    {step for step in self.failed if step.startswith(f"{app}.")}
                ),
            },
            kind="dlt_pipeline",
        )

    def record(
        self,
        name: str,
        started: datetime,
        tick: float,
        status: str,
        detail: Mapping[str, object],
        rows: int | None = None,
        kind: str = "dlt_resource",
    ) -> None:
        """A step of the reading, which holds the feeds lane and no build lock."""
        connection, run_id = self.context.connection, self.context.run_id
        if connection.broken or not holds_run_locks(connection, run_id, fetching=True):
            raise LockLost(name)
        records.insert_step(
            connection,
            run_id=run_id,
            name=name,
            kind=kind,
            started_at=started,
            wall_ms=round((time.monotonic() - tick) * 1000),
            status=status,
            rows=rows,
            detail=detail,
        )


def run(context: JobContext) -> None:
    apps = apps_with_feeds(context.project.root)
    if not apps:
        return
    origins = project_origins(context.project.root, apps, os.environ)
    scratch = scratch_root()
    floor = byte_setting(BUILD_DISK_FLOOR, DEFAULT_BUILD_DISK_FLOOR_BYTES)
    if scratch is not None:
        # The feeds lane's lock is held, so no other run is using these. The child
        # that removes them needs the build lane, so a build that runs keeps them.
        with build_lock(context.connection, 0) as held:
            if held:
                remove_stale_scratch(scratch, FEEDS_PREFIX)
    with (
        state_folder(scratch) as states,
        load_folder(scratch, FEEDS_PREFIX) as folder,
    ):
        current = Run(context, folder, states, floor)
        for app in apps:
            deployed = origins[app.name]
            if deployed.local:
                print(
                    f"mbr: {app.name}: feeds skipped: {deployed.origin} is an address "
                    "of one machine, and a feed is read over https from a public host",
                    file=sys.stderr,
                )
                continue
            before = len(current.failed)
            try:
                stop_if_paused(context, app.name)
                run_app(current, app, deployed.origin)
                if len(current.failed) > before:
                    current.miss(app.name)
            except AppPaused:
                print(
                    f"mbr: {app.name}: feeds skipped: the app is paused; "
                    "the last good tables stay",
                    file=sys.stderr,
                )
    if current.failed:
        raise FeedsFailed(
            f"not loaded: {', '.join(current.failed)}; the last good tables stay"
        )


def stop_if_paused(context: JobContext, app: str) -> None:
    """Asked before the app, before each page and before the load: a person can pause
    it at any of them, and then nothing more is called or loaded."""
    if records.is_paused(context.connection, app):
        raise AppPaused(app)


@contextmanager
def state_folder(scratch: Path | None) -> Iterator[int | None]:
    """The worker's own folder of notes, open, so nothing a step moves or links
    above it turns a write onto another file. None on a machine without scratch."""
    if scratch is None:
        yield None
        return
    with scratch_directory(scratch) as root:
        if FEED_STATE_FOLDER not in os.listdir(root):
            os.mkdir(FEED_STATE_FOLDER, 0o700, dir_fd=root)
        folder = os.open(FEED_STATE_FOLDER, DIRECTORY_FLAGS, dir_fd=root)
        try:
            if os.fstat(folder).st_uid != os.geteuid():
                raise PipelineError(
                    f"{FEED_STATE_FOLDER} in the scratch folder is not the runner's; "
                    "remove it and rerun, after finding what made it"
                )
            os.fchmod(folder, 0o700)
            yield folder
        finally:
            os.close(folder)


def run_app(current: Run, app: AppFile, origin: str) -> None:
    feeds = feeds_of(app)
    name = token_name(app.name)
    credential = os.environ.get(name)
    if not credential:
        now, tick = datetime.now(UTC), time.monotonic()
        missing = FeedError(
            "feeds.secret_missing",
            f"{name} has no value; a person sets it with mb secrets set {name}",
            secret=name,
        )
        for feed in feeds:
            current.fail(feed, now, tick, missing)
        return
    budget = Budget()
    lost = read_and_load(current, feeds, origin, credential, budget, whole=False)
    if lost:
        # The warehouse is not where our note of the last load says it is, as after
        # a restore. The whole table puts that right now, not an hour from now.
        again = [feed for feed in feeds if feed.name in lost]
        read_and_load(current, again, origin, credential, budget, whole=True)


def read_and_load(
    current: Run,
    feeds: Sequence[Feed],
    origin: str,
    credential: str,
    budget: Budget,
    *,
    whole: bool,
) -> frozenset[str]:
    """Reads the feeds, then loads those that were read whole and right. The names of
    the feeds that must be read again from the start."""
    app = feeds[0].app
    work, work_fd = current.folder
    # The worker's own: the load child reads it, and no step can write there.
    folder = work / f"{app}_read"
    os.mkdir(folder.name, 0o750, dir_fd=work_fd)

    def before_page() -> None:
        refuse_moved(work, work_fd)
        refuse_if_below(work_fd, current.floor)
        stop_if_paused(current.context, app)

    try:
        fetched: list[Fetched] = []
        for feed in feeds:
            started, tick = datetime.now(UTC), time.monotonic()
            digest = feed.digest(origin)
            base = None if whole else read_state(current.states, feed)
            if not goes_on(feed, base, digest, started):
                base = None
            try:
                with reading(origin, feed.path, credential) as reader:
                    found = fetch(
                        feed,
                        origin,
                        reader,
                        base,
                        folder / f"{feed.name}.sqlite",
                        budget,
                        before_page=before_page,
                    )
                # Only once the process that fetched it is gone.
                fetched.append(found)
            except AppPaused:
                raise
            except Exception as error:
                current.fail(feed, started, tick, error)
        if not fetched:
            return frozenset()
        write_input(folder, app, fetched)
        started, tick = datetime.now(UTC), time.monotonic()
        try:
            reports, lost, changed = load(current, app, folder)
            refused = {
                each.feed.name: type_changed(each.feed, changed[each.feed.name])
                for each in fetched
                if each.feed.name in changed
            }
        except AppPaused:
            raise
        except Exception as error:
            failure = (
                FeedError(
                    "feeds.load_failed",
                    f"the load failed; its step {app} says why",
                )
                if isinstance(error, StepFailed)
                else error
            )
            for each in fetched:
                current.fail(each.feed, started, tick, failure)
            return frozenset()
        for each in fetched:
            if (refusal := refused.get(each.feed.name)) is not None:
                current.fail(each.feed, started, tick, refusal)
            elif each.feed.name not in lost:
                write_state(current.states, each)
                say(each, reports[each.feed.name])
        return lost
    finally:
        shutil.rmtree(folder.name, dir_fd=work_fd)


def load(
    current: Run, app: str, folder: Path
) -> tuple[dict[str, ResourceReport], frozenset[str], dict[str, object]]:
    """Loads what was read, under the build lock, and records a step for each feed."""
    # The supervisor's check, which a test host replaces.
    from metrics_book_runner import cli

    context = current.context
    with build_lock(context.connection, BUILD_LOCK_WAIT_SECONDS) as held:
        if not held:
            raise FeedError(
                "feeds.build_busy",
                "another run held the build lock for all of "
                f"{BUILD_LOCK_WAIT_SECONDS:g} seconds",
            )
        if not cli.build_lane_quiet(wait=2):
            raise FeedError(
                "feeds.build_busy", "processes of an earlier build are still ending"
            )
        context.warehouse.refuse_unsafe_build_file()
        _, work_fd = current.folder
        refuse_if_below(work_fd, current.floor)
        # The wait for the lock can be long.
        stop_if_paused(context, app)
        # As before a pipeline's load: a dataset that dlt makes itself is not marked as
        # this project's.
        context.warehouse.prepare_load([f"raw_{app}"])
        result = run_load_child(
            context,
            app,
            current.folder,
            ["--feeds-input", str(folder)],
            floor=current.floor,
            ceiling=scratch_ceiling(work_fd, current.floor, pinned_ceiling()),
        )
        reports = {report.name: report for report in read_reports(result)}
        answer = fields(read_json(result), {"lost": list, "changed": dict})
        lost, changed = frozenset(answer["lost"]), answer["changed"]
        given = {feed["name"]: feed for feed in read_json(folder / INPUT)["feeds"]}
        result.unlink()
        if reports.keys() | lost | changed.keys() != given.keys():
            raise FeedError("feeds.load_failed", "the load answered for other feeds")
        for name, report in reports.items():
            counts = given[name]["counts"]
            context.record_step(
                f"{app}.{name}",
                "dlt_resource",
                started_at=datetime.fromisoformat(report.started_at),
                wall_ms=report.wall_ms,
                status="passed",
                rows=counts["rows"],
                detail={
                    "original_file_path": f"apps/{app}.yml",
                    "extract_ms": report.extract_ms,
                    "normalize_ms": report.normalize_ms,
                    "load_ms": report.load_ms,
                    "tables": {name: counts["rows"]},
                    "answered": True,
                    "whole": given[name]["whole"],
                    **counts,
                },
            )
    return reports, lost, changed


def type_changed(feed: Feed, column: object) -> StepRefusal:
    if not isinstance(column, str) or column not in feed.columns:
        raise ArtifactError("the load named a column nobody declared")
    kind = feed.columns[column]
    return StepRefusal(
        APPS_FEED_TYPE_CHANGED,
        field=f"apps/{feed.app}.yml: feeds.{feed.name}.columns.{column}.type",
        value=kind,
        rule="A feed column keeps its type, since the rows already loaded have it",
        suggestion=f"Put its type back and add a column such as {column}_{kind}.",
    )


def write_input(folder: Path, app: str, fetched: Sequence[Fetched]) -> None:
    path = folder / INPUT
    path.touch(mode=0o640, exist_ok=False)
    path.write_text(
        json.dumps(
            {
                "app": app,
                "feeds": [
                    {
                        "name": each.feed.name,
                        "key": each.feed.key,
                        "columns": dict(each.feed.columns),
                        "file": f"{each.feed.name}.sqlite",
                        "whole": each.whole,
                        "state": asdict(each.state),
                        "base": None if each.base is None else asdict(each.base),
                        "counts": {
                            "rows": each.rows,
                            "deleted": each.deleted,
                            "pages": each.pages,
                            "undeclared": list(each.undeclared),
                        },
                    }
                    for each in fetched
                ],
            }
        )
    )


def say(each: Fetched, report: ResourceReport) -> None:
    left_out = undeclared_said(each.undeclared, each.unnamed)
    print(
        f"mbr: {each.feed.step}: {'whole table' if each.whole else 'changes'}, "
        f"{each.rows} rows, {each.deleted} deleted, {each.pages} pages, loaded in "
        f"{report.wall_ms} ms"
        + (f"; columns nobody declared, left out: {left_out}" if left_out else "")
    )


def read_state(folder: int | None, feed: Feed) -> State | None:
    """Our note of where the feed's last load ended. Any doubt about it means the
    whole table, and the load child holds it against the warehouse's own."""
    if folder is None:
        return None
    try:
        note = os.open(f"{feed.step}.json", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=folder)
        with os.fdopen(note, "rb") as stream:
            if not stat.S_ISREG(os.fstat(note).st_mode):
                return None
            return State.read(json.loads(stream.read(65536)))
    except (OSError, ValueError, RecursionError):
        return None


def write_state(folder: int | None, each: Fetched) -> None:
    if folder is None:
        return
    name = f"{each.feed.step}.json"
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW
    with os.fdopen(os.open(name + ".new", flags, 0o600, dir_fd=folder), "w") as stream:
        stream.write(json.dumps(asdict(each.state)))
    os.replace(name + ".new", name, src_dir_fd=folder, dst_dir_fd=folder)
