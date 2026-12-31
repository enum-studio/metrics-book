"""transform: dbt build of the project's transform/, and a run step per model.

dbt reads the project from <project>/transform, which is read-only in the
jobs image, and writes everything else in the run's own temporary directory:
the profile, target/, logs/ and, on duckdb, a JSON profile per table model
(transform/macros/profiling.sql, which mb init writes). The project's packages
are already in transform/dbt_packages: the project's jobs image runs dbt deps
when it is built (stack/project/jobs.Dockerfile).

{"full_refresh": true} is dbt's --full-refresh: every incremental model the
run builds is built from nothing instead of added to, which is how a mart
whose column was removed or changed type is rebuilt.

A run builds the whole project unless its arguments name a part of it in
dbt's own selector syntax: {"select": "fct_orders+", "exclude": "tag:heavy"}.
The warehouse then serves the marts dbt skipped as the served generation has
them (apps/docs guides/operating.md, Build only what changed).

A selector that uses state: compares each model with what its data was built
from (baseline.py), whatever ran since. Where that is not known the run refuses
before it loads or builds anything, and names the command that builds
everything: a state: run never turns into a full one. It refuses too when
something that can change every model did, an on-run-start hook or an override of
one of dbt's own macros. Only a parse shows that, so a chain that loads parses the
project once before it does, in the `dbt compare` step.

Before every build but a benchmark's, the `dbt select` step asks dbt which nodes
the build will run and which differ from the baseline. The run prints the answer in
one line, records the nodes it is about to build, so a run that dies without results
leaves exactly those in doubt, and:

- adds the marts a sync sends to the selection, since a sync reads its mart's
  own build and tests;
- names each incremental model it adds to that changed, or that reads something
  that did, with the command that rebuilds it. dbt leaves the rows such a model
  has as they are.
"""

import hashlib
import json
import logging
import math
import re
import sys
import tempfile
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from metrics_book.dbt_dotenv import NO_DOTENV
from metrics_book.dbt_profile import write_profile
from metrics_book.output.codes import (
    PARTIAL_BUILD_SYNCED_MART_SKIPPED,
    PARTIAL_BUILD_VIEW_SKIPPED,
    TRANSFORM_FULL_REFRESH_INVALID,
    TRANSFORM_SELECTOR_INVALID,
)
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book_runner import baseline, dbt_select, records
from metrics_book_runner.artifacts import (
    ArtifactError,
    fields,
    model_source_path,
    read_json,
    save_manifest,
    statuses,
    validate_manifest,
)
from metrics_book_runner.baseline import SELECT_STEP, Baseline
from metrics_book_runner.catalog.graph import dbt_model_id
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.dbt_parse import KEPT_PARSE
from metrics_book_runner.dbt_select import EVALUATOR_PACKAGE
from metrics_book_runner.disk_floor import (
    FloorWatch,
    build_floor_bytes,
    refuse_if_below,
)
from metrics_book_runner.identity import share_directory
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseError,
    manifest_mart_nodes,
)

DBT = Path(sys.executable).with_name("dbt")
# The step publish looks for: a run's marts are served only once it passed.
BUILD_STEP = "dbt build"
# On that step, when dbt passed and its marts then did not get into the lake as
# publish seals it. Nothing of such a run is served, though the step passed.
LAKE_FAILED = "lake_failed"
# dbt projects branch on target.name; a run is production, never dev.
TARGET_NAME = "prod"
# Every status dbt gives a model (dbt.artifacts.schemas.results.RunStatus).
STATUSES = {
    "success": "passed",
    "error": "failed",
    "partial success": "failed",
    "skipped": "skipped",
    "no-op": "skipped",
    "reused": "skipped",
}
# Every status dbt gives a test (dbt.artifacts.schemas.results.TestStatus).
TEST_STATUSES = frozenset({"pass", "warn", "fail", "error", "skipped"})
# What dbt_test_result keeps of dbt's message, after redaction.
MESSAGE_LIMIT = 500
# dbt's own message for a failing or warning test: a count and the configured
# condition (dbt.task.test), never a value from the data.
FIXED_MESSAGE = re.compile(
    r"Got \d+ results?, configured to (fail|warn) if "
    r"(?:!=|<>|==|>=|<=|=|>|<) ?-?\d+(?:\.\d+)?"
)
# Postgres text refuses NUL, and UTF-8 has no lone surrogate.
UNSTORABLE = re.compile("[\x00\ud800-\udfff]")
# The comparison a chain makes before it loads. It is no dbt_build step: the runs
# after it take one for a build, and `dbt select` for a load that came to its end.
COMPARE_STEP = "dbt compare"
# The job arguments transform reads; a chain hands them to transform alone.
SELECTION_ARGUMENTS = ("select", "exclude")
# The manifest sections `dbt ls` lists nodes of.
LISTED_SECTIONS = (
    *baseline.BUILT_SECTIONS,
    *("sources", "exposures", "metrics", "semantic_models", "saved_queries"),
)
FULL_REFRESH_ARGUMENT = "full_refresh"
ARGUMENTS = (*SELECTION_ARGUMENTS, FULL_REFRESH_ARGUMENT)
# dbt's selector syntax (docs.getdbt.com, Node selection): methods such as
# tag: and state:, graph operators + and @, intersections with a comma,
# unions with a space, and wildcards. One argv element, never a shell word.
SELECTOR = re.compile(r"[A-Za-z0-9_.:+@*?,/\[\]-]+(?: [A-Za-z0-9_.:+@*?,/\[\]-]+)*")
SELECTOR_LIMIT = 1024
STATE_METHOD = "state:"
# What decides a node's config besides its own files. A baseline left by a core
# that recorded none per node counts only while these are the same.
PROJECT_FILES = ("dbt_project.yml", "packages.yml", "dependencies.yml")


