"""policy_tag_lineage: the lineage check on this run's build, before publish.

Decision 1 of docs/specs/2026-11-28-column-policy-tags-and-masking.md. chain
runs load, transform, policy_tag_lineage, publish and catalog, so a
generation is never served before its flags exist. The step runs the lineage
check of `mb check` on the production manifest and the columns the warehouse
reports for this run's own build, and writes each column it refuses to
`policy_tag_lineage_flag`, keyed to the run, with one `policy_tag_lineage`
row saying it ran. It also writes every raw and dbt column of the build, with
the tags it declares, to `policy_tag_lineage_column`: a new tagged column is
masked from its first publish, not from the catalog sync after it. A mart's
columns also carry the relation publish serves it as, its dbt alias, so the
API finds the record of a relation a compiled plan reads. The API and the
sync read the tags and flags of the run they serve, and refuse a column the
run did not record.

A model that reads its own table, as an incremental one does, keeps rows that
earlier runs built, perhaps from other SQL. The step reads which tags those runs
recorded for the model since it was last rebuilt from scratch (earlier_tags),
and each of its columns must carry or declassify them too. A column that itself
carried the tag cannot declassify it until the next rebuild, and a model whose
rows no record explains may hold every tag.

A model this run did not build holds what its last build left, whatever the
project's files say now. Each of its columns keeps every tag that build, or a run
since, recorded for it, and no declassify clears one until a run builds the model.

dbt writes a model before it tests it, so a failed build leaves rows too. The
chain has the same check judge it (record_failed_build), and the run's own step
says what each column held. So it does for a build that passed and whose marts then
did not get into the lake. That is no lineage record: the database refuses one
for a failed build, no data exit reads the step, and publish refuses the run.

A failure raises, which fails the run before publish: the previous
generation keeps serving. So does a run that would lock a column readers use
today, where keeping that generation hides nothing (new_locks).
"""

import re
import sys
import tempfile
import time
from collections.abc import Collection, Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from types import MappingProxyType
from typing import Any

from psycopg.types.json import Jsonb

from metrics_book.output.refusal import RefusalError
from metrics_book.project.column_tags import (
    EVERY_COLUMN,
    Earlier,
    every_manifest_tag,
    own_tags,
    project_models,
)
from metrics_book.project.first_build import proves_first_build, replaces_dbt
from metrics_book.project.package_hooks import locked_revisions
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.semantic_source import read_semantic_source
from metrics_book_runner.artifacts import read_file, read_run_manifest
from metrics_book_runner.catalog.dbt import (
    KEPT_TRACES,
    generate_artifacts,
    keep_artifacts,
    mart_relations,
    read_artifacts,
    read_dbt,
)
from metrics_book_runner.catalog.policy_tags import (
    ColumnTags,
    Flags,
    apply_policy_tags,
    column_tags,
    lineage_flags,
)
from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.identity import share_directory
from metrics_book_runner.jobs.transform import BUILD_STEP, LAKE_FAILED
from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.new_locks import check_detail, refuse_new_locks
from metrics_book_runner.records import ROLLBACK_SWITCH_UNCERTAIN, STOPPED_MID_RUN
from metrics_book_runner.warehouses import manifest_mart_nodes

STEP = "policy_tag_lineage"
# What a failed build left, as a step of the run that failed.
FAILED_STEP = "policy_tag_lineage_failed_build"


@dataclass(frozen=True)
class Judged:
    """What the lineage check says of one build."""

    policies: Mapping[str, Any]
    # The manifest of the build itself, with the SQL dbt ran.
    built: Mapping[str, Any]
    declares: bool
    kept_rows: list[str]
    flags: Flags
    columns: ColumnTags
    relations: dict[str, str]
    # Column traces made and reused, over both passes: the graph's and the
    # check's.
    traced: int
    reused: int


