"""Refuses an unsafe run on a real BigQuery account, before any Google client is
imported or anything is sent.

`python stack/e2e_real/preflight.py --json` says what is missing. A refusal repeats no
value of a setting but a number, since a setting can name the project."""

import argparse
import json
import math
import os
import re
import sys
from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

from jsonschema import Draft202012Validator

from metrics_book.output.refusal import RefusalError, refuse

# The variable the core itself reads the key from. Nothing here reads a file for it.
CREDENTIAL = "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"
SETTINGS = "MB_E2E_WAREHOUSE_SETTINGS"
APPROVAL = "MB_E2E_SPEND_APPROVED"
TOTAL = "MB_E2E_MAX_BILLED_BYTES"
DROP = "MB_E2E_DROP_DATASETS"
KEEP = "MB_E2E_KEEP"
LEAVE_OUT = "MB_E2E_LEAVE_OUT"
STEPS = "MB_E2E_STEPS"
SCALE = "SOURCES__SAMPLE_ECOMMERCE__SCALE"

GIB = 2**30
DEFAULT_TOTAL_BYTES = 50 * GIB
MOST_TOTAL_BYTES = 200 * GIB
MOST_SCALE = 0.1
LIMITS = {"max_chain_runs_per_day": 4, "max_bytes_billed_per_query": 5 * GIB}
DATASET = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
CORE_ROOT = Path(__file__).resolve().parents[2]
# Git ignores it.
STATE = CORE_ROOT / ".metrics_book/state/e2e_real"
SCHEMA = CORE_ROOT / "apps/cli/src/metrics_book/schemas/stack.schema.json"


@dataclass(frozen=True)
class Plan:
    """What a maintainer allowed."""

    settings: Mapping[str, object]
    total_bytes: int
    scale: float
    # Datasets that are there already and that the run may delete first.
    drop: tuple[str, ...]
    keep: bool
    # The test's own models to go without, once one of them is known to fail.
    leave_out: tuple[str, ...]
    # The steps to run after the first, to look into one that failed. Empty is all.
    steps: tuple[str, ...] = ()


def program_environment(environ: Mapping[str, str]) -> dict[str, str]:
    """environ for e2e_run, which finds the runner's test helpers and the test kit
    where pytest does."""
    folders = (
        "stack/runner/tests/warehouses",
        "stack/runner/tests",
        "stack/testkit/src",
        "stack/e2e_real",
        ".",
    )
    paths = [str(CORE_ROOT / folder) for folder in folders]
    return {**environ, "PYTHONPATH": os.pathsep.join(paths)}


def names(environ: Mapping[str, str], variable: str) -> tuple[str, ...]:
    return tuple(
        name for part in environ.get(variable, "").split(",") if (name := part.strip())
    )


def read_settings(environ: Mapping[str, str]) -> dict[str, object]:
    try:
        settings: dict[str, object] = json.loads(environ.get(SETTINGS, ""))
    except ValueError:
        raise refuse(
            "e2e_warehouse_settings",
            "Settings must be JSON accepted by stack.schema.json.",
            field=SETTINGS,
            value="invalid JSON",
            suggestion=f"Set {SETTINGS} to a settings object.",
        ) from None
    schema = json.loads(SCHEMA.read_text())
    validator = Draft202012Validator(
        {**schema["properties"]["warehouse"], "$defs": schema["$defs"]}
    )
    for error in validator.iter_errors({"type": "bigquery", "settings": settings}):
        path = ".".join(map(str, error.absolute_path))
        raise refuse(
            "e2e_warehouse_settings",
            "Settings must satisfy stack.schema.json.",
            field=f"{SETTINGS}.{path}",
            value=error.instance
            if type(error.instance) in (int, float) and math.isfinite(error.instance)
            else "invalid settings",
            suggestion=f"Correct {SETTINGS} using the schema for bigquery.",
        )
    for name, limit in LIMITS.items():
        value = settings[name]
        assert isinstance(value, int)
        if value > limit:
            raise refuse(
                "e2e_spend_limit",
                f"The real-account limit is {limit}.",
                field=f"{SETTINGS}.{name}",
                value=value,
                suggestion=f"Set {name} to at most {limit}.",
            )
    return settings


