"""Load and transform evidence for the generation behind a catalog graph."""

import sys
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
    boundary = context.connection.execute(
        "select s.started_at from run_step s join run r on r.id=s.run_id "
        "where s.run_id=%s and r.trigger<>'bench' "
        "and s.kind='dbt_build' and s.name=%s and s.status='passed' "
        "order by s.id desc limit 1",
        (publication, BUILD_STEP),
    ).fetchone()
    if boundary is None:
        return _unread("the served run has no passed build on record")
    started_at = boundary[0]
    return {
        **_transforms(context.connection, [run.run_id for run in history], graph),
        **_ingestions(context.connection, publication, started_at, graph),
    }


def _unread(reason: str) -> dict[str, dict[str, str]]:
    # Fixed text only: a warehouse's own message can hold a path or a login.
    print(f"mbr: catalog.freshness_unread: {reason}", file=sys.stderr)
    return {}


def _transforms(
    connection: Connection, publications: list[str], graph: Graph
) -> dict[str, dict[str, str]]:
    """When each model was last built into what is served: in the served
    publication, or for a model a partial build skipped and carried, in the
    latest earlier publication that built it. The walk ends at a build that
    built the whole project."""
    wanted = {
        unique_id: node.id
        for node in graph.nodes.values()
        if node.kind == "dbt_model"
        and node.attrs.get("materialization") != "ephemeral"
        and isinstance(unique_id := node.attrs.get("unique_id"), str)
    }
    timestamps: dict[str, dict[str, str]] = {}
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
        for unique_id, at in completed.items():
            if unique_id in wanted and wanted[unique_id] not in timestamps:
                # Evidence for what is served now, built when it was built.
                timestamps[wanted[unique_id]] = {
                    "transformed_at": _iso_time(at),
                    "freshness_run_id": publications[0],
                }
        partial = connection.execute(
            "select 1 from run_step where run_id=%s and kind='dbt_build' "
            "and name=%s and detail ? 'selection' limit 1",
            (publication, BUILD_STEP),
        ).fetchone()
        if partial is None or len(timestamps) == len(wanted):
            break
    return timestamps


def _ingestions(
    connection: Connection, publication: str, started_at: datetime, graph: Graph
) -> dict[str, dict[str, str]]:
    packages = [node.name for node in graph.nodes.values() if node.kind == "source"]
    tables = [node.id for node in graph.nodes.values() if node.kind == "raw_table"]
    if not packages or not tables:
        return {}
    return {
        node_id: {
            "ingested_at": _iso_time(timestamp),
            "freshness_run_id": publication,
        }
        for node_id, timestamp in connection.execute(
            RAW_INGESTION,
            {
                "started_at": started_at,
                "packages": packages,
                "tables": tables,
                "replacing": RECORDS_PACKAGE,
            },
        )
    }


def _iso_time(timestamp: datetime) -> str:
    return timestamp.astimezone(UTC).isoformat().replace("+00:00", "Z")
