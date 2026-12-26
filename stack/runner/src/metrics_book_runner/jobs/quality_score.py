"""quality_score: the quality score after each run
(docs/specs/2026-11-30-quality-score.md, Q3 to Q5).

The jobs image build writes the in-git checks to `catalog/quality.json` under
the project root. This job fills in the measured and app checks, scores every
resource with the CLI's own arithmetic (`metrics_book.quality.score`) and
replaces `quality_score`, today's `quality_score_day` and `quality_project_day`
rows in one transaction, keeping 400 days of history.

What it measures, from the app database and the runner's own artefacts only:
- tests passing and models built, from the latest dbt build's recorded results;
- inputs and sources loaded within their freshness target, from the load times
  the catalog records and the 36-hour rule of page freshness, or a source's own
  declared `warn_after`; by the 36-hour rule a source that was asked and had no new
  rows counts from when it was asked, and a frozen source's recorded load is always
  within it;
- a metric's business owner, from `metric_owner`.

A measured check's `detail` is fixed phrasing with counts and hours only. No
dbt message, failing row, compiled SQL or data value reaches a row.
"""

import os
import re
import sys
import time
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from metrics_book.quality.score import DIMENSIONS, resource_scores, rollup
from metrics_book.text import cut
from metrics_book_runner.artifacts import (
    ArtifactError,
    build_evidence,
    read_document,
    read_json,
    root_directory,
    validate_manifest,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.records import Finished
from metrics_book_runner.report import Outcome, report

DOCUMENT = Path("catalog") / "quality.json"
FORMAT = 1
# The catalog node id's prefix of each kind the API stores.
NODE_PREFIX = {
    "metric": "metric",
    "dataset": "dataset",
    "model": "dbt_model",
    "source": "raw_table",
    "page": "page",
}
# apps/api/src/services/page-freshness.ts: INPUT_BEHIND_HOURS.
INPUT_BEHIND_HOURS = 36
RETENTION_DAYS = 400
# What a check row may carry; anything else a project wrote stays out.
CHECK_KEYS = (
    "dimension",
    "check",
    "points",
    "earned",
    "who",
    "file",
    "detail",
    "required",
    "origin",
)
PERIOD_HOURS = {"minute": 1 / 60, "hour": 1, "day": 24}
# Edges that only mention another node read nothing from it.
NOT_READ = ("mentions",)

# quality_score_label_check's limit, in characters.
LABEL_LIMIT = 300


@dataclass(frozen=True)
class Measures:
    """What the runner measured, keyed by catalog node id."""

    now: datetime
    # Node id -> (tests passing, tests run) in the latest build.
    tests: Mapping[str, tuple[int, int]] = field(default_factory=dict)
    # dbt_model ids built in the latest build; None when no build is recorded.
    built: frozenset[str] | None = None
    # raw_table id -> when it last loaded, as the catalog recorded it.
    loaded: Mapping[str, datetime] = field(default_factory=dict)
    # raw_table id -> when its source was last asked, where that brought no rows:
    # later than its load, and what its age counts from (catalog/freshness.py) unless
    # the source declares a target, which is how often it must bring rows.
    checked: Mapping[str, datetime] = field(default_factory=dict)
    # raw_table ids whose source says it is frozen (pipeline.yml).
    frozen: frozenset[str] = frozenset()
    # raw_table id -> its declared freshness target in hours.
    targets: Mapping[str, float] = field(default_factory=dict)
    # node id -> the node ids it reads, transitively.
    upstream: Mapping[str, frozenset[str]] = field(default_factory=dict)
    # Metric keys (<dataset>.<metric>) with an owner.
    owners: frozenset[str] = frozenset()


class QualityError(Exception):
    """A document the job cannot score; the message is a fixed code."""


def resource_identity(key: str, kind: str) -> tuple[str, str] | None:
    """quality.json's catalog id as the API's (resource_kind, resource_key), or
    None when the id's prefix is not the kind's."""
    prefix, _, rest = key.partition(":")
    if NODE_PREFIX.get(kind) != prefix or not rest:
        return None
    return kind, rest


def identified(
    resources: Iterable[Mapping[str, Any]],
) -> tuple[dict[tuple[str, str], Mapping[str, Any]], list[Mapping[str, Any]]]:
    """The resources by their (resource_kind, resource_key), and those whose
    catalog id does not match their kind."""
    found: dict[tuple[str, str], Mapping[str, Any]] = {}
    rejected = []
    for resource in resources:
        identity = resource_identity(resource["key"], resource["kind"])
        if identity is None:
            rejected.append(resource)
        else:
            found[identity] = resource
    return found, rejected


# --- measured checks ----------------------------------------------------------


def _hours(value: float) -> str:
    return str(round(value)) if value >= 1 else "less than 1"


def _target(value: float) -> str:
    return f"{value:g}"


def _tests(nodes: Iterable[str], measures: Measures) -> tuple[float, str]:
    passing = total = 0
    for node in nodes:
        done, run = measures.tests.get(node, (0, 0))
        passing, total = passing + done, total + run
    if total == 0:
        return 0.0, "no tests ran"
    return passing / total, f"{passing} of {total} tests passing"


def _within(node: str, measures: Measures) -> tuple[bool, float, float | None]:
    target = measures.targets.get(node, INPUT_BEHIND_HOURS)
    current = measures.loaded.get(node)
    if node not in measures.targets:
        current = measures.checked.get(node) or current
    if current is None:
        return False, target, None
    age = max((measures.now - current).total_seconds() / 3600, 0.0)
    return age <= target or node in measures.frozen, target, age


def measure(kind: str, node: str, check: str, measures: Measures) -> tuple[float, str]:
    """The share earned, 0 to 1, and fixed phrasing for one measured or app check."""
    upstream = measures.upstream.get(node, frozenset())
    if check == "business_owner":
        owned = node.partition(":")[2] in measures.owners
        return (1.0, "owner assigned") if owned else (0.0, "no owner assigned")
    if check == "tests_pass":
        if kind in ("model", "source"):
            return _tests([node], measures)
        return _tests(
            sorted(n for n in upstream if n.startswith("dbt_model:")), measures
        )
    if check == "built_in_last_run":
        if measures.built is None:
            return 0.0, "no build recorded"
        if node in measures.built:
            return 1.0, "built in the last run"
        return 0.0, "not built in the last run"
    if check == "loaded_within_target":
        fresh, target, age = _within(node, measures)
        if age is None:
            return 0.0, f"no load recorded, target {_target(target)} hours"
        if node in measures.frozen:
            return 1.0, f"frozen, loaded {_hours(age)} hours ago"
        if node in measures.checked and node not in measures.targets:
            return (
                1.0 if fresh else 0.0,
                f"no new rows, checked {_hours(age)} hours ago, "
                f"target {_target(target)}",
            )
        return (
            1.0 if fresh else 0.0,
            f"loaded {_hours(age)} hours ago, target {_target(target)}",
        )
    if check == "inputs_fresh":
        inputs = sorted(n for n in upstream if n.startswith("raw_table:"))
        if not inputs:
            if not upstream:
                return 0.0, "no inputs in the catalog lineage"
            return 1.0, "reads no loaded source"
        within = sum(1 for n in inputs if _within(n, measures)[0])
        # An input with no load recorded is not stale: say so apart.
        unknown = sum(1 for n in inputs if _within(n, measures)[2] is None)
        return (
            1.0 if within == len(inputs) else 0.0,
            f"{within} of {len(inputs)} inputs within their freshness target"
            + (f", {unknown} with no load recorded" if unknown else ""),
        )
    return 0.0, "not measured"


def fill(document: Mapping[str, Any], measures: Measures) -> dict[str, Any]:
    """The document with every measured and app check earned. Only those checks
    get a new detail; an in-git check keeps the CLI's."""
    resources = []
    for resource in document["resources"]:
        checks = []
        for check in resource["checks"]:
            if check["earned"] is not None:
                checks.append(check)
                continue
            earned, detail = measure(
                resource["kind"], resource["key"], check["check"], measures
            )
            checks.append({**check, "earned": earned, "detail": detail})
        resources.append({**resource, "checks": checks})
    return {**document, "resources": resources}


def dimensions(checks: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    found = []
    for name in DIMENSIONS:
        mine = [c for c in checks if c["dimension"] == name]
        if mine:
            found.append(
                {
                    "name": name,
                    "points": round(sum(c["points"] * c["earned"] for c in mine), 1),
                    "max": sum(c["points"] for c in mine),
                }
            )
    return found


def whole(value: float) -> int:
    """A score as the smallint column holds it, half away from zero."""
    return int(Decimal(str(value)).quantize(Decimal(1), rounding=ROUND_HALF_UP))


# --- what the runner recorded -------------------------------------------------


def _source_id(node: Mapping[str, Any]) -> str:
    schema, identifier = node.get("schema"), node.get("identifier") or node.get("name")
    return f"raw_table:{schema}.{identifier}".casefold()


def _catalog_id(unique_id: str, manifest: Mapping[str, Any]) -> str | None:
    if unique_id.startswith("model."):
        node = manifest["nodes"].get(unique_id)
        return None if node is None else f"dbt_model:{node['name']}"
    if unique_id.startswith("source."):
        source = manifest.get("sources", {}).get(unique_id)
        return None if source is None else _source_id(source)
    return None


def _attached(test: Mapping[str, Any]) -> str | None:
    attached = test.get("attached_node")
    if isinstance(attached, str):
        return attached
    upstream = (test.get("depends_on") or {}).get("nodes") or []
    return str(upstream[0]) if len(upstream) == 1 else None


def build_measures(
    manifest: Mapping[str, Any], results: Mapping[str, Any] | None
) -> tuple[dict[str, tuple[int, int]], frozenset[str] | None, dict[str, float]]:
    """Tests by the node they test, the models built and the sources' declared
    targets, from one build's manifest and run results. Only unique ids and
    statuses are read: never a message or a failing row."""
    targets: dict[str, float] = {}
    for source in manifest.get("sources", {}).values():
        freshness = source.get("freshness") or {}
        for name in ("warn_after", "error_after"):
            after = freshness.get(name)
            if (
                isinstance(after, Mapping)
                and type(after.get("count")) is int
                and after["count"] > 0
                and after.get("period") in PERIOD_HOURS
            ):
                targets[_source_id(source)] = (
                    after["count"] * PERIOD_HOURS[after["period"]]
                )
                break
    if results is None:
        return {}, frozenset(), targets
    tests: dict[str, tuple[int, int]] = {}
    # An ephemeral model is compiled into its readers and has no result of its
    # own: it counts as built when the build ran.
    built: set[str] = {
        f"dbt_model:{node['name']}"
        for unique_id, node in manifest["nodes"].items()
        if unique_id.startswith("model.")
        and isinstance(node, Mapping)
        and (node.get("config") or {}).get("materialized") == "ephemeral"
    }
    for result in results.get("results") or []:
        if not isinstance(result, Mapping):
            continue
        unique_id, status = result.get("unique_id"), result.get("status")
        if not isinstance(unique_id, str):
            continue
        if unique_id.startswith("model."):
            node = _catalog_id(unique_id, manifest)
            if node is not None and status == "success":
                built.add(node)
            continue
        test = manifest["nodes"].get(unique_id)
        if not unique_id.startswith("test.") or not isinstance(test, Mapping):
            continue
        attached = _attached(test)
        node = None if attached is None else _catalog_id(attached, manifest)
        if node is None:
            continue
        passing, total = tests.get(node, (0, 0))
        tests[node] = (passing + (status == "pass"), total + 1)
    return tests, frozenset(built), targets


def latest_build(
    context: JobContext,
) -> tuple[Mapping[str, Any], Mapping[str, Any] | None] | None:
    """The manifest and run results the latest dbt build saved, passed or
    failed, with the results a partial build carried; None when no build is
    recorded."""
    row = context.connection.execute(
        "select s.run_id::text from run_step s join run r on r.id = s.run_id "
        "where r.trigger <> 'bench' and s.kind = 'dbt_build' "
        "and s.name = 'dbt build' and s.detail ? 'artifact_sha256' "
        "order by s.id desc limit 1"
    ).fetchone()
    if row is None:
        return None
    run_id = str(row[0])
    step_id, status, sha, _, _, digest, _ = build_evidence(context, run_id)
    with root_directory(context) as root:
        document = read_document(root, f"{run_id}.json", private=True, digest=digest)
    if any(
        document.get(key) != expected
        for key, expected in (
            ("run_id", run_id),
            ("git_sha", sha),
            ("status", status),
            ("build_step_id", step_id),
        )
    ):
        raise ArtifactError("build evidence disagrees with its recorded run")
    manifest, results = document.get("manifest"), document.get("run_results")
    if not isinstance(manifest, dict):
        raise ArtifactError("build evidence has no manifest")
    validate_manifest(manifest)
    if not isinstance(results, dict):
        return manifest, None
    # A partial build carries the latest result of each node it skipped: a
    # model still counts as built, and its tests as run, where they last ran.
    carried = document.get("carried_results", [])
    if not isinstance(carried, list):
        raise ArtifactError("build evidence carries invalid results")
    return manifest, {**results, "results": [*(results.get("results") or []), *carried]}


def upstream_of(
    connection: psycopg.Connection[Any], starts: Iterable[str]
) -> dict[str, frozenset[str]]:
    """Every node each start reads, transitively, along the catalog's edges."""
    parents: dict[str, set[str]] = {}
    for child, parent in connection.execute(
        "select child_id, parent_id from catalog_edge where edge_type <> all(%s)",
        (list(NOT_READ),),
    ):
        parents.setdefault(child, set()).add(parent)
    found = {}
    for start in starts:
        seen: set[str] = set()
        queue = list(parents.get(start, ()))
        while queue:
            node = queue.pop()
            if node in seen or node == start:
                continue
            seen.add(node)
            queue += parents.get(node, ())
        found[start] = frozenset(seen)
    return found


def table_times(
    connection: psycopg.Connection[Any], recorded: str
) -> dict[str, datetime]:
    """When each raw table was `ingested_at` or `checked_at`, as the catalog says."""
    times = {}
    for node, text in connection.execute(
        "select id, attrs->>%(recorded)s::text from catalog_node "
        "where kind = 'raw_table' and attrs ? %(recorded)s::text",
        {"recorded": recorded},
    ):
        try:
            when = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
        except ValueError:
            continue
        times[node] = when if when.tzinfo else when.replace(tzinfo=UTC)
    return times


def frozen_tables(connection: psycopg.Connection[Any]) -> frozenset[str]:
    rows = connection.execute(
        "select id from catalog_node where kind = 'raw_table' "
        "and attrs @> '{\"frozen\": true}'::jsonb"
    ).fetchall()
    return frozenset(str(row[0]) for row in rows)


def metric_owners(connection: psycopg.Connection[Any]) -> frozenset[str]:
    """The metric keys with a business owner, never who it is: jobs_rw may read
    that column and no other of metric_owner."""
    rows = connection.execute("select metric_key from metric_owner").fetchall()
    return frozenset(str(row[0]) for row in rows)


def gather(context: JobContext, document: Mapping[str, Any]) -> Measures:
    connection = context.connection
    try:
        build = latest_build(context)
    except ArtifactError:
        print("mbr: quality.build_evidence_unreadable", file=sys.stderr)
        build = None
    tests, built, targets = (
        build_measures(*build) if build is not None else ({}, None, {})
    )
    return Measures(
        now=datetime.now(UTC),
        tests=tests,
        built=built,
        loaded=table_times(connection, "ingested_at"),
        checked=table_times(connection, "checked_at"),
        frozen=frozen_tables(connection),
        targets=targets,
        upstream=upstream_of(
            connection,
            [
                r["key"]
                for r in document["resources"]
                if r["kind"] in ("metric", "dataset")
            ],
        ),
        owners=metric_owners(connection),
    )


# --- writing ------------------------------------------------------------------


@dataclass
class Written:
    rows: list[dict[str, Any]] = field(default_factory=list)
    skipped: dict[str, int] = field(default_factory=dict)

    def skip(self, kind: str, code: str) -> None:
        # Fixed text: a key or a field may hold anything the project wrote.
        print(f"mbr: quality.skipped {kind} {code}", file=sys.stderr)
        self.skipped[code] = self.skipped.get(code, 0) + 1


def _refusal(error: psycopg.Error) -> str:
    constraint = error.diag.constraint_name
    if constraint and re.fullmatch(r"[a-z0-9_]{1,63}", constraint):
        return constraint
    return error.sqlstate or "refused"


def write(
    connection: psycopg.Connection[Any],
    document: Mapping[str, Any],
    scored: Sequence[Mapping[str, Any]],
    rejected: Sequence[Mapping[str, Any]] = (),
) -> Written:
    """Replace the scores, upsert today's history and keep 400 days, in one
    transaction. `scored` carries the score module's bare keys; `rejected` are
    resources whose catalog id does not match their kind. A row the database
    refuses is skipped and logged; the rest are written. When every row is
    refused it raises and nothing changes, so the scores of the last good run
    stand."""
    build_sha = document["build_sha"]
    by_key, _ = identified(document["resources"])
    written = Written()
    for resource in rejected:
        # The kind is the project's text: named only when it is known.
        known = resource["kind"] if resource["kind"] in NODE_PREFIX else "unknown"
        written.skip(known, "key_prefix")
    with connection.transaction():
        today = connection.execute("select (now() at time zone 'utc')::date").fetchone()
        assert today is not None
        for row in sorted(scored, key=lambda r: str(r["key"])):
            identity = (str(row["kind"]), str(row["key"]))
            resource = by_key[identity]
            checks = [
                {key: check[key] for key in CHECK_KEYS if key in check}
                for check in resource["checks"]
            ]
            try:
                with connection.transaction():
                    connection.execute(
                        "insert into quality_score (resource_kind, resource_key, "
                        "label, area, weight, score, documentation_score, dimensions, "
                        "checks, template_file, build_sha, computed_at) "
                        "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, now()) "
                        "on conflict (resource_kind, resource_key) do update set "
                        "label = excluded.label, area = excluded.area, "
                        "weight = excluded.weight, score = excluded.score, "
                        "documentation_score = excluded.documentation_score, "
                        "dimensions = excluded.dimensions, checks = excluded.checks, "
                        "template_file = excluded.template_file, "
                        "build_sha = excluded.build_sha, computed_at = now()",
                        (
                            *identity,
                            # A metric's label or a page's title, cut to
                            # quality_score_label_check's limit.
                            cut(resource["label"], LABEL_LIMIT),
                            resource["area"],
                            resource["weight"],
                            whole(row["score"]),
                            whole(row["documentation_score"]),
                            Jsonb(dimensions(checks)),
                            Jsonb(checks),
                            resource["template_file"],
                            build_sha,
                        ),
                    )
                    connection.execute(
                        "insert into quality_score_day (day, resource_kind, "
                        "resource_key, score, documentation_score, weight) "
                        "values (%s, %s, %s, %s, %s, %s) "
                        "on conflict (day, resource_kind, resource_key) do update set "
                        "score = excluded.score, "
                        "documentation_score = excluded.documentation_score, "
                        "weight = excluded.weight",
                        (
                            today[0],
                            *identity,
                            whole(row["score"]),
                            whole(row["documentation_score"]),
                            resource["weight"],
                        ),
                    )
            except (psycopg.errors.IntegrityError, psycopg.errors.DataError) as error:
                written.skip(identity[0], _refusal(error))
                continue
            written.rows.append({**row, "identity": identity})
        if (scored or rejected) and not written.rows:
            raise QualityError("quality.all_rows_refused")
        kinds = [r["identity"][0] for r in written.rows]
        keys = [r["identity"][1] for r in written.rows]
        # Resources that are gone leave the current scores and today's history.
        connection.execute(
            "delete from quality_score where (resource_kind, resource_key) "
            "not in (select * from unnest(%s::text[], %s::text[]))",
            (kinds, keys),
        )
        connection.execute(
            "delete from quality_score_day where day = %s and "
            "(resource_kind, resource_key) "
            "not in (select * from unnest(%s::text[], %s::text[]))",
            (today[0], kinds, keys),
        )
        if written.rows:
            # rollup counts poor resources from the whole-number scores the
            # API stores, and rounds the project score once.
            totals = rollup(document, written.rows)
            connection.execute(
                "insert into quality_project_day (day, score, documentation_score, "
                "type_scores, build_sha) values (%s, %s, %s, %s, %s) "
                "on conflict (day) do update set score = excluded.score, "
                "documentation_score = excluded.documentation_score, "
                "type_scores = excluded.type_scores, build_sha = excluded.build_sha",
                (
                    today[0],
                    whole(totals["project"]["score"]),
                    whole(totals["project"]["documentation_score"]),
                    Jsonb(totals["types"]),
                    build_sha,
                ),
            )
        else:
            connection.execute(
                "delete from quality_project_day where day = %s", (today[0],)
            )
        for statement in (
            "delete from quality_score_day where day <= %s::date - %s::integer",
            "delete from quality_project_day where day <= %s::date - %s::integer",
        ):
            connection.execute(statement, (today[0], RETENTION_DAYS))
    return written


# --- the job ------------------------------------------------------------------


def read_document_at(root: Path) -> dict[str, Any] | None:
    path = root / DOCUMENT
    if not path.is_file():
        return None
    try:
        document = read_json(path)
    except ArtifactError as error:
        raise QualityError("quality.document_unreadable") from error
    if document.get("format") != FORMAT or not isinstance(
        document.get("resources"), list
    ):
        raise QualityError("quality.document_format")
    if not isinstance(document.get("build_sha"), str):
        raise QualityError("quality.build_sha_invalid")
    return document


def score(context: JobContext) -> Written | None:
    """Scores the project and records the step: passed, or failed when the
    database refused any row (the rows it took stay). None when the image has
    no quality.json."""
    started, tick = datetime.now(UTC), time.monotonic()
    document = read_document_at(context.project.root)
    if document is None:
        # An image built before the core wrote quality.json: nothing to score,
        # and the scores of its last scored build stand.
        return None
    filled = fill(document, gather(context, document))
    # A run that lost its locks writes nothing: LockLost ends the job.
    context._confirm_locks("quality_score")
    by_identity, rejected = identified(filled["resources"])
    written = write(
        context.connection,
        filled,
        resource_scores({**filled, "resources": list(by_identity.values())}),
        rejected,
    )
    context.record_step(
        "quality_score",
        "ops",
        started_at=started,
        wall_ms=round((time.monotonic() - tick) * 1000),
        status="failed" if written.skipped else "passed",
        rows=len(written.rows),
        detail={"resources": len(written.rows), "skipped": written.skipped},
    )
    return written


def run(context: JobContext) -> None:
    written = score(context)
    if written is not None and written.skipped:
        raise QualityError("quality.rows_refused")


def after_run(context: JobContext) -> None:
    """The quality job as a post-step: a failure is recorded and logged, and
    never fails the run. Gatus hears of each outcome, so an endpoint that went
    down recovers."""
    if context.build_artifacts_uri != context.live_build_artifacts_uri:
        return
    if context.connection.execute(
        "select trigger from run where id = %s", (context.run_id,)
    ).fetchone() == ("bench",):
        return
    started, tick = datetime.now(UTC), time.monotonic()
    try:
        written = score(context)
    except Exception as error:
        code = str(error) if isinstance(error, QualityError) else "quality.failed"
        try:
            context.record_step(
                "quality_score",
                "ops",
                started_at=started,
                wall_ms=round((time.monotonic() - tick) * 1000),
                status="failed",
                detail={"code": code, "cause": type(error).__name__},
            )
        except Exception:
            # Fixed text only: a database exception can contain credentials.
            print("mbr: quality.report_failed", file=sys.stderr)
        else:
            print(f"mbr: {code}", file=sys.stderr)
        status: Finished = "failed"
    else:
        if written is None:
            return
        status = "failed" if written.skipped else "passed"
    report(
        Outcome(
            "quality_score", context.run_id, status, started, datetime.now(UTC), None
        ),
        os.environ,
    )
