"""Load and transform evidence for the generation behind a catalog graph."""

from datetime import UTC, datetime

from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import replay_publications

# A positive normalized table count is useful only after its whole dlt package
# returned successfully. A later failed package may have written some data.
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
  and jsonb_typeof(transferred.rows)='number' and transferred.rows > '0'::jsonb
  and 'raw_table:raw_' || p.name || '.' || transferred.name = any(%(tables)s)
group by 1
"""


def read_freshness(context: JobContext, graph: Graph) -> dict[str, dict[str, str]]:
    """Find timestamps that can be traced to the current served publication."""
    if not any(node.kind == "dbt_model" for node in graph.nodes.values()):
        return {}
    try:
        publication = context.warehouse.current_run()
        history = replay_publications(context.connection) if publication else []
    except (WarehouseError, OSError, TimeoutError):
        return {}
    if not history or history[0].run_id != publication or history[0].empty:
        return {}
    assert publication is not None
    boundary = context.connection.execute(
        "select s.started_at from run_step s join run r on r.id=s.run_id "
        "where s.run_id=%s and r.git_sha=%s and r.trigger<>'bench' "
        "and s.kind='dbt_build' and s.name=%s and s.status='passed' "
        "order by s.id desc limit 1",
        (publication, context.git_sha, BUILD_STEP),
    ).fetchone()
    if boundary is None:
        return {}
    started_at = boundary[0]
    return {
        **_transforms(context.connection, publication, graph),
        **_ingestions(context.connection, publication, started_at, graph),
    }


def _transforms(
    connection: Connection, publication: str, graph: Graph
) -> dict[str, dict[str, str]]:
    completed: dict[str, datetime] = dict(
        connection.execute(
            "select distinct on (name) name, "
            "started_at + wall_ms * interval '1 millisecond' from run_step "
            "where run_id=%s and kind='dbt_model' and status='passed' "
            "order by name,id desc",
            (publication,),
        ).fetchall()
    )
    timestamps: dict[str, dict[str, str]] = {}
    for node in graph.nodes.values():
        if node.kind != "dbt_model" or node.attrs.get("materialization") == "ephemeral":
            continue
        unique_id = node.attrs.get("unique_id")
        if isinstance(unique_id, str) and unique_id in completed:
            timestamps[node.id] = {
                "transformed_at": _iso_time(completed[unique_id]),
                "freshness_run_id": publication,
            }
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
            {"started_at": started_at, "packages": packages, "tables": tables},
        )
    }


def _iso_time(timestamp: datetime) -> str:
    return timestamp.astimezone(UTC).isoformat().replace("+00:00", "Z")