def judge(context: JobContext, *, failed: bool = False) -> Judged:
    """Judges this run's own build, or with `failed` one that is never served."""
    policies = load_policy_tags(context.project.root)
    # The production manifest transform saved says whether any column
    # declares a tag. Where none does and none ever did, the check flags nothing
    # and dbt is not run.
    built = read_run_manifest(context, context.run_id, current=True, failed=failed)
    declares = declares_tags(built, policies) or _declared_before(context)
    kept_rows = keeps_rows(context, built)
    flags: Flags = {}
    columns: ColumnTags = {}
    relations: dict[str, str] = {}
    traced, reused = KEPT_TRACES.traced, KEPT_TRACES.reused
    if declares:
        with tempfile.TemporaryDirectory(prefix="mb_lineage_") as directory:
            root = Path(directory).resolve()
            share_directory(root)
            generate_artifacts(context, root, run_id=context.run_id, failed=failed)
            manifest, catalog = (
                read_artifacts(root) if failed else keep_artifacts(context, root)
            )
        sources = read_sources(
            context.project.root, context.warehouse, context.project.stack.schedules
        )
        graph = read_dbt(
            manifest, catalog, sources, context.warehouse.sql_dialect, KEPT_TRACES
        ).graph
        flags = lineage_flags(
            graph,
            manifest,
            catalog,
            policies,
            context.warehouse.sql_dialect,
            locked_revisions(context.project.root),
            KEPT_TRACES,
            earlier_tags(
                context,
                manifest,
                every_manifest_tag(manifest, policies),
                rebuilt_models(context, built, kept_rows),
                unbuilt_models(context, manifest),
                relation_types(catalog),
            ),
        )
        # Each column's declared tags, resolved as the catalog sync resolves
        # them for display (catalog.policy_tags.apply_policy_tags).
        _, blocks = read_semantic_source(context.project.root / "semantic", read_file)
        apply_policy_tags(graph, manifest, policies, blocks, flags=flags)
        columns = column_tags(graph)
        relations = mart_relations(manifest)
    return Judged(
        policies,
        built,
        declares,
        kept_rows,
        flags,
        columns,
        relations,
        KEPT_TRACES.traced - traced,
        KEPT_TRACES.reused - reused,
    )


def run(context: JobContext) -> None:
    started, tick = datetime.now(UTC), time.monotonic()
    found = judge(context)
    flags = found.flags
    if not holds_run_locks(context.connection, context.run_id, build_only=True):
        raise LockLost(STEP)
    write_flags(context, found.declares, flags, found.columns, found.relations)
    check = check_detail(found.built, found.policies)
    context.record_step(
        STEP,
        "lineage",
        started_at=started,
        wall_ms=int((time.monotonic() - tick) * 1000),
        status="passed",
        rows=len(flags),
        detail={
            "declares_tags": found.declares,
            "flagged": len(flags),
            "columns": len(found.columns),
            "traced": found.traced,
            "traces_reused": found.reused,
            # What a later run's earlier_tags reads: each model's table, and
            # the models whose tables hold rows from before this run.
            "tables": model_tables(found.built),
            "kept_rows": found.kept_rows,
            # Whether the rows this run only read were judged too. An older core's
            # selection took their tags from the files, and a project without
            # tags has nothing judged.
            "unbuilt_judged": found.declares,
            # What a later run compares itself with (new_locks).
            **check,
        },
    )
    started, tick = datetime.now(UTC), time.monotonic()
    try:
        refuse_new_locks(context, flags, check)
    except RefusalError as held:
        context.record_step(
            "new_locks",
            "lineage",
            started_at=started,
            wall_ms=int((time.monotonic() - tick) * 1000),
            status="failed",
            rows=len(held.refusals),
            detail={
                "code": held.refusals[0].code,
                # `mb ops doctor` shows it (ops-health.ts).
                "message": str(held),
                "columns": [each.field for each in held.refusals],
            },
        )
        raise


def record_failed_build(context: JobContext) -> None:
    """Says what the rows of this run's build may hold once transform failed, so the
    next commit's run knows them (earlier_tags): dbt failed, or it passed and the
    copy or a lake step after it failed. Where it cannot, such as for a
    build stopped before dbt wrote its results, no step says so and the rows
    may hold every tag. Nor is a selection judged: it read parents an earlier
    commit built, whose SQL this manifest does not hold. Never replaces the
    failure that ended the run."""
    started, tick = datetime.now(UTC), time.monotonic()
    try:
        build = context.connection.execute(
            "select status = 'failed' or detail ? %s, detail ? 'selection' "
            "from run_step where run_id = %s and kind = 'dbt_build' and name = %s "
            "order by id desc limit 1",
            (LAKE_FAILED, context.run_id, BUILD_STEP),
        ).fetchone()
        if build != (True, False):
            return
        found = judge(context, failed=True)
        detail: dict[str, object] = {
            "tables": model_tables(found.built),
            "kept_rows": found.kept_rows,
            "held": held_tags(found.flags, found.columns),
        }
        status = "passed"
    except Exception as error:
        # The type alone: a database error can quote a value.
        detail, status = {"cause": type(error).__name__}, "failed"
    try:
        context.record_step(
            FAILED_STEP,
            "lineage",
            started_at=started,
            wall_ms=int((time.monotonic() - tick) * 1000),
            status=status,
            detail=detail,
        )
    except Exception:
        # Fixed text only: a database exception can contain credentials.
        print(f"mbr: {FAILED_STEP}_not_recorded", file=sys.stderr)


