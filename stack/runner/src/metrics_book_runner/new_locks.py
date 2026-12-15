"""Stops a run before publish when it would lock columns readers use today.

The lineage step flags each column whose tags it cannot account for, and every
data exit refuses a flagged column to everyone. A run that flags a column the
served run answered would take working pages down the moment it is published.
The run fails instead, the served generation stays, and the run's error names
the column, the cause and the fix
(docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1).

Keeping the served generation is only safe while it shows nothing the new run
would protect. So the run is published, locks and all, unless the served run was
judged by this build of the check under declarations that protect no less: no
column has gained a tag since, none has lost a declassify, and no mart column is
gone. Any doubt publishes too. A lock can only deny, so the pages it stops are the
lesser harm. One protection stays out of sight: a column that keeps its name while
its SQL hides the values it showed. Tagging it releases the run.
"""

import hashlib
from collections import Counter
from collections.abc import Iterator, Mapping
from functools import cache
from importlib.metadata import version
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

import metrics_book
import metrics_book_runner
from metrics_book.output.codes import POLICY_TAGS_NEW_LOCKS_HELD
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project.column_tags import declared_columns
from metrics_book_runner.catalog.policy_tags import Flags
from metrics_book_runner.context import JobContext

# How many columns an error names.
NAMED = 5
# What each reader is called, by the kind its id starts with.
KINDS = {"dimension": "field", "metric": "metric", "report": "page", "sync": "sync"}

Declarations = dict[str, dict[str, list[str]]]


def declarations(
    manifest: Mapping[str, Any], policies: Mapping[str, Any]
) -> Declarations:
    """What each source and node column declares, by unique id and column: the
    tags it carries and those it declassifies. A column with neither is left
    out."""
    found: Declarations = {}
    for section in ("sources", "nodes"):
        for id, owner in (manifest.get(section) or {}).items():
            for key, (_, tags, reasons) in declared_columns(owner, policies).items():
                if tags or reasons:
                    found[f"{id}.{key}"] = {
                        "tags": sorted(tags),
                        "declassify": sorted(reasons),
                    }
    return found


def check_detail(
    manifest: Mapping[str, Any], policies: Mapping[str, Any]
) -> dict[str, object]:
    """What the lineage step records for a later run to compare itself with."""
    return {"core": check_build(), "declared": declarations(manifest, policies)}


@cache
def check_build() -> str:
    """Which build of the core judged a run. A stack built between releases
    keeps its version, so the code itself is counted, and the SQL parser the
    traces rest on."""
    digest = hashlib.sha256(version("sqlglot").encode())
    for package in (metrics_book, metrics_book_runner):
        root = Path(str(package.__file__)).parent
        for file in sorted(root.rglob("*.py")):
            digest.update(f"{file.relative_to(root)}\0".encode())
            digest.update(hashlib.sha256(file.read_bytes()).digest())
    return f"{metrics_book.__version__}+{digest.hexdigest()[:16]}"


def protects_more(declared: Declarations, served: Declarations) -> bool:
    """Whether a column has gained a tag or lost a declassify since the served
    run. A tag on a new column counts: the served run may show its values by
    another path."""
    none: dict[str, list[str]] = {"tags": [], "declassify": []}
    return any(
        set(now["tags"]) - set(served.get(column, none)["tags"])
        for column, now in declared.items()
    ) or any(
        set(before["declassify"]) - set(declared.get(column, none)["declassify"])
        for column, before in served.items()
    )


def refuse_new_locks(
    context: JobContext, flags: Flags, detail: Mapping[str, Any]
) -> None:
    """Raises when publishing this run would lock a column the served run
    answers and something reads. `detail` is this run's check_detail. The run's
    own record is already written, so a later run knows what this one built."""
    if not flags:
        return
    served = _served_run(context)
    if served is None:
        return
    run, core, declared = served
    if core != detail["core"] or protects_more(detail["declared"], declared):
        return
    readers = _readers(context, run, flags)
    if not readers:
        return
    refusals = list(_refusals(flags, readers))
    more = len(readers) - NAMED
    raise RefusalError(
        refusals,
        f"{POLICY_TAGS_NEW_LOCKS_HELD}: this run was not published, and run {run} "
        f"still serves. Publishing would lock {len(readers)} "
        f"{'column' if len(readers) == 1 else 'columns'} that readers use now. "
        # One new tag releases the run, with the locks that are left.
        + ("Fix them all in one change. " if len(readers) > 1 else "")
        + " ".join(
            f"{each.field}: {each.rule} {each.suggestion}" for each in refusals[:NAMED]
        )
        + (
            f" And {more} more, in policy_tag_lineage_flag for run {context.run_id}."
            if more > 0
            else ""
        ),
    )


def _refusals(flags: Flags, readers: Mapping[str, list[str]]) -> Iterator[Refusal]:
    for id, names in readers.items():
        by_tag = flags[id]
        tag = min(by_tag)
        yield Refusal(
            POLICY_TAGS_NEW_LOCKS_HELD,
            id.partition(":")[2],
            ", ".join(sorted(by_tag)),
            f"It may hold {', '.join(sorted(by_tag))} from {by_tag[tag]['origin']}, "
            f"and is read by {_counted(names)}.",
            str(by_tag[tag]["suggestion"]),
        )