def project_digest(context: JobContext) -> str:
    """A digest of the project files artifacts.state_baseline must share."""
    digest = hashlib.sha256()
    for name in PROJECT_FILES:
        path = context.project.root / "transform" / name
        digest.update(f"{name}\0".encode())
        digest.update(path.read_bytes() if path.is_file() else b"\0absent")
    return digest.hexdigest()


def selection(arguments: Mapping[str, object]) -> dict[str, str]:
    """The select and exclude arguments, each a selector in dbt's syntax.
    Other arguments are other jobs' (bench passes scale) and left alone."""
    chosen: dict[str, str] = {}
    for name in SELECTION_ARGUMENTS:
        if name not in arguments:
            continue
        value = arguments[name]
        if (
            not isinstance(value, str)
            or len(value) > SELECTOR_LIMIT
            or not SELECTOR.fullmatch(value)
            or any(part.startswith("-") for part in value.split(" "))
        ):
            measured = value if isinstance(value, str) else repr(value)
            raise RefusalError(
                [
                    Refusal(
                        TRANSFORM_SELECTOR_INVALID,
                        f"args.{name}",
                        measured[:256],
                        "A selector is one string in dbt's node selection syntax, "
                        f"at most {SELECTOR_LIMIT} characters, with no token "
                        "starting with '-'.",
                        'Use a selector such as "fct_orders+", "+fct_orders", '
                        '"stg_orders+,+fct_orders" or "state:modified+".',
                    )
                ],
                f"transform_selector_invalid: args.{name} is not a dbt selector",
                exit_code=2,
            )
        chosen[name] = value
    return chosen


def full_refresh(arguments: Mapping[str, object]) -> bool:
    """The full_refresh argument, a JSON boolean; absent is false."""
    value = arguments.get(FULL_REFRESH_ARGUMENT, False)
    if not isinstance(value, bool):
        raise RefusalError(
            [
                Refusal(
                    TRANSFORM_FULL_REFRESH_INVALID,
                    f"args.{FULL_REFRESH_ARGUMENT}",
                    repr(value)[:256],
                    "full_refresh is true or false.",
                    'Use --args \'{"full_refresh": true}\', with "select" to '
                    "rebuild a part of the project.",
                )
            ],
            f"{TRANSFORM_FULL_REFRESH_INVALID}: args.{FULL_REFRESH_ARGUMENT} "
            "is not true or false",
            exit_code=2,
        )
    return value


def uses_state(chosen: Mapping[str, str]) -> bool:
    return any(STATE_METHOD in value for value in chosen.values())


def compares(context: JobContext) -> bool:
    """Whether a later state: selector can compare with this run: not with a
    benchmark."""
    return not in_benchmark(context)


def in_benchmark(context: JobContext) -> bool:
    return context.build_artifacts_uri != context.live_build_artifacts_uri


def state_in_benchmark(chosen: Mapping[str, str]) -> RefusalError:
    name = next(name for name, value in chosen.items() if STATE_METHOD in value)
    return RefusalError(
        [
            Refusal(
                TRANSFORM_SELECTOR_INVALID,
                f"args.{name}",
                chosen[name][:256],
                "A benchmark builds in a warehouse of its own, where no earlier "
                "build is there for a state: selector to compare with.",
                'Name the models, such as "fct_orders+", or leave the selector out.',
            )
        ],
        f"{TRANSFORM_SELECTOR_INVALID}: args.{name} uses state: in a benchmark",
        exit_code=2,
    )


def find_baseline(context: JobContext, chosen: Mapping[str, str]) -> Baseline | None:
    """What the project's data was built from. A state: selector needs it, so
    without one the run refuses; any other run only gets to keep it."""
    if not compares(context):
        if uses_state(chosen):
            raise state_in_benchmark(chosen)
        return None
    try:
        return baseline.load(context, project_digest(context))
    except RefusalError:
        if uses_state(chosen):
            raise
        return None