def held_tags(flags: Flags, columns: ColumnTags) -> dict[str, dict[str, bool]]:
    """Each dbt column that may hold a tag, by node id: its tags, each with
    whether that is certain of the column itself (KEPT_TAGS)."""
    held: dict[str, dict[str, bool]] = {}
    for id, by_tag in flags.items():
        for tag, detail in by_tag.items():
            held.setdefault(id, {})[tag] = "rows" not in detail
    for id, (tags, unfit) in columns.items():
        for tag in (*tags, *unfit):
            held.setdefault(id, {})[tag] = True
    return {id: tags for id, tags in held.items() if id.startswith("dbt_column:")}


def declares_tags(manifest: Mapping[str, object], policies: Mapping[str, Any]) -> bool:
    """Whether any source or node of the manifest declares a policy tag."""
    sections = [manifest.get("sources"), manifest.get("nodes")]
    return any(
        isinstance(owner, Mapping) and own_tags(owner, policies)
        for section in sections
        if isinstance(section, Mapping)
        for owner in section.values()
    )


def _declared_before(context: JobContext) -> bool:
    """Whether a run before this one declared a tag. Rows it left may still hold
    the values, though no file names the tag any more."""
    row = context.connection.execute(
        "select exists (select from policy_tag_lineage where declares_tags)"
    ).fetchone()
    return row == (True,)


def keeps_rows(context: JobContext, manifest: Mapping[str, Any]) -> list[str]:
    """The project models this run built on top of rows they already had, by
    unique id. `manifest` is the build's own, whose compiled SQL dbt ran.

    A model left out was made from nothing. Its SQL does not read its own table,
    and one of these holds: it is a table or a view, dbt was told
    --full-refresh, dbt answered that it was no incremental run
    (proves_first_build), or it is a mart the served generation does not hold, and
    that generation is what a build starts its marts from. A project or package
    that replaces dbt's own materializations proves none of them. Any doubt
    keeps the model on the list."""
    (build,) = context.connection.execute(
        "select detail from run_step where run_id = %s and kind = 'dbt_build' "
        "and name = 'dbt build' order by id desc limit 1",
        (context.run_id,),
    ).fetchone() or ({},)
    marts = manifest_mart_nodes(manifest)
    served = _served_marts(context)
    if replaces_dbt(manifest):
        return sorted(project_models(manifest))
    kept = []
    for id, node in project_models(manifest).items():
        config = node.get("config") or {}
        sql = node.get("compiled_code")
        relation = str(node.get("relation_name") or "")
        if not isinstance(sql, str) or _names_table(sql, relation):
            kept.append(id)
            continue
        if config.get("materialized") in ("table", "view", "ephemeral"):
            continue
        if (
            build.get("full_refresh") is True
            and config.get("full_refresh") is not False
        ):
            continue
        if config.get("materialized") == "incremental" and proves_first_build(node):
            continue
        if served is None or id not in marts or marts[id] in served:
            kept.append(id)
    return sorted(kept)


def rebuilt_models(
    context: JobContext, manifest: Mapping[str, Any], kept_rows: Collection[str]
) -> set[str]:
    """The project models this run built from nothing. One its selection left
    out was not built: its table is as an earlier run left it."""
    return (_built(context) & project_models(manifest).keys()) - set(kept_rows)


def unbuilt_models(context: JobContext, manifest: Mapping[str, Any]) -> set[str]:
    """The project models this run did not build, whose tables and views are as
    an earlier run left them. An ephemeral model has neither."""
    return {
        id
        for id, node in project_models(manifest).items()
        if (node.get("config") or {}).get("materialized") != "ephemeral"
    } - _built(context)


def _built(context: JobContext) -> set[str]:
    """The models this run's dbt build wrote to the end, by unique id."""
    rows = context.connection.execute(
        "select name from run_step where run_id = %s and kind = 'dbt_model' "
        "and status = 'passed'",
        (context.run_id,),
    ).fetchall()
    return {str(id) for (id,) in rows}


def model_tables(manifest: Mapping[str, Any]) -> dict[str, str]:
    """The table of each project model, by unique id. A mart's is its alias: a
    warehouse may build the marts of each run in a schema of the run's own."""
    marts = manifest_mart_nodes(manifest)
    return {
        id: f"mart:{marts[id].lower()}"
        if id in marts
        else _plain(node["relation_name"])
        for id, node in project_models(manifest).items()
        if id in marts or node.get("relation_name")
    }


def _plain(text: str) -> str:
    """SQL or a relation in small letters, without quotes or spaced dots."""
    return re.sub(r"\s*\.\s*", ".", re.sub(r'["`]', "", text)).lower()


