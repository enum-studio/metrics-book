"""Refuse unsafe real-account runs before importing a warehouse client."""

import argparse
import json
import math
import os
from collections.abc import Mapping, Sequence
from dataclasses import asdict
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

from jsonschema import Draft202012Validator

from metrics_book.output.refusal import RefusalError, refuse

CREDENTIALS = {
    "bigquery": (
        "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
        "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
    ),
    "snowflake": (
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
    ),
}
TOTAL_BYTES_CAP = 20 * 2**30


def refuse_snowflake_spend(
    warehouse: Mapping[str, object], monitor: Mapping[str, object]
) -> None:
    try:
        quota = Decimal(str(monitor.get("credit_quota")))
        threshold = Decimal(str(monitor.get("suspend_immediately_at", "")).rstrip("%"))
        starts = datetime.fromisoformat(str(monitor.get("start_time")))
        safe = (
            0 < quota <= 1
            and 0 < threshold <= 100
            and starts <= datetime.now(UTC)
            and str(warehouse.get("size")).upper().replace("-", "") == "XSMALL"
            and warehouse.get("max_cluster_count") == 1
            and warehouse.get("resource_monitor")
            and monitor.get("frequency") == "NEVER"
        )
    except (InvalidOperation, ValueError, TypeError):
        safe = False
    if not safe:
        raise refuse(
            "e2e_snowflake_spend",
            "Require X-Small, one cluster, and an active NEVER monitor "
            "with quota <=1 credit and SUSPEND_IMMEDIATE at <=100%.",
            field="warehouse.spend",
            value=json.dumps(
                dict(
                    size=warehouse.get("size"), credit_quota=monitor.get("credit_quota")
                ),
                default=str,
            ),
            suggestion="Attach the bounded monitor before any billable query.",
        )


def refuse_total_billed(total: int) -> None:
    if total > TOTAL_BYTES_CAP:
        raise refuse(
            "e2e_total_bytes",
            f"Total billed bytes must be <={TOTAL_BYTES_CAP}.",
            field="total_bytes_billed",
            value=total,
            suggestion="Stop and inspect billed jobs before approving another run.",
        )


def billed_bytes(jobs: Sequence[Mapping[str, object]]) -> int:
    # Script parents include their children's charges; repeated pages must not
    # charge the same job twice.
    unique = {str(job["job_id"]): job for job in jobs}
    return sum(
        int(str(job["total_bytes_billed"]))
        for job in unique.values()
        if job["parent_job_id"] is None or str(job["parent_job_id"]) not in unique
    )


def refuse_namespace(schemas: Sequence[str]) -> None:
    if schemas:
        raise refuse(
            "e2e_namespace_not_empty",
            "Cleanup requires an empty, exclusive namespace.",
            field="warehouse.schemas",
            value=len(schemas),
            suggestion="Use a cloud project or database used for nothing else.",
        )


def guarded_script(script: str) -> str:
    # SDK errors may quote credential fragments. Redact in jobs, before stderr
    # reaches the host's command-error tail or pytest's assertion diagnostics.
    definitions = Path(__file__).read_text()
    return (
        "import os,sys,json,traceback\nfrom dataclasses import asdict\n"
        "from metrics_book.project import load_project\n"
        "from metrics_book_runner.context import secret_values\n"
        "from metrics_book.secrets import redact\n"
        "from metrics_book.output.refusal import RefusalError\n"
        "values=secret_values(load_project(),os.environ)\n"
        "scope={'__name__':'e2e_account','os':os}\ntry:\n"
        f" exec({definitions!r},scope)\n exec({script!r},scope)\n"
        "except RefusalError as error:\n"
        " document=json.dumps({'refusals':[asdict(r) for r in error.refusals]})\n"
        " print(redact(document,values),file=sys.stderr)\n"
        " sys.exit(1)\nexcept Exception:\n"
        " print(redact(traceback.format_exc(),values),file=sys.stderr)\n sys.exit(1)\n"
    )


def preflight(warehouse: str) -> dict[str, object]:
    field = "MB_E2E_WAREHOUSE_SETTINGS"
    try:
        settings: dict[str, object] = json.loads(os.environ.get(field, ""))
    except ValueError:
        raise refuse(
            "e2e_warehouse_settings",
            "Settings must be JSON accepted by stack.schema.json.",
            field=field,
            value="invalid JSON",
            suggestion=f"Set {field} to a settings object.",
        ) from None
    schema = json.loads(
        (
            Path(__file__).resolve().parents[2]
            / "apps/cli/src/metrics_book/schemas/stack.schema.json"
        ).read_text()
    )
    validator = Draft202012Validator(
        {
            **schema["properties"]["warehouse"],
            "$defs": schema["$defs"],
        }
    )
    for error in validator.iter_errors({"type": warehouse, "settings": settings}):
        raise refuse(
            "e2e_warehouse_settings",
            "Settings must satisfy stack.schema.json.",
            field=field + "." + ".".join(map(str, error.absolute_path)),
            value=error.instance
            if type(error.instance) in (int, float) and math.isfinite(error.instance)
            else "invalid settings",
            suggestion=f"Correct {field} using the schema for {warehouse}.",
        )
    limits = {"max_chain_runs_per_day": 4}
    limits.update(
        {"max_bytes_billed_per_query": 5368709120}
        if warehouse == "bigquery"
        else {"statement_timeout_seconds": 600}
    )
    for name, limit in limits.items():
        value = settings[name]
        assert isinstance(value, int)
        if value > limit:
            raise refuse(
                "e2e_spend_limit",
                f"The real-account limit is {limit}.",
                field=field + "." + name,
                value=value,
                suggestion=f"Set {name} to at most {limit}.",
            )
    if os.environ.get("MB_E2E_SPEND_APPROVED") != "yes":
        raise refuse(
            "e2e_spend_approval",
            "Martin must explicitly approve spend.",
            field="MB_E2E_SPEND_APPROVED",
            value="not approved",
            suggestion="Martin must set MB_E2E_SPEND_APPROVED=yes.",
        )
    try:
        scale = float(os.environ.get("SOURCES__SAMPLE_ECOMMERCE__SCALE", "1"))
    except ValueError:
        scale = math.nan
    if not math.isfinite(scale) or not 0 < scale <= 0.1:
        raise refuse(
            "e2e_sample_scale",
            "Scale must be finite, positive and at most 0.1.",
            field="SOURCES__SAMPLE_ECOMMERCE__SCALE",
            value=scale if math.isfinite(scale) else "invalid number",
            suggestion=(
                "Set SOURCES__SAMPLE_ECOMMERCE__SCALE=0.1 for the golden queries."
            ),
        )
    present = set(os.environ)
    for name in CREDENTIALS[warehouse]:
        if name not in present:
            raise refuse(
                "e2e_credential_missing",
                "The credential variable must be present.",
                field=name,
                value="absent",
                suggestion=f"Martin must supply {name}.",
            )
    return settings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--warehouse", choices=tuple(CREDENTIALS), required=True)
    parser.add_argument("--json", action="store_true")
    arguments = parser.parse_args()
    refusals = []
    try:
        preflight(arguments.warehouse)
    except RefusalError as error:
        refusals = error.refusals
    print(
        json.dumps({"refusals": [asdict(item) for item in refusals]})
        if arguments.json
        else "; ".join(f"{item.field}: {item.rule}" for item in refusals)
        or "Preflight passed."
    )
    return int(bool(refusals))


if __name__ == "__main__":
    raise SystemExit(main())
