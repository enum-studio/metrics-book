"""Load and transform evidence for the generation behind a catalog graph."""

import sys
from dataclasses import dataclass
from datetime import UTC, datetime

from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.context import JobContext
from metrics_book_runner.feed_read import apps_with_feeds
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import replay_publications

# The package load.py runs for the project's published record types; no
# pipeline may take the name.
RECORDS_PACKAGE = "records"

# A positive normalized table count is useful only after its whole dlt package
# returned successfully. A later failed package may have written some data.
# A source table counts only a load that brought rows. The records package is
# the exception: it replaces every record type's table on each load, so a load
# of a type nobody has written to still makes its empty table current. So is an
# app's feed: no news from the app is an answer too, and a feed that failed left
# its last good table, so only that load's time counts for it.
RAW_INGESTION = """
with packages as (
  select s.run_id, s.name, s.started_at, s.status,
         s.started_at + s.wall_ms * interval '1 millisecond' as finished_at
  from run_step s join run r on r.id=s.run_id
  where s.kind='dlt_pipeline' and r.trigger<>'bench'
    and s.started_at <= %(started_at)s and s.name=any(%(packages)s)
), failures as (
  select name, max(started_at) as started_at
  from packages where status='failed' group by name
)
select 'raw_table:raw_' || p.name || '.' || transferred.name, max(p.finished_at)
from packages p
join run_step s on s.run_id=p.run_id and split_part(s.name,'.',1)=p.name
  and s.kind='dlt_resource' and s.status='passed' and s.started_at >= p.started_at
cross join lateral jsonb_each(
  case when jsonb_typeof(s.detail->'tables')='object'
       then s.detail->'tables' else '{}'::jsonb end
) as transferred(name, rows)
left join failures f on f.name=p.name
where p.status='passed' and p.finished_at <= %(started_at)s
  and (f.started_at is null or p.started_at > f.started_at
    or p.name = any(%(feeds)s))
  and s.started_at <= p.finished_at
  and jsonb_typeof(transferred.rows)='number'
  and (transferred.rows > '0'::jsonb or p.name = %(replacing)s
    or p.name = any(%(feeds)s))
  and 'raw_table:raw_' || p.name || '.' || transferred.name = any(%(tables)s)
group by 1
"""


def read_freshness(context: JobContext, graph: Graph) -> dict[str, dict[str, str]]:
    """Find timestamps that can be traced to the current served publication,
    whichever commit built it: a deploy's own catalog job runs before any chain
    at its commit, and changes neither what is served nor when it was loaded.

    A read that finds none leaves every input without a load date, which each
    page then warns of, so the run's log says why."""
    if not any(node.kind == "dbt_model" for node in graph.nodes.values()):
        return {}
    try:
        publication = context.warehouse.current_run()
        history = replay_publications(context.connection) if publication else []
    except (WarehouseError, OSError, TimeoutError) as error:
        return _unread(f"the served run could not be read ({type(error).__name__})")
    if publication is None or (history and history[0].empty):
        return {}
    if not history or history[0].run_id != publication:
        return _unread("the warehouse serves a run the publish history does not end in")
    publications = [run.run_id for run in history]
    builds = _builds(context.connection, publications, context.git_sha, graph)
    if not builds:
        return _unread("the served run has no passed build on record")
    return {
        **_transforms(publication, builds),
        **_ingestions(
            context.connection,
            publication,
            _read_by(graph, builds),
            graph,
            [app.name for app in apps_with_feeds(context.project.root)],
        ),
    }


def _unread(reason: str) -> dict[str, dict[str, str]]:
    # Fixed text only: a warehouse's own message can hold a path or a login.
    print(f"mbr: catalog.freshness_unread: {reason}", file=sys.stderr)
    return {}


@dataclass(frozen=True)
class Build:
    """The dbt build of one publication."""

    # It read what was loaded by then.
    began: datetime
    # No selection: it built every model of the project.
    whole: bool
    # It ran at the commit the graph describes, so the graph names its models.
    of_graph: bool
    # When it finished each model it built, by graph node id.
    models: dict[str, datetime]


def _models(graph: Graph) -> dict[str, str]:
    """The node id of each model a build makes, by dbt's unique id."""
    return {
        unique_id: node.id
        for node in graph.nodes.values()
        if node.kind == "dbt_model"
        and node.attrs.get("materialization") != "ephemeral"
        and isinstance(unique_id := node.attrs.get("unique_id"), str)
    }