def _served_marts(context: JobContext) -> set[str] | None:
    """The marts of the generation this run's build started from, by relation;
    none before the first publish, and None where no publish step says."""
    run = context.warehouse.current_run()
    rows = context.connection.execute(
        "select s.detail->'marts' from run_step s join run r on r.id = s.run_id "
        "where s.kind = 'publish' and s.status = 'passed' and r.trigger <> 'bench' "
        "and (%(run)s::text is null "
        "or coalesce(s.detail->>'run_id', s.run_id::text) = %(run)s)",
        {"run": run},
    ).fetchall()
    if run is None:
        return None if rows else set()
    if not rows or not all(isinstance(marts, list) for (marts,) in rows):
        return None
    return {str(mart) for (marts,) in rows for mart in marts}


def _names_table(sql: str, relation: str) -> bool:
    """Whether SQL writes the schema and name of a relation anywhere."""
    if not relation:
        return True
    name = ".".join(_plain(relation).split(".")[-2:])
    return re.search(rf"(?<!\w){re.escape(name)}(?!\w)", _plain(sql)) is not None


def earlier_tags(
    context: JobContext,
    manifest: Mapping[str, Any],
    known: frozenset[str],
    rebuilt: Collection[str] = (),
    unbuilt: Collection[str] = (),
    existing: Mapping[str, str] = MappingProxyType({}),
) -> dict[str, Earlier]:
    """The tags the stored rows of each project model may hold from the runs
    that built them, by unique id. `rebuilt` names the models this run made
    from nothing, which hold no earlier rows. `unbuilt` names those it did not
    build, and `existing` gives the type of each relation the warehouse has.

    Rows are known from the last time the model built its present table from
    scratch. Each build since then gives each column the tags the column
    declared and those the lineage step flagged on it. A model with no such
    rebuild on record, with a build since then that left no lineage record, or
    whose table another model has built since, may hold any tag the project
    knows: that is what every core before 0.5.14 said of each model that reads
    its own table. Every build on record then says what its columns held. A
    recorded tag the project no longer knows stands for every tag.

    The rows of an unbuilt model are what its last build left (`Earlier.unbuilt`),
    and that build's lineage step judged them, those it kept included. So each
    column holds the tags that step recorded for it, and no rebuild from scratch
    has to be on record. One the warehouse still has as a view, though the project
    makes it a table now, may hold any tag."""
    models = {
        id: node for id, node in project_models(manifest).items() if id not in rebuilt
    }
    found: dict[str, Earlier] = {}
    for id, (unknown, _, recorded) in _recorded(context, manifest, models).items():
        name = models[id]["name"]
        tags: dict[str, str] = {}
        columns: dict[str, set[str]] = {}
        if unknown:
            tags = dict.fromkeys(known, _unexplained(name))
        for column, tag, certain in recorded:
            # A tag renamed or deleted since still marks what the rows hold.
            for each in _stands_for(tag, known):
                tags.setdefault(each, f"{name}.{column} in an earlier run")
                if certain:
                    columns.setdefault(column, set()).add(each)
        if tags:
            found[id] = Earlier(
                tags, {column: frozenset(held) for column, held in columns.items()}
            )
    left = {id: node for id, node in models.items() if id in unbuilt}
    if not left:
        return found
    for id, (unknown, trusted, recorded) in _recorded(
        context, manifest, left, existing, last_build=True
    ).items():
        name = left[id]["name"]
        rows: dict[str, dict[str, str]] = {}
        # A model that is a table now and still a view in the warehouse: the view
        # runs older SQL over the tables this run built, so no record of its last
        # build and no trace of today's SQL says what it shows.
        kind = (left[id].get("config") or {}).get("materialized")
        kept_view = "view" in existing.get(id, "").lower() and kind not in (
            "view",
            "external",
        )
        if unknown or kept_view:
            rows[EVERY_COLUMN] = dict.fromkeys(known, _unexplained(name))
        for column, tag, _ in recorded:
            for each in _stands_for(tag, known):
                rows.setdefault(column, {})[each] = f"{name}.{column} in an earlier run"
        table = "table" in existing.get(id, "").lower()
        stored = table and trusted and not unknown
        if rows or stored:
            before = found.get(id, Earlier({}, {}))
            found[id] = replace(before, unbuilt=rows, stored=stored)
    return found


def relation_types(catalog: Mapping[str, Any]) -> dict[str, str]:
    """The type dbt read for each node's relation, such as BASE TABLE or VIEW."""
    return {
        str(id): str((entry.get("metadata") or {}).get("type") or "")
        for id, entry in (catalog.get("nodes") or {}).items()
    }


