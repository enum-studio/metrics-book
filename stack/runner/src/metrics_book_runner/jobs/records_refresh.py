"""records_refresh: serve one published record type's new rows in minutes.

A target saved in the Targets tab or by `mb budgets set` is a record
of a `publish: true` type. Postgres holds it the moment the write commits, but
the plan reads `raw_records.<type>` through dbt, so until 0.5.31 it showed only
after the next chain. Now a trigger on `record_version` raises the type's row
in `record_publish_change`, and the idle worker asks for this job once the type
has been quiet for QUIET_SECONDS (request_due). One batch of 400 targets is one
transaction and so one run; writes that land while a run works collapse into
one more run after it (docs/decisions/budgets.md, "A saved target is served
in minutes"). A run's records load keeps the versions it read, and once its
publish passes they are served, a chain's too: a save the chain served asks
for no run after it, and one whose run failed before publish is asked again.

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

import time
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
QUIET_SECONDS = 1
# The trigger's notify, at the writer's commit, wakes the idle worker.
CHANNEL = "record_publish_change"
# The least time between the starts of two runs. A save waits at most this and
# a run, so it is served about as fast as the run builds.
GAP_SECONDS = 5
# The oldest quiet change that is not served yet, one request at a time. A type
# whose run waits or works gets no second request: the change it misses raises
# its version past requested_version, and the next idle pass asks again. A run
# that was skipped or stopped is asked for again; one that failed is not, until
# the next save, so a build that cannot pass does not run every GAP_SECONDS.
# The version and the request are written together, so the run reads the
# records after the change it answers committed. Nothing is asked for while a
# chain waits or works, since it loads every published type; nor unless the
# served generation is a publish by this code: not before the first publish,
# not over a rollback a person chose, and not between a deploy and the chain
# that builds the new code, which would mix two versions of the models. Nor while
# `switching`: an intent later than that record is a switch that may have landed
# without its own, such as a rollback whose worker died in between.
SERVED = """
  select s.kind, r.git_sha,
    coalesce(s.detail->>'run_id', s.run_id::text) as run_id,
    exists (select from publish_intent i join run target on target.id = i.run_id
      where target.trigger <> 'bench' and i.requested_at > s.started_at) as switching
  from run_step s join run r on r.id = s.run_id
  where r.trigger <> 'bench' and s.status = 'passed'
    and s.kind in ('publish', 'rollback')
  order by s.started_at desc nulls last, s.id desc limit 1
"""
ASK = f"""
with served as ({SERVED}), due as (
  select change.type, change.version from record_publish_change change
  where change.version > change.served_version
    and (change.version > change.requested_version or (
      select r.status from job_request q join run r on r.id = q.run_id
      where q.job = %(job)s and q.args->>'type' = change.type
      order by q.requested_at desc, q.id desc limit 1) = 'skipped')
    and change.changed_at <= clock_timestamp() - make_interval(secs => %(quiet)s)
    and not exists (select 1 from job_request q
      where q.job in (%(job)s, 'chain') and q.completed_at is null)
    and not exists (select 1 from run r where r.job = %(job)s
      and r.started_at > clock_timestamp() - make_interval(secs => %(gap)s))
    and exists (select 1 from served
      where served.kind = 'publish' and served.git_sha = %(git_sha)s
        and not served.switching)
  order by change.changed_at, change.type
  limit 1
  for update of change skip locked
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


def request_due(connection: records.Connection, git_sha: str) -> bool:
    """Asks for one run of the type whose saved records waited longest, once it
    has been quiet, and says whether it did. git_sha is the worker's code."""
    with connection.transaction():
        asked = connection.execute(
            ASK,
            {
                "job": JOB,
                "quiet": QUIET_SECONDS,
                "gap": GAP_SECONDS,
                "git_sha": git_sha,
            },
        ).fetchone()
    return asked is not None


def listen(connection: records.Connection) -> None:
    connection.execute(f"listen {CHANNEL}")


def wait_for_save(connection: records.Connection, seconds: float) -> None:
    """Sleeps up to seconds, or until a save commits and has been quiet."""
    for _notification in connection.notifies(timeout=seconds, stop_after=1):
        time.sleep(QUIET_SECONDS)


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
    # Asked for when a publish by this code was served; a rollback or a deploy
    # since then leaves the save to the next chain. So does a switch that was
    # never recorded, which its intent or the warehouse itself tells.
    served = context.connection.execute(SERVED).fetchone()
    if (
        served is None
        or tuple(served[:2]) != ("publish", context.git_sha)
        or served[3]
        or context.warehouse.current_run() != served[2]
    ):
        raise ValueError(
            "records_refresh: the served generation is a rollback, another code "
            "version's build or a switch that was never recorded; the next chain "
            "serves the save"
        )
    # As the chain asks before it loads: a refusal here costs seconds.
    context.warehouse.refuse_unreadable_served_generation()
    # What reads the type may read other sources too, as the last load left
    # them, so that load must have ended, as for a chain's skip_load.
    load.refuse_unless_complete(
        context,
        field=f"records_refresh.{name}",
        suggestion="Run the chain: it loads every source, and serves the save.",
    )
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
        # Switches on views over the sealed Parquet at once; the tables, which
        # copy every mart, follow while the save is already served.
        publish.run(context, alerts=False, tables_later=True)
        load.mark_records_served(context)
        serving_tables.after_publish(context)
    except Exception:
        # As in a chain: a failed build's rows are judged, for a later run
        # builds on them.
        if stage == "transform":
            policy_tag_lineage.record_failed_build(context)
        raise
    finally:
        context.args = arguments