def refuse_without_baseline(
    context: JobContext, arguments: Mapping[str, object]
) -> Baseline | None:
    """A chain asks this before it loads anything. Returns what a state: selector
    compares with, or None without one."""
    if uses_state(chosen := selection(arguments)):
        return find_baseline(context, chosen)
    return None


def refuse_changed_project(context: JobContext, start: Baseline) -> None:
    """A chain asks this last before it loads: whether something that can change
    every model did. The build's own select step asks again."""
    with workspace(context) as (run_dir, shared, environment):
        # The step's kind, dbt docs generate's, has no profiles folder of its own.
        del environment["MB_RUN_PROFILES_DIR"]
        answered = ask_dbt(
            context, COMPARE_STEP, "lineage", {}, start, run_dir, shared, environment
        )
        if refused := everything_changed(context, start, answered, run_dir):
            raise refuse_step(context, COMPARE_STEP, refused)


@dataclass(frozen=True)
class Plan:
    """What dbt said the build will run. None is dbt giving no answer: the
    build then counts as one that may touch every node."""

    flags: tuple[str, ...]
    selected: dict[str, object]
    # The baseline, unless something that can change every model did.
    start: Baseline | None = None
    building: tuple[str, ...] | None = None
    changed: tuple[str, ...] | None = None
    old_rows: tuple[str, ...] = ()
    # What changed itself, without what is downstream of it.
    changed_sql: tuple[str, ...] | None = None
    # The project as dbt parsed it for this answer.
    manifest: Mapping[str, Any] | None = None
    # Only for a build of no node: dbt warns that nothing matches, and a project's
    # warn_error would turn that into a failure. A build of a node keeps its warnings.
    quiet: tuple[str, ...] = ()
    quiet_environment: Mapping[str, str] | None = None


def rebuild_command(unique_id: str) -> str:
    arguments = {
        "select": f"{unique_id.split('.', 2)[2]}+",
        "full_refresh": True,
        "skip_load": True,
    }
    return f"mbr run chain --args '{json.dumps(arguments)}'"


def ask_dbt(
    context: JobContext,
    step: str,
    kind: str,
    queries: Mapping[str, Sequence[str]],
    start: Baseline | None,
    run_dir: Path,
    shared: Sequence[str],
    environment: Mapping[str, str],
) -> dict[str, Any]:
    """What dbt_select.py answers, in a step of its own."""
    answer = run_dir / "selected.json"
    request = run_dir / "select.json"
    request.write_text(
        json.dumps(
            {
                "argv": list(shared),
                "queries": queries,
                "answer": str(answer),
                "state": None
                if start is None
                else baseline.state_request(start, run_dir / "state"),
            }
        )
    )
    context.run_step(
        step,
        kind,
        [sys.executable, "-I", str(dbt_select.__file__), str(request)],
        environment,
    )
    return fields(
        read_json(answer),
        {
            "nodes": dict,
            "hooks_changed": bool,
            "overrides_changed": list,
            "quiet": str,
        },
    )


def everything_changed(
    context: JobContext,
    start: Baseline | None,
    answered: Mapping[str, Any],
    run_dir: Path,
    **nothing: str,
) -> RefusalError | None:
    """The refusal of a state: run when something that can change every model did."""
    if answered["hooks_changed"]:
        return baseline.hooks_changed(context, **nothing)
    macros = answered["overrides_changed"]
    if not macros or start is None:
        return None
    # The step runs the project's code, and these names go to Postgres: each must
    # be a macro of this run or of one that built the data, and no secret value.
    manifest = read_json(run_dir / "target" / "manifest.json")
    baseline.validate(manifest)
    known = {
        name
        for each in (manifest, start.marts.manifest, start.latest.manifest)
        for name in each["macros"]
    }
    if (
        len(macros) > len(known)
        or not all(isinstance(name, str) for name in macros)
        or not known.issuperset(macros)
    ):
        raise ArtifactError(f"{SELECT_STEP} named a macro no manifest has")
    if any(secret and secret in "\n".join(macros) for secret in context.secret_values):
        raise ArtifactError(f"{SELECT_STEP} named a secret value")
    return baseline.overrides_changed(context, macros, **nothing)


def refuse_step(context: JobContext, step: str, refused: RefusalError) -> RefusalError:
    """Marks the step that found what refuses the run as failed. A run without a
    build step or a failed one counts as a build nothing is known of
    (policy_tag_lineage.KEPT_BUILDS)."""
    record_detail(context, step, {"error": refused.refusals[0].code}, status="failed")
    return refused