def _stands_for(tag: str, known: Collection[str]) -> Collection[str]:
    """The tags a recorded one counts as: itself, or every tag the project knows
    where it no longer knows this one."""
    return (tag,) if tag in known or not known else known


def _unexplained(name: str) -> str:
    return f"{name} rows with no record of what built them"


def _recorded(
    context: JobContext,
    manifest: Mapping[str, Any],
    models: Mapping[str, Any],
    existing: Collection[str] = (),
    *,
    last_build: bool = False,
) -> dict[str, tuple[bool, bool, list[tuple[str, str, bool]]]]:
    """For each model, whether nothing on record explains some of its rows,
    whether the step of the build they count from judged all that build read, and
    what the runs that may have left them recorded: a column, a tag, and whether
    that is certain of the column. They count from its last rebuild from scratch,
    or with `last_build` from its last build of any kind."""
    marts, tables = manifest_mart_nodes(manifest), model_tables(manifest)
    ids = sorted(models)
    columns_of = [f"dbt_column:{models[id]['name']}.".lower() for id in ids]
    rows = context.connection.execute(
        KEPT_BUILDS,
        {
            "models": ids,
            "columns": columns_of,
            "tables": [tables.get(id) for id in ids],
            "marts": [id in marts for id in ids],
            "never": [
                (models[id].get("config") or {}).get("full_refresh") is False
                for id in ids
            ],
            "named": [
                str(models[id].get("alias") or "").lower() == models[id]["name"].lower()
                for id in ids
            ],
            "last_build": last_build,
            "run": context.run_id,
            "sha": context.git_sha,
            "stopped": STOPPED_MID_RUN,
            "uncertain": ROLLBACK_SWITCH_UNCERTAIN,
        },
    ).fetchall()
    recorded: dict[str, list[tuple[str, str, bool]]] = {}
    for id, column, tag, certain in context.connection.execute(
        KEPT_TAGS,
        {
            "models": ids,
            "columns": columns_of,
            "last_build": last_build,
            "kept": [id for id, _, runs, *_ in rows for _ in runs],
            "runs": [run for _, _, runs, *_ in rows for run in runs],
            "passed_over": [over for *_, overs in rows for over in overs],
        },
    ).fetchall():
        recorded.setdefault(id, []).append((column, tag, certain))
    return {
        id: (unknown or since is None, trusted, recorded.get(id, []))
        for id, since, _, unknown, trusted, overs in rows
        # A new model that no run has built, and that has no relation, has no
        # rows to speak of.
        if not last_build or id in existing or since or unknown or not all(overs)
    }