def _counted(names: list[str]) -> str:
    """How many readers of each kind. Their names stay out of the error: those
    who see it may not all see every page."""
    kinds = Counter(name.partition(":")[0] for name in names)
    words = [
        f"{kinds[kind]} {word}{'' if kinds[kind] == 1 else 's'}"
        for kind, word in KINDS.items()
        if kinds[kind]
    ]
    return " and ".join(filter(None, [", ".join(words[:-1]), words[-1]]))


def _served_run(context: JobContext) -> tuple[str, str, Declarations] | None:
    """The one run that serves, with the core that judged it and what its
    columns declared. None when nothing serves, when a switch may be pending,
    when that run recorded neither, when it shows a mart column this run no longer
    builds, or when this run is a benchmark."""
    row = context.connection.execute(
        SERVED, {"run": context.run_id, "step": "policy_tag_lineage"}
    ).fetchone()
    if row is None or not isinstance(row[1], str) or not isinstance(row[2], Mapping):
        return None
    return str(row[0]), row[1], dict(row[2])


# The run in force as lineage-flags.ts reads it (SERVED_RUN, RUNS_IN_FORCE).
SERVED = """
with served as (
  select case when s.kind = 'publish' then coalesce(s.detail->>'run_id', s.run_id::text)
              else s.detail->>'run_id' end as run_id, s.started_at as at
    from run_step s join run r on r.id = s.run_id
   where r.trigger <> 'bench' and s.status = 'passed'
     and s.kind in ('publish', 'rollback')
   order by s.started_at desc, s.id desc limit 1
)
select served.run_id, l.detail->>'core', l.detail->'declared'
  from served
  join policy_tag_lineage p on p.run_id::text = served.run_id and p.declares_tags
  join run_step l on l.run_id = p.run_id and l.kind = 'lineage'
   and l.name = %(step)s and l.status = 'passed'
 where not exists (
         -- A column this run builds in no mart: the served run still shows it.
         select from policy_tag_lineage_column c
          where c.run_id = p.run_id and c.relation is not null
            and not exists (select from policy_tag_lineage_column now
                             where now.run_id = %(run)s and now.node_id = c.node_id
                               and now.relation is not null))
   and not exists (select from publish_intent i join run r on r.id = i.run_id
                    where r.trigger <> 'bench' and i.requested_at > served.at)
   and not exists (select from run where id = %(run)s and trigger = 'bench')
 order by l.id desc limit 1
"""


def _readers(context: JobContext, run: str, flags: Flags) -> dict[str, list[str]]:
    """What each flag of this run would newly stop, by the flagged column's id:
    the fields, metrics, pages and syncs that read a column the served run
    answers. A flag that stops none is left out."""
    wanted = [
        {
            "id": id,
            "name": id.rpartition(".")[2].lower(),
            # One the step did not carry down stops every column of its name
            # (lineage-untagged.ts flagCounts).
            "own": all(each.get("carried") == "down" for each in by_tag.values()),
        }
        for id, by_tag in flags.items()
        if id.startswith("dbt_column:")
    ]
    found: dict[str, set[str]] = {}
    answered: set[str] = set()
    for id, same, reader in context.connection.execute(
        READERS, {"run": run, "flags": Jsonb(wanted)}
    ).fetchall():
        if same:
            answered.add(id)
        if reader is not None:
            found.setdefault(id, set()).add(reader)
    for sync in context.project.syncs:
        for column in sync.columns:
            id = f"dbt_column:{sync.model}.{column}"
            if id in answered:
                found.setdefault(id, set()).add(f"sync:{sync.name}")
    return {id: sorted(names) for id, names in sorted(found.items())}


# `answered` holds the columns the served run recorded and no flag of its own
# stops, by id or, where a flag was not carried down, by name. Each read starts
# at the fields that read such a column and follows what uses them.
READERS = """
with recursive stopped as (
  select f.node_id, lower(regexp_replace(f.node_id, '^.*[.]', '')) as name,
         exists (select from jsonb_each(f.detail) d
                  where d.value->>'carried' is distinct from 'down') as by_name
    from policy_tag_lineage_flag f
   where f.run_id = %(run)s and starts_with(f.node_id, 'dbt_column:')
), answered as (
  select c.node_id, lower(regexp_replace(c.node_id, '^.*[.]', '')) as name
    from policy_tag_lineage_column c
   where c.run_id = %(run)s and starts_with(c.node_id, 'dbt_column:')
     and not exists (
       select from stopped s
        where s.node_id = c.node_id
           or (s.by_name
               and s.name = lower(regexp_replace(c.node_id, '^.*[.]', ''))))
), locked as (
  select f.id, a.node_id
    from jsonb_to_recordset(%(flags)s) as f(id text, name text, own boolean)
    join answered a on a.node_id = f.id or (not f.own and a.name = f.name)
), reads (id, column_id, node) as (
  select l.id, l.node_id, e.child_id
    from locked l
    join catalog_edge e on e.edge_type = 'reads'
     and lower(e.parent_id) = lower(l.node_id)
  union
  select r.id, r.column_id, e.child_id
    from reads r join catalog_edge e on e.parent_id = r.node
   where e.edge_type <> 'contains'
     and split_part(e.child_id, ':', 1) in ('dimension', 'metric', 'report')
)
select l.id, l.node_id = l.id, r.node
  from locked l left join reads r on r.id = l.id and r.column_id = l.node_id
"""
