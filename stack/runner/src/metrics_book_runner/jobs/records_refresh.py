"""records_refresh: serve one published record type's new rows in seconds.

A target saved in the Targets tab or by `mb budgets set` is a record
of a `publish: true` type. Postgres holds it the moment the write commits, but
the plan reads `raw_records.<type>` through dbt, so until 0.5.31 it showed only
after the next chain. Now a trigger on `record_version` raises the type's row
in `record_publish_change`, and the idle worker asks for this job once the type
has been quiet for QUIET_SECONDS (request_due). One batch of 400 targets is one
transaction and so one run; writes that land while a run works collapse into
one more run after it (docs/decisions/budgets.md, "A saved target is served
within a minute"). A chain's records load marks what it read as answered, so a
save the chain served asks for no run after it.

The job loads that type alone into `raw_records.<type>`, builds
`source:records.<type>+` from it, checks the build's policy tag lineage and
publishes, the way a chain does. Only a warehouse that keeps the marts a build
skips can build part of a project; on any other the worker asks for no run, and
the next chain serves the save, since a whole build for each save could cost
more than the chain's own daily limit allows. Runs start at most every
GAP_SECONDS, so a writer saving in a loop cannot keep the lane building. It
loads no pipeline, checks no alert rule, and runs no catalog or prune: it is no
chain, so the day's manual runs and the chain's schedule do not count it. A sync
follows its publish as it follows any, within the sync's own minimum interval.
"""

from collections.abc import Mapping

from metrics_book.record_publish import published_types
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import (
    load,
    policy_tag_lineage,
    publish,
    serving_tables,
    transform,
)
from metrics_book_runner.warehouses import Warehouse, WarehouseRefusal

JOB = "records_refresh"
TYPE_ARGUMENT = "type"
# How long a type's writes must have stopped before its run is asked for, so a
# person setting targets one by one gets one run, not one per click.
QUIET_SECONDS = 2
# The least time between the starts of two runs. A save waits at most this and
# a run, so it is served within a minute.
GAP_SECONDS = 20
# The oldest quiet change first, one request at a time. A type whose run is
# waiting or working gets no second request: the change it misses raises its
# version past requested_version, and the next idle pass asks again. The
# version and the request are written together, so the run reads the records
# after the change it answers committed. Nothing is asked for while a chain
# waits or works, since it loads every published type, nor before the first
# publish, since there is nothing served to refresh.
ASK = """
with due as (
  select change.type, change.version from record_publish_change change
  where change.version > change.requested_version
    and change.changed_at <= clock_timestamp() - make_interval(secs => %(quiet)s)
    and not exists (select 1 from job_request q
      where q.job in (%(job)s, 'chain') and q.completed_at is null)
    and not exists (select 1 from run r where r.job = %(job)s
      and r.started_at > clock_timestamp() - make_interval(secs => %(gap)s))
    and exists (select 1 from run_step s
      where s.kind = 'publish' and s.status = 'passed')
  order by change.changed_at, change.type
  limit 1
  for update skip locked
), marked as (
  update record_publish_change change set requested_version = due.version
  from due where change.type = due.type
  returning change.type
)
insert into job_request (job, args, requested_by, trigger)
select %(job)s, jsonb_build_object('type', marked.type), %(job)s, 'schedule'
from marked
returning id
"""


def request_due(connection: records.Connection) -> bool:
    """Asks for one run of the type whose saved records waited longest, once it
    has been quiet, and says whether it did."""
    with connection.transaction():
        asked = connection.execute(
            ASK, {"job": JOB, "quiet": QUIET_SECONDS, "gap": GAP_SECONDS}
        ).fetchone()
    return asked is not None


def record_type(context: JobContext, arguments: Mapping[str, object]) -> str:
    """The run's one record type, which the project still publishes. Only the
    worker asks for this job, so a malformed request is a bug, not a refusal."""
    name = arguments.get(TYPE_ARGUMENT)
    if set(arguments) != {TYPE_ARGUMENT} or not isinstance(name, str):
        raise ValueError('records_refresh takes one record type: {"type": ...}')
    if name not in published_types(context.project.root):
        raise ValueError(
            "records_refresh: the type is no record with publish: true; "
            "the next chain loads what is left"
        )
    return name


def builds_part(warehouse: Warehouse | None) -> bool:
    """Whether the warehouse keeps the marts a build skips, so a run can build
    only what reads one record type. The worker asks for runs only then."""
    if warehouse is None:
        return False
    try:
        warehouse.refuse_partial_build()
    except WarehouseRefusal:
        return False
    return True


def run(context: JobContext) -> None:
    arguments = context.args
    name = record_type(context, arguments)
    # The worker asks only where this passes; a warehouse changed since refuses.
    context.warehouse.refuse_partial_build()
    building: dict[str, object] = {"select": f"source:records.{name}+"}
    # As the chain asks before it loads: a refusal here costs seconds.
    context.warehouse.refuse_unreadable_served_generation()
    # What reads the type may read other sources too, as the last load left
    # them, so that load must have ended, as for a chain's skip_load.
    load.refuse_unless_complete(context)
    stage = "load"
    try:
        context.args = {}
        load.load_records(context, [name])
        stage = "transform"
        context.args = building
        transform.run(context)
        stage = "publish"
        context.args = {}
        policy_tag_lineage.run(context)
        publish.run(context, alerts=False)
        serving_tables.after_publish(context)
    except Exception:
        # As in a chain: a failed build's rows are judged, for a later run
        # builds on them.
        if stage == "transform":
            policy_tag_lineage.record_failed_build(context)
        raise
    finally:
        context.args = arguments