# For each model: when its stored rows were last rebuilt from scratch, the runs
# whose rows may still be there, and whether one of those left no record.
#
# A build starts its marts from the served generation, so only a run that may
# have been served leaves rows in a mart: it published, or it recorded the
# intent to (publish.record_intent). Any other model's table stays as the last
# build left it. A run that stopped mid-build has no build step or no model
# steps, so it may have built any of them (but see `building` and `unstarted`
# below). A whole build that lists no such model ran a commit without it, where
# another model may have had its table. A build without a lineage record counts
# as known only when a recorded one, or this run, ran the same commit. A failed
# build's own step (record_failed_build) speaks for that build alone: another
# run of its commit may have read other tables or taken another branch.
#
# A rebuild counts for the table the model has now: a model that takes over the
# name of another finds that one's rows. Each lineage step lists every model's
# table and the models that kept rows (keeps_rows). One from before 0.5.14 lists
# neither: there only a mart counts, whose relation its columns name, after a
# full refresh of the whole project. A rollback to a run before the rebuild
# brings the older rows back. Without a rebuild every build counts.
#
# With `last_build` any recorded build counts as a rebuild does, from nothing or
# not: its lineage step judged all the model's rows, so nothing before it says
# more. The table must still be the one the model has now. A run from before
# 0.5.14 names a mart's, and of any other model this asks that its table bears
# its own name, which dbt gives to no second model beside it.
#
# No record of another run of the commit explains such a model either: a build that
# nothing judged may have read tables an earlier commit left. `trusted` says
# whether the last build's own step judged those: a whole build read none, and an
# older core's selection took their tags from the files.
#
# A run that did not build the model left its rows alone. What its files declared
# still counts (`passed_over`): readers had those tags applied to the rows, and only
# a build may take them away. A passed lineage step that lists no model at all had a
# selection that matched none.
#
# A run that said it would build nothing, before dbt started, and whose dbt then
# passed, left every row alone too, with or without a lineage step (`idle`). Its
# `dbt select` step holds an empty `building`. One without that key, or where it is
# null, never said what it would build, and one that failed or stopped says nothing.
#
# A run that named what it would build, before dbt started, left every other model
# alone, however it ended (`building`). That counts at this run's own commit only:
# at another, a model of another name may have had this one's table. And a saved
# target's run that ended before it wrote down what it would build never started
# dbt (`unstarted`): each core that has such runs writes that first, null where dbt
# could not say. Its `records_load_started` step tells it from an older core's run.
#
# This runs before every publish, over every run on record. So what it asks of
# each run it asks once, not once for each model: `lineage` unpacks a step's
# detail once, `named` finds the marts an older core's columns name, `rollback`
# the runs a rollback may have returned to, and `taken` when another model last
# built into a model's table.
KEPT_BUILDS = """
with model as (
  select * from unnest(%(models)s::text[], %(columns)s::text[], %(tables)s::text[],
                       %(marts)s::boolean[], %(never)s::boolean[],
                       %(named)s::boolean[])
    as m(id, columns, "table", mart, never, named)
), lineage as (
  select run_id, detail ? 'tables' as lists, detail->'tables' as tables,
         detail->'kept_rows' as kept_rows,
         coalesce(detail->'unbuilt_judged' = 'true'::jsonb, false) as judges
    from run_step
   where kind = 'lineage' and status = 'passed'
     and name in ('policy_tag_lineage', 'policy_tag_lineage_failed_build')
), failed_build as (
  select run_id from run_step
   where kind = 'lineage' and status = 'passed'
     and name = 'policy_tag_lineage_failed_build' and detail ? 'held'
), attempt as (
  select r.id as run_id, r.git_sha, r.started_at, b.detail,
         coalesce(r.error = %(stopped)s, false) as stopped,
         exists (select from run_step p where p.kind = 'publish'
                  and p.status = 'passed'
                  and coalesce(p.detail->>'run_id', p.run_id::text) = r.id::text
                ) as published,
         exists (select from publish_intent i where i.run_id = r.id) as intended,
         exists (select from policy_tag_lineage l where l.run_id = r.id) as vouches,
         exists (select from failed_build f where f.run_id = r.id) as judged,
         exists (select from run_step s where s.run_id = r.id
                  and s.kind = 'dbt_model') as listed,
         coalesce(b.status = 'passed', false) and exists (
           select from run_step k where k.run_id = r.id and k.kind = 'dbt_build'
              and k.name = 'dbt select' and k.detail->'building' = '[]'::jsonb
         ) as idle,
         case when r.git_sha = %(sha)s then said.building end as building,
         r.job = 'records_refresh' and b.id is null and said.building is null
           and exists (select from run_step s where s.run_id = r.id
                        and s.kind = 'ops' and s.name = 'records_load_started')
           as unstarted
    from run r left join run_step b
      on b.run_id = r.id and b.kind = 'dbt_build' and b.name = 'dbt build'
    left join lateral (
      select k.detail->'building' as building from run_step k
       where k.run_id = r.id and k.kind = 'dbt_build' and k.name = 'dbt select'
         and (r.git_sha = %(sha)s or r.job = 'records_refresh')
       order by k.id desc limit 1) as said on true
   where r.trigger <> 'bench' and r.id <> %(run)s
     and (b.id is not null
          or (r.job in ('chain', 'transform', 'records_refresh')
              and r.status = 'failed'
              and (r.error = %(stopped)s
                   -- dbt ran, and its step could not be saved. A raw lake's copy
                   -- or a feed's tables that failed stopped nothing, so they say
                   -- nothing here. A step named after the app says it went on.
                   or (exists (select from run_step s where s.run_id = r.id)
                       and not exists (select from run_step s
                                        where s.run_id = r.id
                                          and s.status = 'failed'
                                          and s.name <> 'lake_raw_copy'
                                          and not (split_part(s.name, '.', 1)
                                              = 'feed_tables'
                                            and exists (select from run_step went
                                              where went.run_id = r.id
                                                and went.kind = 'ops'
                                                and starts_with(went.name,
                                                      'feed_tables.'))))))))
), built as (
  select model.id as model, model."table", model.mart, model.never, model.named,
         a.run_id, a.git_sha,
         a.started_at, a.detail, a.published, s.status,
         a.vouches and s.status is not null as vouches,
         (a.vouches or a.judged) and s.status is not null as recorded,
         s.status is not null or a.stopped or not (a.listed or a.vouches or a.idle)
           as wrote
    from model join attempt a on a.published or a.intended or not model.mart
    left join run_step s
      on s.run_id = a.run_id and s.kind = 'dbt_model' and s.name = model.id
   where s.status <> 'skipped'
      -- A selection may have left the model out, unless the run stopped while
      -- its models were written down.
      or (s.status is null
          and (a.stopped or not (a.listed or a.vouches or a.idle)
               or not a.detail ? 'selection')
          and not a.unstarted
          and not (coalesce(jsonb_typeof(a.building) = 'array', false)
                   and a.building <> '[]'::jsonb and not a.building ? model.id))
), named as (
  select distinct c.run_id, model.id as model
    from policy_tag_lineage_column c
    join model on model."table" = 'mart:' || lower(c.relation)
              and starts_with(lower(c.node_id), model.columns)
   where c.run_id in (select l.run_id from lineage l
                        join attempt a on a.run_id = l.run_id
                       where not l.lists
                         and (%(last_build)s
                              or (not a.detail ? 'selection'
                                  and a.detail->'full_refresh' = 'true'::jsonb)))
), rollback as materialized (
  select coalesce(k.started_at, kr.started_at) as at,
         (select max(t.started_at) from attempt t
           where t.run_id::text = k.detail->>'run_id') as target
    from run kr left join run_step k
      on k.run_id = kr.id and k.kind = 'rollback' and k.status = 'passed'
   where (k.id is not null or kr.error = %(uncertain)s) and kr.trigger <> 'bench'
), rebuild as (
  select b.model, max(b.started_at) as at,
         (array_agg(l.judges or not b.detail ? 'selection'
                    order by b.started_at desc))[1] as trusted
    from built b join lineage l on l.run_id = b.run_id
   where b.recorded and b.status = 'passed' and (b.published or not b.mart)
     and case when l.lists
              then l.tables->>b.model = b."table"
                   and (%(last_build)s or not l.kept_rows ? b.model)
              when %(last_build)s
              then case when b.mart
                        then (b.run_id, b.model) in (select run_id, model from named)
                        else b.named end
              else b.mart and not b.never and not b.detail ? 'selection'
                   and b.detail->'full_refresh' = 'true'::jsonb
                   and (b.run_id, b.model) in (select run_id, model from named)
              end
     and not (b.mart and exists (
           select from rollback r
            where r.at > b.started_at
              and (r.target is null or r.target < b.started_at)))
   group by b.model
), kept as (
  select b.model, b.run_id, b.recorded, b.wrote, b.git_sha,
         bool_or(b.vouches) over (partition by b.model, b.git_sha) as vouched
    from built b left join rebuild on rebuild.model = b.model
   where rebuild.at is null or b.started_at >= rebuild.at
), passed_over as (
  select model.id as model, a.run_id
    from model join attempt a
      on a.vouches and (a.published or a.intended or not model.mart)
    left join rebuild on rebuild.model = model.id
   where (rebuild.at is null or a.started_at >= rebuild.at)
     and not exists (select from built b
                      where b.model = model.id and b.run_id = a.run_id)
), left_by as (
  select model, array_agg(run_id order by run_id) filter (where recorded) as runs,
         array_agg(passed_over order by run_id) filter (where recorded) as overs,
         bool_or(not recorded
                 and ((%(last_build)s and wrote)
                      or (not vouched and git_sha is distinct from %(sha)s))) as unknown
    from (select model, run_id, recorded, wrote, vouched, git_sha,
                 false as passed_over
            from kept
          union all
          select model, run_id, true, false, true, null, true from passed_over) as each
   group by model
), taken as (
  select model.id as model, max(a.started_at) as at
    from lineage l join attempt a on a.run_id = l.run_id
   cross join jsonb_each_text(l.tables) as t(id, "table")
    join model on model."table" = t."table" and model.id <> t.id
   where a.published or a.intended or not model.mart
   group by model.id
)
select model.id, rebuild.at, coalesce(left_by.runs, '{}'),
       coalesce(left_by.unknown, false) or coalesce(taken.at > rebuild.at, false),
       coalesce(rebuild.trusted, false), coalesce(left_by.overs, '{}')
  from model left join rebuild on rebuild.model = model.id
  left join left_by on left_by.model = model.id
  left join taken on taken.model = model.id
"""

