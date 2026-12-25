"""The catalog's source layer: the packages, resources, tables and columns dlt
has loaded, read from the schema dlt keeps in the warehouse.

Nothing of the project runs. A package's code is never imported (it is where
a source's secrets are read), and nothing is written to the warehouse: dlt is
asked for the schema it stored with the last load, through a destination that
creates nothing (duckdb's is opened read-only), in a working directory that goes
with this call.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import tempfile
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import dlt
from dlt.common.destination import Destination
from dlt.common.schema.utils import get_root_table, has_table_seen_data

from metrics_book.project import ProjectError, Schedule
from metrics_book.project.pipelines import PipelineSettings, load_pipeline_settings
from metrics_book.project.source_docs import (
    name_key,
    name_taken,
    read_source_doc,
    refused_keys,
    reported,
    source_doc_problems,
    usable,
)
from metrics_book.record_publish import published_types
from metrics_book.templates.library import library_root
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    GraphError,
    Node,
    raw_column_id,
    raw_table_id,
    resource_id,
    source_id,
)
from metrics_book_runner.catalog.refresh_schedules import refresh_schedules
from metrics_book_runner.feed_read import apps_with_feeds
from metrics_book_runner.jobs.load import PIPELINES_FOLDER, find_packages
from metrics_book_runner.schedule import FEEDS_CRON
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.native import malformed, strings


def read_sources(
    project_root: Path,
    warehouse: Warehouse,
    schedules: tuple[Schedule, ...] = (),
    *,
    ignored: list[str] | None = None,
) -> Graph:
    """The source, resource, raw table and raw column nodes of each package in
    the project's pipelines/ and of each app with a feed, with the edges between.

    What a package's catalog.json says is added where it can be used; the rest
    is appended to `ignored` and fails nothing.

    A package that has loaded nothing has its source node and no more. dlt's
    own _dlt_* tables are left out; a table dlt made from a nested list is a
    raw table of its own, joined to the table it came from.
    """
    graph = Graph()
    packages = find_packages(project_root / PIPELINES_FOLDER)
    if published_types(project_root):
        packages.append("records")
    apps = {app.name: app for app in apps_with_feeds(project_root)}
    packages += [name for name in apps if name not in packages]
    records = warehouse.source_tables(packages)
    if not isinstance(records, list) or len(records) != len(packages):
        raise malformed(records)
    now = datetime.now(UTC)
    plans = {entry: refresh_schedules((entry,), now) for entry in schedules}
    # The load job is what the forecast knows; the feeds job loads as it does.
    feed_plans = refresh_schedules(
        (Schedule("load", FEEDS_CRON, 0),) if apps else (), now
    )
    named: dict[str, str] = {}
    for package, tables in zip(packages, records, strict=True):
        # An entry that names its sources says nothing about the others.
        own = [e for e in schedules if not e.sources or package in e.sources]
        timings = [entry.cron for entry in own if entry.job in ("chain", "load")]
        app = apps.get(package)
        if app is not None:
            timings = [FEEDS_CRON]
        try:
            settings = load_pipeline_settings(project_root, package)
        except ProjectError as unreadable:
            # mb check and the next load refuse the file; here it marks nothing.
            settings = PipelineSettings()
            if ignored is not None:
                ignored.append(str(unreadable))
        frozen = settings.frozen is not None
        graph.add_node(
            Node(
                source_id(package),
                "source",
                "source",
                package,
                label=None if app is None else app.document["label"],
                attrs={
                    "refresh_schedules": [
                        plan for entry in own for plan in plans[entry]
                    ]
                    if app is None
                    else feed_plans,
                    **(
                        {}
                        if app is None
                        else {"owner": app.document["owner"], "feeds": True}
                    ),
                    **({"schedule": ", ".join(timings) + " UTC"} if timings else {}),
                    **({"frozen": True} if frozen else {}),
                    **(
                        {"copied_on": settings.copied_on.isoformat()}
                        if settings.copied_on
                        else {}
                    ),
                },
            )
        )
        try:
            _add_tables(graph, package, tables, frozen=frozen)
            if (project_root / "access/anonymous.yml").is_file():
                shipped = library_root() / "ecommerce/source_catalog.json"
                doc = (
                    json.loads(shipped.read_text())
                    if package == "sample_ecommerce" and shipped.is_file()
                    else None
                )
            else:
                try:
                    doc = read_source_doc(project_root, package)
                except ProjectError as unreadable:
                    doc = None
                    if ignored is not None:
                        ignored.append(str(unreadable))
            if doc is not None:
                refused = apply_source_docs(graph, package, doc, named)
                if ignored is not None:
                    ignored.extend(refused)

        except GraphError:
            raise malformed(tables) from None
    return graph


def apply_source_docs(
    graph: Graph, package: str, doc: object, named: dict[str, str] | None = None
) -> list[str]:
    """Adds the words of one source, and returns what of them it left out or
    shortened. They are display text, so nothing in them fails a run. `named` is
    the package each name went to so far: a second source keeps its folder's."""
    problems = source_doc_problems(doc)
    words: dict[str, Any] = usable(doc, problems)
    name = words.get("name")
    if name and named is not None:
        first = named.setdefault(name_key(name), package)
        if first != package:
            problems.append(name_taken(name, first))
            name = None
    labels = words.get("labels", [])
    owner = words.get("owner")
    description = words.get("description")
    grains = words.get("grains", {})
    source = graph.nodes[source_id(package)]
    graph.nodes[source.id] = replace(
        source,
        label=name.strip() if name else None,
        description=description,
        attrs={
            **source.attrs,
            **({"owner": owner} if owner else {}),
            "labels": labels,
        },
    )
    for name, grain in grains.items():
        for key in (resource_id(package, name), raw_table_id(f"raw_{package}", name)):
            if key in graph.nodes:
                graph.nodes[key] = replace(graph.nodes[key], description=grain)
    refused = refused_keys(problems)
    # A shortened text under a key left out whole is not shown at all.
    return [
        reported(package, problem)
        for problem in problems
        if problem.shown is None or problem.key not in refused
    ]