def read_total(environ: Mapping[str, str]) -> int:
    text = environ.get(TOTAL, str(DEFAULT_TOTAL_BYTES))
    total = int(text) if text.isascii() and text.isdigit() else 0
    if not 0 < total <= MOST_TOTAL_BYTES:
        raise refuse(
            "e2e_total_bytes",
            f"The whole run bills at most a set number of bytes, up to "
            f"{MOST_TOTAL_BYTES}.",
            field=TOTAL,
            value=total or "invalid number",
            suggestion=f"Leave {TOTAL} unset for {DEFAULT_TOTAL_BYTES} bytes.",
        )
    return total


def read_scale(environ: Mapping[str, str]) -> float:
    try:
        scale = float(environ.get(SCALE, "1"))
    except ValueError:
        scale = math.nan
    if not math.isfinite(scale) or not 0 < scale <= MOST_SCALE:
        raise refuse(
            "e2e_sample_scale",
            f"Scale must be finite, positive and at most {MOST_SCALE}.",
            field=SCALE,
            value=scale if math.isfinite(scale) else "invalid number",
            suggestion=f"Set {SCALE}={MOST_SCALE} or less.",
        )
    return scale


def preflight(environ: Mapping[str, str]) -> Plan:
    settings = read_settings(environ)
    if environ.get(APPROVAL) != "yes":
        raise refuse(
            "e2e_spend_approval",
            "A maintainer must explicitly approve the spend.",
            field=APPROVAL,
            value="not approved",
            suggestion=f"The maintainer who pays sets {APPROVAL}=yes.",
        )
    total, scale = read_total(environ), read_scale(environ)
    if CREDENTIAL not in environ:
        raise refuse(
            "e2e_credential_missing",
            "The credential variable must be present.",
            field=CREDENTIAL,
            value="absent",
            suggestion=f"The maintainer who pays supplies {CREDENTIAL}.",
        )
    drop = names(environ, DROP)
    if wrong := [name for name in drop if not DATASET.fullmatch(name)]:
        raise refuse(
            "e2e_drop_names",
            "Each name is one dataset, without its project and without a wildcard.",
            field=DROP,
            value=len(wrong),
            suggestion=f"List the datasets in {DROP} with commas between them.",
        )
    return Plan(
        settings,
        total,
        scale,
        drop,
        environ.get(KEEP) == "1",
        names(environ, LEAVE_OUT),
        names(environ, STEPS),
    )


def refuse_total_billed(total: int, limit: int) -> None:
    if total > limit:
        raise refuse(
            "e2e_total_bytes",
            f"The whole run bills at most {limit} bytes.",
            field="total_bytes_billed",
            value=total,
            suggestion="Stop, and look at the billed jobs before another run.",
        )


def billed_bytes(jobs: Sequence[Mapping[str, object]]) -> int:
    # A script's job has the bytes of its children, which are listed too.
    unique = {str(job["job_id"]): job for job in jobs}
    return sum(
        int(str(job["total_bytes_billed"]))
        for job in unique.values()
        if job["parent_job_id"] is None or str(job["parent_job_id"]) not in unique
    )


def refuse_namespace(datasets: Collection[str], drop: Collection[str]) -> list[str]:
    """The datasets to delete first, or a refusal when there is any other. BigQuery's
    own hidden ones, which hold query results, start with an underscore."""
    there = {name for name in datasets if not name.startswith("_")}
    if others := sorted(there - set(drop)):
        raise refuse(
            "e2e_namespace_not_empty",
            "The project must hold no dataset but those a maintainer lists: "
            + ", ".join(others),
            field=DROP,
            value=len(others),
            suggestion="Use a Google Cloud project used for nothing else. If nobody "
            f"needs these, list them in {DROP}, and the run deletes them first.",
        )
    return sorted(there)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true")
    arguments = parser.parse_args()
    refusals = []
    try:
        preflight(os.environ)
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
    sys.exit(main())