# Each column of a model with each tag it declared or was flagged with, and
# whether that is certain of the column itself. A flag for what kept rows may
# hold (`rows`, catalog/policy_tags.lineage_flags) is not, nor is one from
# before 0.5.14, when a model that reads its own table was flagged with every
# tag in the project: they say only that the model's rows may hold the tag.
#
# A lock on a model the run did not build counts as well: its rows held the tag, and
# they are still there after a build on top of them. Where that is not certain of
# the column it counts with `last_build` alone, so doubt about old rows ends with
# the next build.
#
# One statement answers for every model, each from its own runs (`kept`). A
# column is a model's where its node id starts with the model's, in any case:
# a name that holds a dot also counts for the model named as its first part.
# Equal text before the first dot follows from that, and lets Postgres hash the
# join instead of trying every model on every column.
KEPT_TAGS = """
with model as (
  select * from unnest(%(models)s::text[], %(columns)s::text[]) as m(id, columns)
), kept as (
  select distinct *
    from unnest(%(kept)s::text[], %(runs)s::uuid[], %(passed_over)s::boolean[])
      as k(model, run_id, passed_over)
), held as (
  select c.run_id, c.node_id, jsonb_array_elements_text(c.tags || c.unfit) as tag,
         true as certain
    from policy_tag_lineage_column c
   where c.run_id = any(%(runs)s::uuid[])
     and (c.tags <> '[]'::jsonb or c.unfit <> '[]'::jsonb)
  union all
  select f.run_id, f.node_id, t.tag,
         not coalesce(f.detail->t.tag ? 'rows', false)
         and f.run_id in (select l.run_id from run_step l
                           where l.kind = 'lineage' and l.name = 'policy_tag_lineage'
                             and l.detail ? 'tables')
    from policy_tag_lineage_flag f
    cross join jsonb_array_elements_text(f.tags) as t(tag)
   where f.run_id = any(%(runs)s::uuid[])
  union all
  select s.run_id, h.key, t.key, t.value = 'true'::jsonb
    from run_step s
    cross join jsonb_each(s.detail->'held') as h
    cross join jsonb_each(h.value) as t
   where s.run_id = any(%(runs)s::uuid[]) and s.kind = 'lineage'
     and s.name = 'policy_tag_lineage_failed_build' and s.status = 'passed'
)
select model.id, lower(substr(held.node_id, length(model.columns) + 1)), held.tag,
       bool_or(held.certain)
  from held
  join model on split_part(lower(held.node_id), '.', 1)
                = split_part(model.columns, '.', 1)
            and starts_with(lower(held.node_id), model.columns)
  join kept on kept.model = model.id and kept.run_id = held.run_id
   and (%(last_build)s or held.certain or not kept.passed_over)
 group by 1, 2, 3
 order by 1, 2, 3
"""


