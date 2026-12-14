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

A failure raises, which fails the run before publish: the previous
generation keeps serving.
"""

import tempfile
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

from metrics_book.project.column_tags import own_tags
from metrics_book.project.package_hooks import locked_revisions
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book.semantic_source import read_semantic_source
from metrics_book_runner.artifacts import read_file, read_run_manifest
from metrics_book_runner.catalog.dbt import (
    KEPT_TRACES,
    generate_artifacts,
    keep_artifacts,
    mart_relations,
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
from metrics_book_runner.lock import holds_run_locks

STEP = "policy_tag_lineage"


def run(context: JobContext) -> None:
    started, tick = datetime.now(UTC), time.monotonic()
    policies = load_policy_tags(context.project.root)
    # The production manifest transform saved says whether any column
    # declares a tag; without one the check flags nothing and dbt is not run.
    declares = declares_tags(
        read_run_manifest(context, context.run_id, current=True), policies
    )
    flags: Flags = {}
    columns: ColumnTags = {}
    relations: dict[str, str] = {}
    traced, reused = KEPT_TRACES.traced, KEPT_TRACES.reused
    if declares:
        with tempfile.TemporaryDirectory(prefix="mb_lineage_") as directory:
            root = Path(directory).resolve()
            share_directory(root)
            generate_artifacts(context, root, run_id=context.run_id)
            manifest, catalog = keep_artifacts(context, root)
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
        )
        # Each column's declared tags, resolved as the catalog sync resolves
        # them for display (catalog.policy_tags.apply_policy_tags).
        _, blocks = read_semantic_source(context.project.root / "semantic", read_file)
        apply_policy_tags(graph, manifest, policies, blocks, flags=flags)
        columns = column_tags(graph)
        relations = mart_relations(manifest)
    if not holds_run_locks(context.connection, context.run_id, build_only=True):
        raise LockLost(STEP)
    write_flags(context, declares, flags, columns, relations)
    context.record_step(
        STEP,
        "lineage",
        started_at=started,
        wall_ms=int((time.monotonic() - tick) * 1000),
        status="passed",
        rows=len(flags),
        detail={
            "declares_tags": declares,
            "flagged": len(flags),
            "columns": len(columns),
            # Two traces per model: the graph's and the check's.
            "traced": KEPT_TRACES.traced - traced,
            "traces_reused": KEPT_TRACES.reused - reused,
        },
    )


def declares_tags(manifest: Mapping[str, object], policies: Mapping[str, Any]) -> bool:
    """Whether any source or node of the manifest declares a policy tag."""
    sections = [manifest.get("sources"), manifest.get("nodes")]
    return any(
        isinstance(owner, Mapping) and own_tags(owner, policies)
        for section in sections
        if isinstance(section, Mapping)
        for owner in section.values()
    )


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