def plan(
    context: JobContext,
    chosen: Mapping[str, str],
    start: Baseline | None,
    run_dir: Path,
    shared: Sequence[str],
    environment: Mapping[str, str],
) -> Plan:
    """Asks dbt what the selection names, in a step of its own, and completes
    it with the marts a sync sends."""
    excluded = [
        # The evaluator lints the project in mb check; nothing a run serves
        # reads it, and building it in every run doubled the nodes.
        "--exclude",
        f"package:{EVALUATOR_PACKAGE}",
    ]
    flags = [
        *excluded,
        # One more element of the same --exclude: dbt unions them.
        *([chosen["exclude"]] if "exclude" in chosen else []),
    ]
    record: dict[str, object] = dict(chosen)
    state = ["--state", str(run_dir / "state")]
    if uses_state(chosen):
        assert start is not None
        flags += state
        record["state_run_id"] = start.served
        if start.built != start.served:
            record["state_build_run_id"] = start.built
    if not chosen and in_benchmark(context):
        return Plan(tuple(flags), record)
    synced = sorted({sync.model for sync in context.project.syncs})
    asked = [*flags, *(["--select", chosen["select"]] if "select" in chosen else [])]
    final = list(asked)
    if "select" in chosen and synced:
        # dbt unions what a space separates. A model's id ends in its name.
        names = [model.split(".", 2)[2] for model in synced]
        final = [*flags, "--select", " ".join([chosen["select"], *names])]
    queries = {"asked": asked, "building": final}
    if start is not None:
        queries["changed"] = [*excluded, *state, "--select", "state:modified+"]
        folder = run_dir / "state"
        if start.views:
            folder /= dbt_select.VIEWS_FOLDER
        # A whole build asks too. One that fails skips views, and its bundle says
        # which of them still have the SQL they had (baseline.after_build).
        queries["changed_sql"] = [
            *excluded,
            *("--state", str(folder), "--select", "state:modified"),
        ]
    answered = ask_dbt(
        context,
        SELECT_STEP,
        "dbt_build",
        queries,
        start,
        run_dir,
        shared,
        environment,
    )
    # Before the build: a model's SQL can write files in this folder.
    KEPT_PARSE.keep(context, run_dir / "target")
    before = start
    if refused := everything_changed(
        context, start, answered, run_dir, nothing="Nothing was built."
    ):
        if uses_state(chosen):
            raise refuse_step(context, SELECT_STEP, refused)
        start = None
    if any(answered["nodes"].get(name) is None for name in ("asked", "building")):
        # The build reads the same flags and reports dbt's error as its own.
        return Plan(tuple(final), record, start)
    manifest = read_json(run_dir / "target" / "manifest.json")
    baseline.validate(manifest)
    found = {
        name: node_ids(context, manifest, answered["nodes"].get(name))
        for name in queries
    }
    building = found["building"]
    changed = None if start is None else found.get("changed")
    assert building is not None
    changed_sql: set[str] | None = None
    if start is not None and (own := found.get("changed_sql")) is not None:
        changed_sql = baseline.with_changed_sql(start, manifest, own)
    known = set(synced) & manifest_mart_nodes(manifest).keys()
    if chosen:
        try:
            refuse_synced_marts(sorted(known - set(building)))
        except RefusalError as refused:
            raise refuse_step(context, SELECT_STEP, refused) from None
        # A benchmark builds in an empty warehouse, where no view is left.
        if compares(context) and (before is not None or built_before(context)):
            left = baseline.left_out_views(before, manifest, building, changed_sql)
            if views := node_ids(context, manifest, left):
                # Without a comparison only a whole build gives the next run one.
                unknown = changed_sql is None
                whole = baseline.whole_command(context) if unknown else None
                raise refuse_step(
                    context, SELECT_STEP, skipped_views(chosen, views, whole)
                )
    if added := sorted(known - set(found["asked"] or ())):
        record["synced_marts_added"] = added
        print(f"transform: also building what a sync sends: {', '.join(added)}")
    old_rows: list[str] = []
    if before is not None and not context.args.get(FULL_REFRESH_ARGUMENT):
        old_rows = baseline.old_rows(before, manifest, building, changed)
    print(summary(manifest, building, changed), flush=True)
    for unique_id in old_rows:
        print(
            f"transform: incremental model {unique_id.split('.', 2)[2]}, or something "
            "it reads, changed. New rows use the new code; rows it already has stay "
            f"as they are. Rebuild it: {rebuild_command(unique_id)}",
            flush=True,
        )
    return Plan(
        tuple(final),
        record,
        start,
        tuple(building),
        None if changed is None else tuple(changed),
        tuple(old_rows),
        None if changed_sql is None else tuple(sorted(changed_sql)),
        manifest,
        # The answer comes from a process that ran the project's code: it names one
        # of three ways and gives no flag or variable of its own.
        *(() if building else dbt_select.QUIET.get(answered["quiet"], ())),
    )


def node_ids(
    context: JobContext, manifest: Mapping[str, Any], value: object
) -> list[str] | None:
    """The nodes dbt build runs among the ids the select step answered with. The
    step runs the project's code, and these ids go to Postgres and into a command
    people copy, so each must be one the manifest has, and none may carry a
    secret value. dbt also lists what is never built, such as a source."""
    if value is None:
        return None
    listed = {
        unique_id for name in LISTED_SECTIONS for unique_id in manifest.get(name) or ()
    }
    if (
        not isinstance(value, list)
        or len(value) > len(listed)
        or not all(isinstance(unique_id, str) for unique_id in value)
        or not listed.issuperset(value)
    ):
        raise ArtifactError("dbt select named a node the manifest does not have")
    built = {unique_id for unique_id, _ in baseline.built_nodes(manifest)}
    named = sorted(built.intersection(value))
    if any(secret and secret in "\n".join(named) for secret in context.secret_values):
        raise ArtifactError("dbt select named a secret value")
    return named