def write_flags(
    context: JobContext,
    declares: bool,
    flags: Flags,
    columns: ColumnTags,
    relations: Mapping[str, str],
) -> None:
    """The run's record, its columns' tags and its flags, in one statement.
    The jobs role may not insert them directly: policy_tag_lineage_record
    accepts only this run's own running step, once, before publish. The
    transaction names the step (metrics_book.step, migration 0100)."""
    with context.connection.transaction():
        context.connection.execute(
            "select set_config('metrics_book.step', %s, true)",
            (f"{STEP}:{context.run_id}",),
        )
        _record(context, declares, flags, columns, relations)


def column_rows(
    columns: ColumnTags, relations: Mapping[str, str]
) -> list[dict[str, object]]:
    """The record's row of each column: its node id, its tags, and for a
    mart's column the relation publish serves the mart as (mart_relations).
    The node id names the dbt model, as the catalog and `mb check` do; the
    relation is the name a compiled plan reads, which differs where the
    model sets an alias."""
    rows: list[dict[str, object]] = []
    for id, (tags, unfit) in sorted(columns.items()):
        row: dict[str, object] = {"node_id": id, "tags": tags, "unfit": unfit}
        kind, _, rest = id.partition(":")
        relation = relations.get(rest.partition(".")[0])
        if kind == "dbt_column" and relation is not None:
            row["relation"] = relation
        rows.append(row)
    return rows


def _record(
    context: JobContext,
    declares: bool,
    flags: Flags,
    columns: ColumnTags,
    relations: Mapping[str, str],
) -> None:
    context.connection.execute(
        "select policy_tag_lineage_record(%s, %s, %s, %s)",
        (
            context.run_id,
            declares,
            Jsonb(
                [
                    {
                        "node_id": id,
                        "tags": sorted(by_tag),
                        "detail": dict(sorted(by_tag.items())),
                    }
                    for id, by_tag in sorted(flags.items())
                ]
            ),
            Jsonb(column_rows(columns, relations)),
        ),
    )


def read_flags(context: JobContext) -> Flags | None:
    """The flags the lineage step wrote for this run, or None when it did not
    run for it (a catalog run on its own)."""
    connection = context.connection
    if (
        connection.execute(
            "select 1 from policy_tag_lineage where run_id = %s", (context.run_id,)
        ).fetchone()
        is None
    ):
        return None
    rows = connection.execute(
        "select node_id, detail from policy_tag_lineage_flag where run_id = %s "
        "order by node_id",
        (context.run_id,),
    ).fetchall()
    return {str(id): dict(detail) for id, detail in rows}
