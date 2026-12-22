"""Load and transform evidence for the generation behind a catalog graph."""

import sys
from dataclasses import dataclass
from datetime import UTC, datetime

from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import replay_publications

# How many publications back a model skipped by partial builds is looked for;
# past it the model shows no transform time rather than a guessed one.
CARRIED_PUBLICATIONS = 100
# The package load.py runs for the project's published record types; no
# pipeline may take the name.
RECORDS_PACKAGE = "records"

# A positive normalized table count is useful only after its whole dlt package
# returned successfully. A later failed package may have written some data.
# A source table counts only a load that brought rows. The records package is
# the exception: it replaces every record type's table on each load, so a load
# of a type nobody has written to still makes its empty table current.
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
  and (f.started_at is null or p.started_at > f.started_at)
  and s.started_at <= p.finished_at
  and jsonb_typeof(transferred.rows)='number'
  and (transferred.rows > '0'::jsonb or p.name = %(replacing)s)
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
    served_build = _build(context.connection, publication)
    if served_build is None:
        return _unread("the served run has no passed build on record")
    builds, whole = _builds(context.connection, publications, graph)
    return {
        **{
            node_id: {
                "transformed_at": _iso_time(built.at),
                "freshness_run_id": publication,
            }
            for node_id, built in builds.items()
        },
        **_ingestions(
            context.connection,
            publication,
            _read_by(graph, builds, whole, served_build[0]),
            graph,
        ),
    }


def _unread(reason: str) -> dict[str, dict[str, str]]:
    # Fixed text only: a warehouse's own message can hold a path or a login.
    print(f"mbr: catalog.freshness_unread: {reason}", file=sys.stderr)
    return {}


@dataclass(frozen=True)
class Built:
    """A model's last build into what is served."""

    at: datetime
    # When that dbt build began: it read what was loaded by then. None when
    # the run has no such step on record.
    began: datetime | None


def _build(connection: Connection, publication: str) -> tuple[datetime, bool] | None:
    """When the publication's dbt build began, and whether it built a part."""
    row = connection.execute(
        "select s.started_at, coalesce(s.detail ? 'selection', false) "
        "from run_step s join run r on r.id=s.run_id "
        "where s.run_id=%s and r.trigger<>'bench' "
        "and s.kind='dbt_build' and s.name=%s and s.status='passed' "
        "order by s.id desc limit 1",
        (publication, BUILD_STEP),
    ).fetchone()
    return None if row is None else (row[0], row[1])


def _builds(
    connection: Connection, publications: list[str], graph: Graph
) -> tuple[dict[str, Built], bool]:
    """When each model was last built into what is served: in the served
    publication, or for a model a partial build skipped and carried, in the
    latest earlier publication that built it. The walk ends at a build that
    built the whole project, and says whether it got there: a model without a
    build then was never built, such as one new in this commit."""
    wanted = {
        unique_id: node.id
        for node in graph.nodes.values()
        if node.kind == "dbt_model"
        and node.attrs.get("materialization") != "ephemeral"
        and isinstance(unique_id := node.attrs.get("unique_id"), str)
    }
    builds: dict[str, Built] = {}
    for publication in publications[:CARRIED_PUBLICATIONS]:
        completed: dict[str, datetime] = dict(
            connection.execute(
                "select distinct on (name) name, "
                "started_at + wall_ms * interval '1 millisecond' from run_step "
                "where run_id=%s and kind='dbt_model' and status='passed' "
                "order by name,id desc",
                (publication,),
            ).fetchall()
        )
        build = _build(connection, publication)
        for unique_id, at in completed.items():
            if unique_id in wanted and wanted[unique_id] not in builds:
                builds[wanted[unique_id]] = Built(at, build[0] if build else None)
        if build is None or not build[1] or len(builds) == len(wanted):
            return builds, True
    return builds, False


def _read_by(
    graph: Graph, builds: dict[str, Built], whole: bool, served: datetime
) -> dict[str, datetime]:
    """The time by which a raw table's rows had to be loaded to be in every
    served model that reads it, through any number of models: the start of the
    oldest of their builds. A partial build that skipped one of them serves its
    old rows, so a load since then is no news to its readers. A table with a
    reader whose build is not known has no such time."""
    readers: dict[str, list[str]] = {}
    for edge in graph.edges:
        if edge.edge_type == "depends_on" and edge.level == "table":
            readers.setdefault(edge.parent_id, []).append(edge.child_id)
    limits: dict[str, datetime] = {}
    for table in graph.nodes.values():
        if table.kind != "raw_table":
            continue
        seen: set[str] = set()
        pending = list(readers.get(table.id, ()))
        limit: datetime | None = served
        while pending and limit is not None:
            reader = pending.pop()
            if reader in seen:
                continue
            seen.add(reader)
            pending += readers.get(reader, ())
            node = graph.nodes.get(reader)
            if node is None or node.kind != "dbt_model":
                continue
            built = builds.get(reader)
            if built is not None:
                limit = None if built.began is None else min(limit, built.began)
            elif not whole and node.attrs.get("materialization") != "ephemeral":
                limit = None
        if limit is not None:
            limits[table.id] = limit
    return limits


def _ingestions(
    connection: Connection,
    publication: str,
    limits: dict[str, datetime],
    graph: Graph,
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
            },
        )
    }


def _iso_time(timestamp: datetime) -> str:
    return timestamp.astimezone(UTC).isoformat().replace("+00:00", "Z")