def summary(
    manifest: Mapping[str, Any],
    building: Collection[str],
    changed: Collection[str] | None,
) -> str:
    """One line: what differs from what the data was built from, and what runs."""
    models = {
        unique_id
        for unique_id, node in manifest["nodes"].items()
        if node.get("resource_type") == "model"
        and node.get("package_name") != EVALUATOR_PACKAGE
    }
    chosen = models & set(building)
    line = f"transform: building {len(chosen)} of {len(models)} models"
    if changed is not None:
        line += f"; {len(models & set(changed))} changed or are downstream of a change"
    return line


def stored_message(
    status: str, message: str | None, redact: Callable[[str], str]
) -> str | None:
    """What dbt_test_result keeps of dbt's message: only a `fail` or `warn` in
    dbt's fixed form, which holds no data. Anything else, such as an `error`
    whose database error quotes a value, is None; operators read it in the
    run's redacted dbt output."""
    if message is None or status not in ("fail", "warn"):
        return None
    kept = redact(UNSTORABLE.sub("", message))[:MESSAGE_LIMIT]
    fixed = FIXED_MESSAGE.fullmatch(kept)
    return kept if fixed is not None and fixed.group(1) == status else None


@contextmanager
def workspace(context: JobContext) -> Iterator[tuple[Path, list[str], dict[str, str]]]:
    """The run's own folder for dbt, the flags every dbt command shares, and their
    environment."""
    with tempfile.TemporaryDirectory(prefix=f"mbr_{context.run_id}_") as directory:
        run_dir = Path(directory).resolve()
        share_directory(run_dir)
        (run_dir / "profiles").mkdir()
        write_profile(run_dir, context.warehouse.dbt_target(), TARGET_NAME)
        shared = [
            "--target",
            TARGET_NAME,
            "--project-dir",
            str(context.project.root / "transform"),
            "--profiles-dir",
            str(run_dir),
            "--target-path",
            str(run_dir / "target"),
            "--log-path",
            str(run_dir / "logs"),
            # No limit: dbt compares a larger seed by its path and misses an edit.
            # Its variable for this is one dbt warns about as unknown.
            *("--maximum-seed-size-mib", "0"),
        ]
        environment = dbt_environment(context, run_dir)
        context.warehouse.refuse_unsafe_build_file()
        KEPT_PARSE.seed(context, run_dir / "target")
        yield run_dir, shared, environment


def run(context: JobContext) -> None:
    chosen = selection(context.args)
    from_scratch = full_refresh(context.args)
    start = find_baseline(context, chosen)
    with workspace(context) as (run_dir, shared, environment):
        # The generation this build's skipped marts come from.
        served = context.warehouse.current_run()
        carried_from = served if chosen else None
        planned = plan(context, chosen, start, run_dir, shared, environment)
        start = planned.start
        argv = [
            str(DBT),
            "build",
            *shared,
            *planned.flags,
            *planned.quiet,
            *(["--full-refresh"] if from_scratch else []),
        ]
        build_environment = {**environment, **(planned.quiet_environment or {})}
        built: dict[str, object] = {"project_digest": project_digest(context)}
        if chosen:
            built["selection"] = planned.selected
        if from_scratch:
            built[FULL_REFRESH_ARGUMENT] = True
        if planned.old_rows:
            built["incremental_code_changed"] = [
                {"model": unique_id, "rebuild": rebuild_command(unique_id)}
                for unique_id in planned.old_rows
            ]

        def describe(
            manifest: Mapping[str, Any], results: Mapping[str, str]
        ) -> Mapping[str, object]:
            return baseline.after_build(
                context.run_id,
                manifest,
                results,
                baseline.project_settings(context.project.root / "transform"),
                start=start,
                building=planned.building,
                changed=planned.changed,
                changed_sql=planned.changed_sql,
            )

        # Part of a project whose marts are served, but not known node by node,
        # leaves them unknown: only a whole build starts a baseline there. Where
        # no state: selector can compare, there is nothing to start.
        known = compares(context) and (
            start is not None or not chosen or served is None
        )
        # The build starts from the served marts, and ends with every mart in the
        # lake that publish seals.
        context.warehouse.prepare_lake(context, planned.manifest, planned.building)
        dbt_passed = False
        try:
            # The floor guards the disks dbt writes, before it starts and while
            # it runs (D14).
            disks = context.warehouse.build_disks()
            floor = build_floor_bytes()
            for disk in disks:
                refuse_if_below(disk, floor)
            record_detail(context, SELECT_STEP, {"building": planned.building})
            context.run_watched_step(
                BUILD_STEP,
                "dbt_build",
                argv,
                build_environment,
                watch=FloorWatch(disks, floor),
            )
            dbt_passed = True
            context.warehouse.fill_lake(context, run_dir / "target" / "manifest.json")
        except (
            StepFailed,
            StepRefusal,
            WarehouseError,
            ArtifactError,
            # A step over its time limit, a TimeoutError, is one too.
            OSError,
        ) as failed:
            if (
                start is not None
                and planned.building is None
                and isinstance(failed, StepFailed)
                and 0 < failed.exit_code < 128
                and not (run_dir / "target" / "run_results.json").exists()
            ):
                # dbt could not read the project, twice: no node ran, so what
                # the data was built from is what it was.
                built["nothing_built"] = True
            if dbt_passed:
                built[LAKE_FAILED] = True
            record_detail(context, BUILD_STEP, built)
            # dbt writes no results when it stops before running a node, as on a
            # parse error. One it was stopped in may be cut short, and is no
            # reason to lose the rest or the error that ended the build.
            target = run_dir / "target"
            if (target / "run_results.json").exists():
                with evidence("models"):
                    record_models(context, run_dir)
                with evidence("tests"):
                    record_tests(context, run_dir)
            if (target / "manifest.json").exists():
                with evidence("artifact"):
                    save_manifest(
                        context,
                        target / "manifest.json",
                        carried_from=carried_from,
                        baseline=describe if known else None,
                    )
            raise
        record_detail(context, BUILD_STEP, built)
        record_models(context, run_dir)
        record_tests(context, run_dir)
        if chosen:
            refuse_skipped_marts(context, run_dir)
            if planned.building is None and compares(context):
                # dbt built what it could not list, so no view was checked.
                raise skipped_views(chosen, (), baseline.whole_command(context))
        save_manifest(
            context,
            run_dir / "target" / "manifest.json",
            carried_from=carried_from,
            baseline=describe if known else None,
        )


