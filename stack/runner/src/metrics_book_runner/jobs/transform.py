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
A selector that uses state: compares against the manifest of the last
published build that left nothing stale (artifacts.state_baseline); without
one the run builds everything its other selector allows and records why.
The warehouse then serves the marts dbt skipped as the served generation has
them (apps/docs guides/operating.md, Build only what changed).
"""

import hashlib
import json
import logging
import re
import sys
import tempfile
from collections.abc import Callable, Mapping
from datetime import datetime
from pathlib import Path
from typing import Any

from metrics_book.dbt_profile import write_profile
from metrics_book.output.codes import (
    PARTIAL_BUILD_SYNCED_MART_SKIPPED,
    TRANSFORM_FULL_REFRESH_INVALID,
    TRANSFORM_SELECTOR_INVALID,
)
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project.column_tags import own_tags
from metrics_book.project.policy_tags import load_policy_tags
from metrics_book_runner import records
from metrics_book_runner.artifacts import (
    ArtifactError,
    fields,
    model_source_path,
    read_json,
    read_run_manifest,
    save_manifest,
    state_baseline,
    validate_manifest,
)
from metrics_book_runner.catalog.graph import dbt_model_id
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.disk_floor import (
    FloorWatch,
    build_floor_bytes,
    refuse_if_below,
)
from metrics_book_runner.identity import share_directory
from metrics_book_runner.warehouses import WarehouseError, manifest_mart_nodes

DBT = Path(sys.executable).with_name("dbt")
# mb check builds dbt_project_evaluator on its own to lint the project; a run
# builds and reads none of it.
EVALUATOR_PACKAGE = "dbt_project_evaluator"
# The step publish looks for: a run's marts are served only once it passed.
BUILD_STEP = "dbt build"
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
# The job arguments transform reads; a chain hands them to transform alone.
SELECTION_ARGUMENTS = ("select", "exclude")
FULL_REFRESH_ARGUMENT = "full_refresh"
ARGUMENTS = (*SELECTION_ARGUMENTS, FULL_REFRESH_ARGUMENT)
# What a dbt_model step records of the model's rows: the policy tags its columns
# declared, and that the run built the model from nothing.
DECLARED_TAGS = "declared_tags"
REBUILT = "rebuilt"
# dbt's selector syntax (docs.getdbt.com, Node selection): methods such as
# tag: and state:, graph operators + and @, intersections with a comma,
# unions with a space, and wildcards. One argv element, never a shell word.
SELECTOR = re.compile(r"[A-Za-z0-9_.:+@*?,/\[\]-]+(?: [A-Za-z0-9_.:+@*?,/\[\]-]+)*")
SELECTOR_LIMIT = 1024
STATE_METHOD = "state:"
# What decides a node's config besides its own files, such as vars, which
# dbt's state comparison does not see.
PROJECT_FILES = ("dbt_project.yml", "packages.yml", "dependencies.yml")


def project_digest(context: JobContext) -> str:
    """A digest of the project files a state baseline must share."""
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


def plan_selection(
    context: JobContext, chosen: Mapping[str, str], run_dir: Path
) -> tuple[list[str], dict[str, object]]:
    """dbt's selection flags for this run and what the build step records of
    them. A state: selector reads the baseline manifest from run_dir/state;
    with no baseline that selector is dropped and the fallback recorded."""
    flags: list[str] = []
    record: dict[str, object] = {}
    uses_state = any(STATE_METHOD in value for value in chosen.values())
    baseline = state_baseline(context, project_digest(context)) if uses_state else None
    fallback = "no_state_baseline"
    manifest = None
    if baseline is not None:
        try:
            manifest = read_run_manifest(context, baseline)
        except ArtifactError:
            fallback = "state_baseline_unreadable"
    if uses_state and manifest is not None:
        state = run_dir / "state"
        state.mkdir()
        (state / "manifest.json").write_text(json.dumps(manifest, allow_nan=False))
        flags += ["--state", str(state)]
        record["state_run_id"] = baseline
    elif uses_state:
        record["fallback"] = fallback
        record["requested"] = dict(chosen)
        chosen = {
            name: value for name, value in chosen.items() if STATE_METHOD not in value
        }
    if "select" in chosen:
        flags += ["--select", chosen["select"]]
    record.update(chosen)
    return flags, record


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


def run(context: JobContext) -> None:
    chosen = selection(context.args)
    from_scratch = full_refresh(context.args)
    if chosen:
        # Before dbt spends anything: only a warehouse that can serve the
        # marts a build skipped takes part of the project.
        context.warehouse.refuse_partial_build()
    with tempfile.TemporaryDirectory(prefix=f"mbr_{context.run_id}_") as directory:
        run_dir = Path(directory).resolve()
        share_directory(run_dir)
        (run_dir / "profiles").mkdir()
        write_profile(run_dir, context.warehouse.dbt_target(), TARGET_NAME)
        flags, selected = (
            plan_selection(context, chosen, run_dir) if chosen else ([], {})
        )
        argv = [
            str(DBT),
            "build",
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
            # The evaluator lints the project in mb check; nothing a run serves
            # reads it, and building it in every run doubled the nodes.
            "--exclude",
            f"package:{EVALUATOR_PACKAGE}",
            # One more element of the same --exclude: dbt unions them.
            *([str(selected["exclude"])] if "exclude" in selected else []),
            *flags,
            *(["--full-refresh"] if from_scratch else []),
        ]
        environment = dbt_environment(context, run_dir)
        context.warehouse.refuse_unsafe_build_file()
        # The generation this build's skipped marts come from.
        carried_from = context.warehouse.current_run() if chosen else None
        built: dict[str, object] = {"project_digest": project_digest(context)}
        if chosen:
            built["selection"] = selected
        if from_scratch:
            built[FULL_REFRESH_ARGUMENT] = True
        # A warehouse that builds in a lake restores it from the served generation
        # first, and compacts it once dbt has passed.
        context.warehouse.prepare_lake(context)
        try:
            # The floor guards the disks dbt writes, before it starts and while
            # it runs (D14).
            disks = context.warehouse.build_disks()
            floor = build_floor_bytes()
            for disk in disks:
                refuse_if_below(disk, floor)
            context.run_watched_step(
                BUILD_STEP,
                "dbt_build",
                argv,
                environment,
                watch=FloorWatch(disks, floor),
            )
            context.warehouse.maintain_lake(context)
        except StepFailed:
            record_build(context, built)
            # dbt writes no results when it stops before running a node, as
            # on a parse error.
            if (run_dir / "target" / "run_results.json").exists():
                record_models(context, run_dir)
                record_tests(context, run_dir)
            if (run_dir / "target" / "manifest.json").exists():
                try:
                    save_manifest(
                        context,
                        run_dir / "target" / "manifest.json",
                        carried_from=carried_from,
                    )
                except Exception as error:
                    logging.getLogger(__name__).warning(
                        "failed build artifact refused: %s", type(error).__name__
                    )
            raise
        record_build(context, built)
        record_models(context, run_dir)
        record_tests(context, run_dir)
        if chosen:
            refuse_skipped_synced_marts(context, run_dir)
        save_manifest(
            context, run_dir / "target" / "manifest.json", carried_from=carried_from
        )


def record_build(context: JobContext, detail: Mapping[str, object]) -> None:
    """Adds what the build read and selected to its step, which
    artifacts.state_baseline reads."""
    context._confirm_locks("record build")
    context.connection.execute(
        "update run_step set detail = detail || %s::jsonb where id = (select id "
        "from run_step where run_id = %s and kind = 'dbt_build' and name = %s "
        "order by id desc limit 1)",
        (json.dumps(dict(detail)), context.run_id, BUILD_STEP),
    )


def refuse_skipped_synced_marts(context: JobContext, run_dir: Path) -> None:
    """A mart dbt skipped stays in the lake as the last publish left it."""
    results = fields(
        read_json(run_dir / "target" / "run_results.json"), {"results": list}
    )
    built = frozenset(
        result["unique_id"]
        for result in results["results"]
        if isinstance(result, dict)
        and result.get("status") == "success"
        and isinstance(result.get("unique_id"), str)
    )
    manifest = read_json(run_dir / "target" / "manifest.json")
    validate_manifest(manifest)
    context.warehouse.refuse_unbuilt_marts(manifest)
    # A sync reads its mart's own build results and key tests, so a mart a
    # sync reads is built in every run that publishes it.
    synced = sorted(
        {sync.model for sync in context.project.syncs}
        & manifest_mart_nodes(manifest).keys() - built
    )
    if synced:
        raise RefusalError(
            [
                Refusal(
                    PARTIAL_BUILD_SYNCED_MART_SKIPPED,
                    "args.select",
                    " ".join(synced)[:256],
                    "A sync reads this mart's own build and tests, so every run "
                    "that publishes it builds it.",
                    "Select the synced marts too, or leave them out of exclude.",
                )
            ],
            f"{PARTIAL_BUILD_SYNCED_MART_SKIPPED}: {', '.join(synced)}",
        )


def dbt_environment(context: JobContext, run_dir: Path) -> dict[str, str]:
    """What dbt reads for this run (docs/build/README.md, the dbt contract)."""
    own = {
        "MB_RUN_ID": context.run_id,
        "MB_RUN_PROFILES_DIR": str(run_dir / "profiles"),
        # No tool calls home from the jobs container.
        "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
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
    policies = load_policy_tags(context.project.root)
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
        # What this build's rows carry, for a later run whose model keeps them
        # (policy_tag_lineage.earlier_tags): a failed build leaves no other record.
        if declared := own_tags(node, policies):
            detail[DECLARED_TAGS] = sorted(declared)
        config = node.get("config") or {}
        if full_refresh(context.args) and config.get("full_refresh") is not False:
            detail[REBUILT] = True
        profile = run_dir / "profiles" / f"{unique_id}.json"
        if profile.exists():
            detail["profile"] = profile_metrics(read_json(profile))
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
            # dbt-duckdb reports no rows; dbt-postgres reports -1 for a view.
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


def profile_metrics(profile: dict[str, object]) -> dict[str, object]:
    """The query's totals: CPU time, peak buffer memory, cardinality and the
    rest, without the operator tree or the compiled SQL, which the manifest
    already holds."""
    if profile == {"result": "error"}:
        return profile
    if any(
        type(value) not in {int, float}
        for key, value in profile.items()
        if key not in {"children", "query_name", "extra_info"}
    ):
        raise ArtifactError("profile measurements must be numeric")
    if "extra_info" in profile:
        fields(profile, {"extra_info": dict})
    return {
        key: value
        for key, value in profile.items()
        if key not in {"children", "query_name"}
    }