def destination_tables(
    destination: Destination[Any, Any] | None, packages: list[str]
) -> list[object]:
    records: list[object] = []
    with tempfile.TemporaryDirectory(prefix="mb_catalog_dlt_") as directory:
        for package in packages:
            tables = []
            if destination is not None:
                pipeline = dlt.pipeline(
                    pipeline_name=package,
                    pipelines_dir=directory,
                    destination=destination,
                    dataset_name=f"raw_{package}",
                )
                pipeline.sync_destination()
                if pipeline.schema_names:
                    schema = pipeline.default_schema
                    for name in sorted(schema.data_table_names()):
                        table = schema.tables[name]
                        tables.append(
                            [
                                name,
                                table.get("parent"),
                                get_root_table(schema.tables, name).get("resource"),
                                [
                                    [
                                        key,
                                        value["data_type"],
                                        value.get("primary_key") is True,
                                    ]
                                    for key, value in schema.get_table_columns(
                                        name
                                    ).items()
                                ],
                                get_root_table(schema.tables, name).get(
                                    "write_disposition"
                                ),
                                has_table_seen_data(table),
                            ]
                        )
            records.append(tables)
    return records


def _add_tables(
    graph: Graph, package: str, tables: object, *, frozen: bool = False
) -> None:
    if not isinstance(tables, list):
        raise malformed(tables)
    parsed = {}
    loaded = False
    for row in tables:
        if (
            not isinstance(row, list)
            or len(row) not in (4, 5, 6)
            or type(row[0]) is not str
            or any(value is not None and type(value) is not str for value in row[1:3])
            or not isinstance(row[3], list)
            or row[0] in parsed
        ):
            raise malformed(row)
        # A resource that declares its columns has a table before its first row.
        loaded = loaded or len(row) < 6 or row[5] is True
        disposition = row[4] if len(row) > 4 else None
        if disposition not in (None, "merge", "replace", "append", "skip"):
            disposition = None
        columns = []
        for column in row[3]:
            if not isinstance(column, list) or len(column) not in (2, 3):
                raise malformed(column)
            pair = strings(column[:2])
            if len(pair) != 2:
                raise malformed(column)
            columns.append((pair[0], pair[1], len(column) == 3 and column[2] is True))
        parsed[row[0]] = (row[1], row[2], columns, disposition)
    source = graph.nodes[source_id(package)]
    graph.nodes[source.id] = replace(source, attrs={**source.attrs, "loaded": loaded})
    for resource in sorted({row[1] for row in parsed.values() if row[1]}):
        modes = {
            row[3] for row in parsed.values() if row[1] == resource and row[0] is None
        }
        graph.add_node(
            Node(
                resource_id(package, resource),
                "resource",
                "source",
                resource,
                attrs={"write_disposition": next(iter(modes))}
                if len(modes) == 1 and None not in modes
                else {},
            )
        )
        graph.add_edge(
            Edge(
                resource_id(package, resource), source_id(package), "table", "contains"
            )
        )
    dataset = f"raw_{package}"
    for name, (parent, owner, columns, _) in parsed.items():
        table_node = raw_table_id(dataset, name)
        graph.add_node(
            Node(
                table_node,
                "raw_table",
                "raw",
                name,
                # Its pipeline.yml says the source brings no new rows.
                attrs={"frozen": True} if frozen else {},
            )
        )
        if parent is not None:
            if parent not in parsed:
                raise malformed(parent)
            graph.add_edge(
                Edge(table_node, raw_table_id(dataset, parent), "table", "child_table")
            )
        elif owner is not None:
            graph.add_edge(
                Edge(table_node, resource_id(package, owner), "table", "loads")
            )
        for column, kind, primary in columns:
            column_node = raw_column_id(dataset, name, column)
            graph.add_node(
                Node(
                    column_node,
                    "raw_column",
                    "raw",
                    column,
                    attrs={
                        "dlt_type": kind,
                        **({"primary_key": True} if primary else {}),
                    },
                )
            )
            graph.add_edge(Edge(column_node, table_node, "column", "contains"))
