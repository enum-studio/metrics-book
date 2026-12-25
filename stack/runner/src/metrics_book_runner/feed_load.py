"""The load child's work for an app's feeds: rows already read and checked go into
`raw_<app>`, one table a feed (docs/specs/2026-12-23-apps-and-their-contracts.md, D8).

It calls nobody and holds no app's credential. What dlt or the warehouse says while
it loads can quote a row, so none of it reaches the run: a failure is told by the
names of its errors and the warehouse's code.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import os
import sys
from collections.abc import Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, replace
from pathlib import Path
from typing import Any, Final

import dlt
from dlt.common.data_types import TDataType
from dlt.common.schema.typing import TTableSchemaColumns
from dlt.extract import DltResource, DltSource

from metrics_book.project import load_project
from metrics_book.project.app_files import AppFile
from metrics_book.project.pipelines import PipelineSettings
from metrics_book_runner.artifacts import read_json
from metrics_book_runner.feed_read import (
    DELETED,
    State,
    apps_with_feeds,
    feeds_of,
    kept_rows,
)
from metrics_book_runner.refusals import refusal_in
from metrics_book_runner.warehouses import (
    Warehouse,
    WarehouseRefusal,
    load_warehouse,
)

INPUT: Final = "feeds.json"
STATE_KEY: Final = "feed"
TYPES: Final[Mapping[str, TDataType]] = {
    "text": "text",
    "integer": "bigint",
    "decimal": "decimal",
    "bool": "bool",
    "date": "date",
    "timestamp": "timestamp",
}
# The whole table goes to a staging table first and takes the old one's place in one
# transaction, so a load that stops leaves the last good rows.
REPLACE_SETTING: Final = "DESTINATION__REPLACE_STRATEGY"
REPLACE_STRATEGY: Final = "insert-from-staging"


def feed_columns(columns: Mapping[str, str]) -> TTableSchemaColumns:
    """The declared columns, typed. Each may be null in the warehouse, the key too:
    the reader refuses an empty key, and a file may later name another one."""
    typed: TTableSchemaColumns = {}
    for name, kind in columns.items():
        typed[name] = {"data_type": TYPES[kind], "nullable": True}
        if kind == "decimal":
            typed[name].update({"precision": 38, "scale": 9})
    typed[DELETED] = {"data_type": "bool", "nullable": True, "hard_delete": True}
    return typed


def feed_resource(
    name: str,
    key: str,
    columns: Mapping[str, str],
    *,
    rows: Path | None = None,
    whole: bool = False,
    state: Mapping[str, str] | None = None,
) -> DltResource:
    """One feed's table: replaced by the whole table, merged on the key by changes,
    and only made when there are no rows to load."""

    def load() -> Iterator[Any]:
        empty = True
        if rows is not None:
            for row in kept_rows(rows, columns, key, whole=whole):
                empty = False
                yield row
        if empty:
            # As an empty record type (metrics_book.record_publish): a table with its
            # columns, which an empty file of rows could not name.
            yield dlt.mark.with_hints(
                dlt.mark.materialize_table_schema(),
                dlt.mark.make_hints(file_format="insert_values"),
            )
        if state is not None:
            # It lands with the rows: dlt gives back only what a whole load stored.
            dlt.current.resource_state()[STATE_KEY] = dict(state)

    return dlt.resource(
        load,
        name=name,
        primary_key=key,
        write_disposition="replace" if whole else "merge",
        columns=feed_columns(columns),
        file_format="preferred",
    )


def open_pipeline(warehouse: Warehouse, app: str) -> dlt.Pipeline:
    warehouse.refuse_moved_raw(f"raw_{app}", in_lake=False)
    pipeline = dlt.pipeline(
        pipeline_name=app,
        destination=warehouse.dlt_destination(),
        dataset_name=f"raw_{app}",
    )
    pipeline.sync_destination()
    return pipeline


def loaded_types(pipeline: dlt.Pipeline, feed: str) -> dict[str, str]:
    """The types of the table's columns as the last load left them; {} without one."""
    if (
        not pipeline.schema_names
        or feed not in pipeline.default_schema.data_table_names()
    ):
        return {}
    return {
        name: str(column.get("data_type"))
        for name, column in pipeline.default_schema.get_table_columns(feed).items()
    }


def changed_types(loaded: Mapping[str, str], columns: Mapping[str, str]) -> list[str]:
    return sorted(
        name
        for name, kind in columns.items()
        if name in loaded and loaded[name] != TYPES[kind]
    )


def stored_state(pipeline: dlt.Pipeline, app: str, feed: str) -> State | None:
    """Where the last whole load of this feed ended, as the warehouse holds it."""
    found: Any = pipeline.state
    for step in ("sources", app, "resources", feed, STATE_KEY):
        found = found.get(step) if isinstance(found, Mapping) else None
    return State.read(dict(found)) if isinstance(found, Mapping) else None