@contextmanager
def evidence(what: str) -> Iterator[None]:
    """Keeps one part of what a failed build left, or says that it could not."""
    try:
        yield
    except Exception as error:
        logging.getLogger(__name__).warning(
            "failed build %s refused: %s", what, type(error).__name__
        )


def record_detail(
    context: JobContext,
    step: str,
    detail: Mapping[str, object],
    status: str | None = None,
) -> None:
    """Adds to this run's dbt step what it read and selected, which baseline.py
    reads. Nothing happens for a step the run did not take."""
    context._confirm_locks(f"record {step}")
    context.connection.execute(
        "update run_step set detail = detail || %s::jsonb, "
        "status = coalesce(%s, status) where id = (select id "
        "from run_step where run_id = %s and kind in ('dbt_build', 'lineage') "
        "and name = %s order by id desc limit 1)",
        (json.dumps(dict(detail)), status, context.run_id, step),
    )


def refuse_skipped_marts(context: JobContext, run_dir: Path) -> None:
    """A mart dbt skipped stays in the lake as the last publish left it."""
    results = read_json(run_dir / "target" / "run_results.json")
    built = {
        unique_id
        for unique_id, status in statuses(results).items()
        if status == "success"
    }
    manifest = read_json(run_dir / "target" / "manifest.json")
    validate_manifest(manifest)
    context.warehouse.refuse_unbuilt_marts(manifest)
    refuse_synced_marts(
        sorted(
            {sync.model for sync in context.project.syncs}
            & manifest_mart_nodes(manifest).keys() - built
        )
    )


def refuse_synced_marts(skipped: Sequence[str]) -> None:
    """A sync reads its mart's own build results and key tests, so a mart a sync
    reads is built in every run that publishes it. The run selects such marts
    itself; one its exclude names is refused before dbt builds anything."""
    if not skipped:
        return
    raise RefusalError(
        [
            Refusal(
                PARTIAL_BUILD_SYNCED_MART_SKIPPED,
                "args.exclude",
                " ".join(skipped)[:256],
                "A sync reads this mart's own build and tests, so every run "
                "that publishes it builds it.",
                "Leave the synced marts out of exclude.",
            )
        ],
        f"{PARTIAL_BUILD_SYNCED_MART_SKIPPED}: {', '.join(skipped)}",
    )


def built_before(context: JobContext) -> bool:
    """Whether a build before this one may have left a view, published or not."""
    if context.warehouse.current_run() is not None:
        return True
    row = context.connection.execute(
        "select exists (select from run_step s join run r on r.id = s.run_id "
        "where r.trigger <> 'bench' and s.kind = 'dbt_build' and s.run_id <> %s)",
        (context.run_id,),
    ).fetchone()
    return row != (False,)


