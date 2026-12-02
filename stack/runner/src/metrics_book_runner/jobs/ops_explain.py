"""Explain only private API query evidence or a saved successful dbt model."""

from psycopg.errors import InvalidTextRepresentation

from metrics_book_runner.artifacts import (
    ArtifactError,
    model_source_path,
    read_manifest,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.ops.results import record_result
from metrics_book_runner.warehouses import RUN_ID, WarehouseError
from metrics_book_runner.warehouses.native import WarehouseRefusalError

MAX_PLAN_BYTES = 262_144


class DiagnosticsError(Exception):
    pass


# API traces args.dataset before queueing; only retention can delete immutable SQL.
# Polling alone returns plans, after rechecking the caller's dataset permission.
def run(context: JobContext) -> None:
    try:
        context._confirm_locks("explain")
        target = context.args.get("target")
        if not isinstance(target, str):
            raise DiagnosticsError("diagnostics_target")
        repo_path = None
        if target.startswith("query:"):
            if not RUN_ID.fullmatch(target.removeprefix("query:")):
                raise DiagnosticsError("diagnostics_query")
            dataset = context.args.get("dataset")
            if not isinstance(dataset, str) or not dataset:
                raise DiagnosticsError("diagnostics_query")
            try:
                row = context.connection.execute(
                    "select sql from query_execution where request_id=%s "
                    "and at > now()-interval '30 days' and at <= now()",
                    (target.removeprefix("query:"),),
                ).fetchone()
            except InvalidTextRepresentation:
                raise DiagnosticsError("diagnostics_query") from None
            if row is None:
                raise DiagnosticsError("diagnostics_query")
            plan = context.warehouse.explain(str(row[0]))
        elif target.startswith("model:"):
            manifest = read_manifest(context)
            nodes, metadata = manifest["nodes"], manifest["metadata"]
            assert isinstance(nodes, dict) and isinstance(metadata, dict)
            node = nodes.get(target.removeprefix("model:"))
            if not isinstance(node, dict) or node.get("resource_type") != "model":
                raise DiagnosticsError("diagnostics_manifest")
            sql = node.get("compiled_code")
            if not isinstance(sql, str) or not sql.strip():
                raise DiagnosticsError("diagnostics_manifest")
            repo_path = model_source_path(node, metadata["project_name"])
            plan = context.warehouse.explain_model(sql)
        else:
            raise DiagnosticsError("diagnostics_target")
        if len(plan.plan.encode()) > MAX_PLAN_BYTES:
            raise DiagnosticsError("diagnostics_plan_size")
        record_result(
            context,
            [
                {
                    "kind": "plan",
                    "name": target,
                    "values": {
                        "target": target,
                        "format": plan.format,
                        "plan": plan.plan,
                        "compiled_sql": plan.sql,
                        "repo_path": repo_path,
                    },
                }
            ],
        )
    except WarehouseError as error:
        code = (
            "diagnostics_plan_size"
            if str(error) == "diagnostics_plan_too_large"
            else "diagnostics_failed"
        )
        raise DiagnosticsError(code) from None
    except ArtifactError:
        raise DiagnosticsError("diagnostics_manifest") from None
    except (DiagnosticsError, WarehouseRefusalError):
        raise
    except Exception:
        # Driver errors can include the SQL and rows. Only fixed categories
        # may reach the runner's generic error and traceback recording.
        raise DiagnosticsError("diagnostics_failed") from None
