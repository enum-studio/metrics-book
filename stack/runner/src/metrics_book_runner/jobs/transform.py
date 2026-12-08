"""transform: dbt build of the project's transform/, and a run step per model.

dbt reads the project from <project>/transform, which is read-only in the
jobs image, and writes everything else in the run's own temporary directory:
the profile, target/, logs/ and, on duckdb, a JSON profile per table model
(transform/macros/profiling.sql, which mb init writes). The project's packages
are already in transform/dbt_packages: the project's jobs image runs dbt deps
when it is built (stack/project/jobs.Dockerfile).
"""

import logging
import re
import sys
import tempfile
from collections.abc import Callable, Mapping
from datetime import datetime
from pathlib import Path
from typing import Any

from metrics_book.dbt_profile import write_profile
from metrics_book_runner import records
from metrics_book_runner.artifacts import (
    ArtifactError,
    fields,
    model_source_path,
    read_json,
    save_manifest,
    validate_manifest,
)
from metrics_book_runner.catalog.graph import dbt_model_id
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.identity import share_directory
from metrics_book_runner.warehouses import WarehouseError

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
    with tempfile.TemporaryDirectory(prefix=f"mbr_{context.run_id}_") as directory:
        run_dir = Path(directory).resolve()
        share_directory(run_dir)
        (run_dir / "profiles").mkdir()
        write_profile(run_dir, context.warehouse.dbt_target(), TARGET_NAME)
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
        ]
        environment = dbt_environment(context, run_dir)
        context.warehouse.refuse_unsafe_build_file()
        try:
            context.run_step(BUILD_STEP, "dbt_build", argv, environment)
        except StepFailed:
            # dbt writes no results when it stops before running a node, as
            # on a parse error.
            if (run_dir / "target" / "run_results.json").exists():
                record_models(context, run_dir)
                record_tests(context, run_dir)
            if (run_dir / "target" / "manifest.json").exists():
                try:
                    save_manifest(context, run_dir / "target" / "manifest.json")
                except Exception as error:
                    logging.getLogger(__name__).warning(
                        "failed build artifact refused: %s", type(error).__name__
                    )
            raise
        record_models(context, run_dir)
        record_tests(context, run_dir)
        save_manifest(context, run_dir / "target" / "manifest.json")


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