def skipped_views(
    chosen: Mapping[str, str], views: Sequence[str], whole: str | None
) -> RefusalError:
    """The refusal of a selection that leaves out a view whose SQL changed, or, with
    the command that builds everything, one where nothing shows whether it did."""
    names = [unique_id.split(".", 2)[2] for unique_id in views]
    # A list too long to copy gets the selector that holds all of them: a model that
    # was a view and is a table now is not under config.materialized:view.
    adding = (
        " ".join(names) if len(names) <= dbt_select.NAMED_VIEWS else "state:modified+"
    )
    ways = [f"add to select: {adding}"] if "select" in chosen else []
    if "exclude" in chosen:
        ways.append("leave them out of exclude")
    suggestion = (
        f"Build these in the same run: {', and '.join(ways)}."
        if whole is None
        else f"Build everything once: {whole}"
    )
    shown = (
        " ".join(names[: dbt_select.NAMED_VIEWS])
        or "dbt did not list what it would build"
    )
    if len(names) > dbt_select.NAMED_VIEWS:
        shown += f" and {len(names) - dbt_select.NAMED_VIEWS} more"
    return RefusalError(
        [
            Refusal(
                PARTIAL_BUILD_VIEW_SKIPPED,
                "args.select" if "select" in chosen else "args.exclude",
                (" ".join(views) or shown)[:256],
                "A view or a function keeps the SQL of its last build, while the "
                "policy tag check reads the SQL the project has now. So a run builds "
                "each one whose SQL changed, or whose last SQL is not on record.",
                suggestion,
            )
        ],
        f"{PARTIAL_BUILD_VIEW_SKIPPED}: {shown}. {suggestion}",
    )


def dbt_environment(context: JobContext, run_dir: Path) -> dict[str, str]:
    """What dbt reads for this run (docs/build/README.md, the dbt contract)."""
    own = {
        "MB_RUN_ID": context.run_id,
        "MB_RUN_PROFILES_DIR": str(run_dir / "profiles"),
        # No tool calls home from the jobs container.
        "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
        **NO_DOTENV,
    }
    from_warehouse = context.warehouse.dbt_environment(context.run_id)
    # Neither may decide the other's names, so a clash is refused, not won.
    if clash := sorted(own.keys() & from_warehouse.keys()):
        raise WarehouseError(
            f"the warehouse sets {', '.join(clash)} for dbt, which transform "
            "sets itself"
        )
    return {**own, **from_warehouse}


def record_models(context: JobContext, run_dir: Path) -> None:
    """A dbt_model step per model in run_results.json, with its DuckDB profile
    where the pre-hook wrote one."""
    results = fields(
        read_json(run_dir / "target" / "run_results.json"),
        {"metadata": dict, "results": list},
    )
    manifest = fields(
        read_json(run_dir / "target" / "manifest.json"),
        {"metadata": dict, "nodes": dict},
    )
    fields(results["metadata"], {"generated_at": str})
    finished_at = datetime.fromisoformat(results["metadata"]["generated_at"])
    for result in results["results"]:
        fields(
            result,
            {
                "unique_id": str,
                "message": (str, type(None)),
                "status": str,
                "timing": list,
                "execution_time": (int, float),
                "adapter_response": dict,
            },
        )
        for timing_entry in result["timing"]:
            fields(timing_entry, {"started_at": str})
        unique_id = result["unique_id"]
        if not unique_id.startswith("model."):
            continue
        node = manifest["nodes"][unique_id]
        validate_manifest({**manifest, "nodes": {unique_id: node}})
        message = result["message"]
        detail: dict[str, object] = {
            "unique_id": unique_id,
            "original_file_path": model_source_path(
                node, manifest["metadata"]["project_name"]
            ),
            "dbt_status": result["status"],
            "message": None if message is None else context.redact(message),
        }
        profile = run_dir / "profiles" / f"{unique_id}.json"
        if profile.exists() and is_of_a_build(measured := read_json(profile)):
            detail["profile"] = profile_metrics(measured)
        # A skipped model never started, so it has no timing.
        timing = result["timing"]
        started_at = (
            datetime.fromisoformat(timing[0]["started_at"]) if timing else finished_at
        )
        if "rows_affected" in result["adapter_response"]:
            fields(result["adapter_response"], {"rows_affected": (int, type(None))})
        rows = result["adapter_response"].get("rows_affected")
        context.record_step(
            unique_id,
            "dbt_model",
            started_at=started_at,
            wall_ms=round(result["execution_time"] * 1000),
            status=STATUSES[result["status"]],
            # An adapter reports none, or -1, for a view.
            rows=rows if isinstance(rows, int) and rows >= 0 else None,
            detail=detail,
        )


def project_models(manifest: Mapping[str, Any]) -> dict[str, Mapping[str, Any]]:
    """The root project's models by unique_id: the models the catalog holds."""
    project = manifest["metadata"]["project_name"]
    return {
        unique_id: node
        for unique_id, node in manifest["nodes"].items()
        if node.get("resource_type") == "model" and node.get("package_name") == project
    }