def load_feeds(root: Path, folder: Path) -> dict[str, object]:
    """Loads one app's read feeds; what the parent records of each.

    `lost` names the feeds whose changes follow from another state than the
    warehouse's, as after a restore: merging them would leave a hole nobody sees.
    `changed` names a column of each feed whose declared type is not the table's."""
    # Imported here: load.py imports this module only in the child.
    from metrics_book_runner.jobs.load import report_resources, run_steps

    given = read_json(folder / INPUT)
    app, feeds = given["app"], given["feeds"]
    warehouse = load_warehouse(load_project(root).stack.warehouse)
    pipeline = open_pipeline(warehouse, app)
    lost: list[str] = []
    changed: dict[str, str] = {}
    resources: list[DltResource] = []
    for feed in feeds:
        name, columns = feed["name"], feed["columns"]
        loaded = loaded_types(pipeline, name)
        if moved := changed_types(loaded, columns):
            changed[name] = moved[0]
            continue
        base = State.read(feed["base"])
        if not feed["whole"] and (
            not loaded or base is None or stored_state(pipeline, app, name) != base
        ):
            lost.append(name)
            continue
        resources.append(
            feed_resource(
                name,
                feed["key"],
                columns,
                rows=folder / feed["file"],
                whole=feed["whole"],
                state=feed["state"],
            )
        )
    if not resources:
        return {"resources": [], "lost": lost, "changed": changed}
    data = one_source(app, resources)
    steps = run_steps(pipeline, warehouse.dlt_destination, data, None)
    steps.loaded.raise_on_failed_jobs()
    return {
        "resources": [
            asdict(replace(report, answered=True))
            for report in report_resources(pipeline, data, steps)
        ],
        "lost": lost,
        "changed": changed,
    }


def one_source(app: str, resources: Sequence[DltResource]) -> DltSource:
    return dlt.source(lambda: resources, name=app)()


def make_tables(root: Path, apps: Collection[str]) -> dict[str, object]:
    """Every declared feed's table where it is missing, or misses a column. A table
    with rows keeps them, and one whose type changed is left for the feeds job to
    refuse: the rows it holds still fit the models.

    Answers the apps where that failed, with why: one stops no other. What the
    warehouse refuses is asked first, for all, and then nothing is made."""
    warehouse = load_warehouse(load_project(root).stack.warehouse)
    failed: dict[str, str] = {}
    chosen = [app for app in apps_with_feeds(root) if app.name in apps]
    try:
        for app in chosen:
            warehouse.refuse_moved_raw(f"raw_{app.name}", in_lake=False)
        for app in chosen:
            try:
                make_app_tables(warehouse, app)
            except WarehouseRefusal:
                raise
            except Exception as error:
                failed[app.name] = failure_said(error, "feeds.tables_failed")
    except WarehouseRefusal as error:
        return {"failed": {}, "refused": [str(error)]}
    return {"failed": failed, "refused": []}


def make_app_tables(warehouse: Warehouse, app: AppFile) -> None:
    pipeline = open_pipeline(warehouse, app.name)
    missing = []
    for feed in feeds_of(app):
        loaded = loaded_types(pipeline, feed.name)
        if changed_types(loaded, feed.columns) or feed.columns.keys() <= loaded.keys():
            continue
        missing.append(feed_resource(feed.name, feed.key, feed.columns))
    if missing:
        pipeline.run(one_source(app.name, missing)).raise_on_failed_jobs()


def failure_said(error: BaseException, code: str) -> str:
    refusal = refusal_in(error)
    if refusal is not None:
        return refusal.json()
    return f"{code}: {error_names(error)}"


def error_names(error: BaseException) -> str:
    """The errors of a chain by type, with the warehouse's own code. Never a message:
    a warehouse quotes the value it refused."""
    names: list[str] = []
    current: BaseException | None = error
    while current is not None and len(names) < 8:
        code = getattr(current, "sqlstate", None)
        said = type(current).__name__
        if isinstance(code, str) and len(code) == 5 and code.isalnum():
            said += f" {code}"
        if said not in names:
            names.append(said)
        current = current.__cause__ or current.__context__
    return ", from ".join(names)


@contextmanager
def silenced() -> Iterator[None]:
    """Nothing written meanwhile, by dlt, a driver or a thread, reaches the run."""
    sys.stdout.flush()
    sys.stderr.flush()
    kept = [os.dup(1), os.dup(2)]
    with open(os.devnull, "wb") as nowhere:
        os.dup2(nowhere.fileno(), 1)
        os.dup2(nowhere.fileno(), 2)
    try:
        yield
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        for descriptor, copy in zip((1, 2), kept, strict=True):
            os.dup2(copy, descriptor)
            os.close(copy)


def child(
    root: Path, result: Path, feeds_input: Path | None, apps: Collection[str] = ()
) -> int:
    from metrics_book_runner.jobs.load import configure_dlt

    configure_dlt(PipelineSettings())
    os.environ[REPLACE_SETTING] = REPLACE_STRATEGY
    failure: str | None = None
    try:
        with silenced():
            if feeds_input is None:
                result.write_text(json.dumps(make_tables(root, apps)))
            else:
                result.write_text(json.dumps(load_feeds(root, feeds_input)))
    except Exception as error:
        failure = failure_said(error, "feeds.load_failed")
    if failure is None:
        return 0
    print(failure, file=sys.stderr)
    return 1
