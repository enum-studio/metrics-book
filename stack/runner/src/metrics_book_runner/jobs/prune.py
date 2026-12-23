"""Apply reviewed git drop entries after a successful build, publish and catalog."""

import os
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.warehouse_drops import load_drops
from metrics_book.record_publish import published_types
from metrics_book.templates import TemplateError
from metrics_book.templates.paths import project_path
from metrics_book_runner import artifacts
from metrics_book_runner.context import JobContext
from metrics_book_runner.feed_read import apps_with_feeds
from metrics_book_runner.jobs.load import find_packages
from metrics_book_runner.warehouses import PrunePlan, WarehouseError
from metrics_book_runner.warehouses.pruning import PruneApplyError


class PruneError(Exception):
    pass


def project_evidence(root: Path) -> dict[str, object]:
    texts: dict[str, object] = {}
    skipped: list[str] = []
    unreadable: set[str] = set()
    paths = [root / "transform/dbt_project.yml"]

    def walk_error(error: OSError) -> None:
        unreadable.add(Path(str(error.filename)).relative_to(root).as_posix())

    for folder in ("jobs", "pipelines"):
        try:
            directory = project_path(root, folder)
            if not directory.exists():
                continue
            for parent, directories, files in os.walk(directory, onerror=walk_error):
                for name in directories:
                    if (Path(parent) / name).is_symlink():
                        unreadable.add(
                            (Path(parent) / name).relative_to(root).as_posix()
                        )
                paths.extend(Path(parent) / name for name in files)
        except TemplateError:
            unreadable.add(folder)
    for path in paths:
        relative = path.relative_to(root).as_posix()
        try:
            data = artifacts.read_file(project_path(root, relative))
        except (artifacts.ArtifactError, TemplateError, OSError):
            unreadable.add(relative)
            continue
        if data.startswith((b"\xff\xfe", b"\xfe\xff")):
            text = data.decode("utf-16", errors="replace")
        elif b"\0" in data:
            skipped.append(relative)
            continue
        else:
            text = data.decode("utf-8", errors="replace")
        if relative == "transform/dbt_project.yml":
            try:
                configuration = parse_yaml(relative, text)
            except ProjectError:
                unreadable.add(relative)
                continue
            if not isinstance(configuration, Mapping):
                unreadable.add(relative)
                continue
            # Model configuration is already resolved in the saved manifest.
            texts[relative] = {
                key: configuration[key]
                for key in ("vars", "on-run-start", "on-run-end")
                if key in configuration
            }
        else:
            texts[relative] = text
    return {
        "project_files": texts,
        "skipped_files": tuple(sorted(skipped)),
        "unreadable_files": tuple(sorted(unreadable)),
    }


def live_run_sha(context: JobContext) -> str:
    context._confirm_locks("prune")
    row = context.connection.execute(
        "select trigger, git_sha from run where id = %s", (context.run_id,)
    ).fetchone()
    if row is None or row[0] == "bench":
        raise PruneError("prune_benchmark")
    if context.build_artifacts_uri != context.live_build_artifacts_uri:
        raise PruneError("prune_benchmark")
    return str(row[1])


def build_run(context: JobContext) -> str:
    if live_run_sha(context) != context.git_sha:
        raise PruneError("prune_stale_sha")
    latest_chain = context.connection.execute(
        "select status from run where job in ('chain', 'load') and "
        "git_sha=%s and trigger <> 'bench' "
        "order by started_at desc, id desc limit 1",
        (context.git_sha,),
    ).fetchone()
    if latest_chain == ("failed",):
        raise PruneError("prune_newer_failed_chain")
    built = context.connection.execute(
        "select r.id::text from run r join run_step s on s.run_id = r.id "
        "where s.kind = 'dbt_build' and s.name = 'dbt build' and r.trigger <> 'bench' "
        "order by (r.id = %s) desc, r.started_at desc, s.id desc limit 1",
        (context.run_id,),
    ).fetchone()
    if built is None:
        raise PruneError("prune_missing_build")
    run_id = str(built[0])
    _, status, sha, _, _, _, _ = artifacts.build_evidence(context, run_id)
    published = context.connection.execute(
        "select status from run_step where run_id = %s "
        "and kind = 'publish' and name = 'publish' "
        "order by id desc limit 1",
        (run_id,),
    ).fetchone()
    catalog = context.connection.execute(
        "select status from catalog_sync where run_id = %s and git_sha = %s "
        "and finished_at is not null order by started_at desc, id desc limit 1",
        (run_id, context.git_sha),
    ).fetchone()
    if (
        status != "passed"
        or sha != context.git_sha
        or published != ("passed",)
        or catalog not in (("passed",), ("skipped",))
    ):
        raise PruneError("prune_requires_build_publish_catalog")
    return run_id