def attached_model(
    test: Mapping[str, Any], models: Mapping[str, Mapping[str, Any]]
) -> str | None:
    """The unique_id of the one model in `models` a test is attached to; None
    for a test of a source, of another package's model or of several models
    (docs/specs/2026-11-27-dbt-tests-in-the-catalog.md leaves those out).

    A generic test names its model in attached_node. A singular test has none,
    so it is attached when it reads exactly one model and no source."""
    if test.get("test_metadata") is not None:
        attached = test.get("attached_node")
        return attached if isinstance(attached, str) and attached in models else None
    fields(test, {"depends_on": dict})
    fields(test["depends_on"], {"nodes": list})
    upstream = test["depends_on"]["nodes"]
    read = [node for node in upstream if str(node).startswith("model.")]
    if len(read) != 1 or any(str(node).startswith("source.") for node in upstream):
        return None
    return read[0] if read[0] in models else None


def record_tests(context: JobContext, run_dir: Path) -> None:
    """A dbt_test_result row per test in run_results.json that is attached to
    one of the project's models, with dbt's status, its failure count and its
    message as stored_message keeps it. Failing rows are never read."""
    results = fields(
        read_json(run_dir / "target" / "run_results.json"),
        {"metadata": dict, "results": list},
    )
    manifest = fields(
        read_json(run_dir / "target" / "manifest.json"),
        {"metadata": dict, "nodes": dict},
    )
    fields(manifest["metadata"], {"project_name": str})
    models = project_models(manifest)
    recorded: list[records.DbtTestResult] = []
    for result in results["results"]:
        fields(result, {"unique_id": str})
        unique_id = result["unique_id"]
        if not unique_id.startswith("test."):
            continue
        fields(
            result,
            {
                "status": str,
                "message": (str, type(None)),
                "execution_time": (int, float),
            },
        )
        if result["status"] not in TEST_STATUSES:
            raise ArtifactError(
                f"test status {result['status']!r} is not one of "
                f"{', '.join(sorted(TEST_STATUSES))}"
            )
        if unique_id not in manifest["nodes"]:
            raise ArtifactError("a test result names no test in the manifest")
        model = attached_model(manifest["nodes"][unique_id], models)
        if model is None:
            continue
        failures = result.get("failures")
        message = result["message"]
        recorded.append(
            records.DbtTestResult(
                test_id=unique_id,
                model_id=dbt_model_id(models[model]["name"]),
                status=result["status"],
                # dbt gives none for a test that errored or was skipped.
                failures=failures if type(failures) is int and failures >= 0 else None,
                message=stored_message(result["status"], message, context.redact),
                execution_ms=round(result["execution_time"] * 1000),
            )
        )
    context.record_test_results(recorded)


# What a model's step records of its profile, by the section DuckDB writes it in. The
# names are those of DuckDB 1.5, which earlier runs recorded.
PROFILE_TOTALS = {
    "query": {
        "cpu_time": "cpu_time",
        "total_time": "latency",
        "total_intermediate_rows": "cumulative_cardinality",
        "total_rows_scanned": "cumulative_rows_scanned",
    },
    "system": {
        "blocked_thread_time": "blocked_thread_time",
        "peak_buffer_memory": "system_peak_buffer_memory",
        "peak_temp_dir_size": "system_peak_temp_dir_size",
        "total_memory_allocated": "total_memory_allocated",
    },
    "io": {
        "total_bytes_read": "total_bytes_read",
        "total_bytes_written": "total_bytes_written",
    },
}


# The first words of a statement, after dbt's comment and the model's own.
BUILDS = re.compile(
    r"(?>\s+|/\*.*?\*/|--[^\n]*\n)*+"
    r"(?:create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?table|insert)\b",
    re.DOTALL | re.IGNORECASE,
)


def is_of_a_build(profile: dict[str, object]) -> bool:
    """Whether the profile is of the statement that built the model. DuckDB writes the
    file again for each later one, and dbt-duckdb lists the indexes of a table that it
    replaces, and makes the ones a model asks for."""
    query = profile.get("query")
    if not isinstance(query, dict) or not isinstance(query.get("sql"), str):
        # No profile of a query at all, which profile_metrics takes or refuses.
        return True
    return BUILDS.match(query["sql"]) is not None


def profile_metrics(profile: dict[str, object]) -> dict[str, object]:
    """The query's totals: CPU time, peak buffer memory, cardinality and the
    rest, without the operator tree or the compiled SQL, which the manifest
    already holds."""
    if profile == {"result": "error"}:
        return profile
    found: dict[str, object] = {}
    for name, totals in PROFILE_TOTALS.items():
        section = profile.get(name)
        if not isinstance(section, dict):
            raise ArtifactError(f"a profile has no {name} section")
        for key, recorded in totals.items():
            value = section.get(key)
            if type(value) is not int and not (
                type(value) is float and math.isfinite(value)
            ):
                raise ArtifactError(f"a profile's {name}.{key} must be a number")
            found[recorded] = value
    return found