def _builds(
    connection: Connection, publications: list[str], git_sha: str, graph: Graph
) -> list[Build]:
    """The builds that made what is served, newest first: the served one, and
    behind partial ones each earlier one, up to the last that built the whole
    project. They stop before a publication with no build on record, since what
    it built is not known."""
    recorded: dict[str, tuple[datetime, bool, bool]] = {
        run_id: (began, whole, of_graph)
        for run_id, began, whole, of_graph in connection.execute(
            "select distinct on (s.run_id) s.run_id::text, s.started_at, "
            "not coalesce(s.detail ? 'selection', false), r.git_sha=%s "
            "from run_step s join run r on r.id=s.run_id "
            "where s.run_id=any(%s::uuid[]) and r.trigger<>'bench' "
            "and s.kind='dbt_build' and s.name=%s and s.status='passed' "
            "order by s.run_id, s.id desc",
            (git_sha, publications, BUILD_STEP),
        )
    }
    made: dict[str, Build] = {}
    for publication in publications:
        if publication not in recorded:
            break
        began, whole, of_graph = recorded[publication]
        made[publication] = Build(began, whole, of_graph, {})
        if whole:
            break
    nodes = _models(graph)
    for run_id, unique_id, at in connection.execute(
        "select distinct on (run_id, name) run_id::text, name, "
        "started_at + wall_ms * interval '1 millisecond' from run_step "
        "where run_id=any(%s::uuid[]) and kind='dbt_model' and status='passed' "
        "order by run_id, name, id desc",
        (list(made),),
    ):
        if unique_id in nodes:
            made[run_id].models[nodes[unique_id]] = at
    return list(made.values())


def _transforms(publication: str, builds: list[Build]) -> dict[str, dict[str, str]]:
    """When each model was last built into what is served. A model a partial
    build skipped and carried was built by an earlier one, and is evidence for
    what is served now."""
    timestamps: dict[str, dict[str, str]] = {}
    for build in builds:
        for node_id, at in build.models.items():
            timestamps.setdefault(
                node_id,
                {"transformed_at": _iso_time(at), "freshness_run_id": publication},
            )
    return timestamps


def _read_by(graph: Graph, builds: list[Build]) -> dict[str, datetime]:
    """The time by which a raw table's rows had to be loaded to be in every
    served model that reads it, through any number of models: the start of the
    newest build that made all of them in one run. A build that skipped one
    serves its old rows, or built another on them, so a load since is no news to
    every reader. A table no known build made all the readers of has no time.

    The graph cannot tell what a partial build of another commit skipped: a model
    may have been renamed or removed since. Behind a deploy only the last whole
    build counts, until the next chain."""
    children: dict[str, list[str]] = {}
    for edge in graph.edges:
        if edge.edge_type == "depends_on" and edge.level == "table":
            children.setdefault(edge.parent_id, []).append(edge.child_id)
    built = set(_models(graph).values())
    if builds[-1].whole:
        # The whole build made every model there was: one that no build made is
        # new in this commit, and serves nothing yet.
        built &= {node_id for build in builds for node_id in build.models}
    limits: dict[str, datetime] = {}
    for table in graph.nodes.values():
        if table.kind != "raw_table":
            continue
        readers: set[str] = set()
        pending = [table.id]
        while pending:
            for child in children.get(pending.pop(), ()):
                if child not in readers:
                    readers.add(child)
                    pending.append(child)
        readers &= built
        of_graph = True
        for build in builds:
            of_graph = of_graph and build.of_graph
            if build.whole or (of_graph and readers <= build.models.keys()):
                limits[table.id] = build.began
                break
    return limits


def _ingestions(
    connection: Connection,
    publication: str,
    limits: dict[str, datetime],
    graph: Graph,
    feeds: list[str],
) -> dict[str, dict[str, str]]:
    packages = [node.name for node in graph.nodes.values() if node.kind == "source"]
    if not packages:
        return {}
    tables: dict[datetime, list[str]] = {}
    for table, limit in limits.items():
        tables.setdefault(limit, []).append(table)
    return {
        node_id: {
            "ingested_at": _iso_time(timestamp),
            "freshness_run_id": publication,
        }
        for limit, read in tables.items()
        for node_id, timestamp in connection.execute(
            RAW_INGESTION,
            {
                "started_at": limit,
                "packages": packages,
                "tables": read,
                "replacing": RECORDS_PACKAGE,
                "feeds": feeds,
            },
        )
    }


def _iso_time(timestamp: datetime) -> str:
    return timestamp.astimezone(UTC).isoformat().replace("+00:00", "Z")