def plan_prune(context: JobContext) -> tuple[PrunePlan, ...]:
    run_id = build_run(context)
    entries = load_drops(context.project.root)
    applied = {
        row[0]
        for row in context.connection.execute(
            "select s.detail->>'id' from run_step s join run r on r.id=s.run_id "
            "where s.kind='prune' and s.status='passed' "
            "and s.detail->>'outcome'='applied' and r.trigger <> 'bench'"
        ).fetchall()
    }
    entries = tuple(entry for entry in entries if entry.id not in applied)
    if not entries:
        return ()
    active = frozenset(find_packages(context.project.root / "pipelines"))
    if published_types(context.project.root):
        active |= {"records"}
    active |= {app.name for app in apps_with_feeds(context.project.root)}
    try:
        current = artifacts.read_run_manifest(
            context, run_id, current=True, published=True
        )
    except artifacts.ArtifactError:
        return tuple(
            PrunePlan(entry, (), (), (("prune_manifest", entry.id),), {}, active)
            for entry in entries
        )
    current = {
        **current,
        **project_evidence(context.project.root),
        "published_record_types": tuple(sorted(published_types(context.project.root))),
    }
    return tuple(
        context.warehouse.plan_prune(entry, current, active) for entry in entries
    )


def retained_schema_detail(plan: PrunePlan) -> dict[str, object]:
    return (
        {
            "retained_schemas": plan.retained_schemas,
            "suggestion": "Inspect retained schemas; a person may drop them manually.",
        }
        if plan.retained_schemas
        else {}
    )


def run(context: JobContext) -> None:
    if set(context.args) - {"dry_run"} or not isinstance(
        context.args.get("dry_run", False), bool
    ):
        raise PruneError("prune accepts only the boolean dry_run argument")
    live_run_sha(context)
    started_at, start = datetime.now(UTC), time.monotonic()
    dry_run = bool(context.args.get("dry_run", False))
    pruned = context.warehouse.prune_published(dry_run=dry_run)
    if (
        pruned.removed
        or pruned.leased
        or pruned.waiting
        or pruned.orphans
        or pruned.leased_orphans
    ):
        context.record_step(
            "prune published generations",
            "prune",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status="passed",
            detail={
                "outcome": "planned"
                if dry_run
                else ("retired" if pruned.removed or pruned.orphans else "retained"),
                "run_ids": pruned.removed,
                "leased_run_ids": pruned.leased,
                "waiting_run_ids": pruned.waiting,
                "orphan_schemas": pruned.orphans,
                "leased_orphan_schemas": pruned.leased_orphans,
            },
        )
    plans = plan_prune(context)
    if not plans:
        context.record_step(
            "prune",
            "prune",
            started_at=started_at,
            wall_ms=0,
            status="passed",
            detail={"outcome": "nothing_pending"},
        )
    for plan in plans:
        context.record_step(
            "prune plan",
            "prune",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status="passed",
            detail={
                "id": plan.entry.id,
                "schemas": plan.entry.schemas,
                "relations": plan.entry.relations,
                "statements": plan.statements,
                "skipped_files": plan.current.get("skipped_files", ()),
                "exclusions": [
                    {"reason": reason, "object": obj} for reason, obj in plan.exclusions
                ],
                **retained_schema_detail(plan),
            },
        )
        if context.args.get("dry_run", False) or plan.exclusions:
            continue
        try:
            context.warehouse.apply_prune(plan)
        except WarehouseError as error:
            if str(error) == "prune_locks":
                raise
            if isinstance(error, PruneApplyError):
                # The warehouse checkpoints nontransactional calls before issuing them.
                continue
            context.record_step(
                "prune outcome",
                "prune",
                started_at=started_at,
                wall_ms=round((time.monotonic() - start) * 1000),
                status="passed",
                detail={
                    "id": plan.entry.id,
                    "outcome": "waiting",
                    "exclusions": [{"reason": str(error), "object": plan.entry.id}],
                },
            )
            continue
        try:
            context.record_step(
                "prune outcome",
                "prune",
                started_at=started_at,
                wall_ms=round((time.monotonic() - start) * 1000),
                status="passed",
                detail={
                    "id": plan.entry.id,
                    "outcome": "applied",
                    "statements": plan.statements,
                    **retained_schema_detail(plan),
                },
            )
        except Exception as error:
            raise PruneError(
                "prune_commit_uncertain: warehouse commit succeeded but "
                "the application record failed; inspect the next plan"
            ) from error
