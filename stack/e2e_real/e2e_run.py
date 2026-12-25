"""Runs the scenario on the real account, or on the stand-in, in a process of its own.

Its caller prints what it says with every private value replaced (e2e_redact), and the
evidence is written that way too. The stand-in needs no account, key or approval.
preflight.program_environment gives it the folders its modules are in."""

import argparse
import json
import os
import shutil
import signal
import tempfile
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime
from pathlib import Path
from types import FrameType
from typing import Any
from uuid import uuid4

import e2e_project
import pytest
from e2e_account import Account, written
from e2e_redact import private_values, redacted
from e2e_scenario import (
    END_DATE,
    KEPT,
    MERGED,
    SAMPLE_DAY,
    SEED,
    TYPES,
    Scenario,
    Stack,
    build_reference,
)
from preflight import CREDENTIAL, GIB, LEAVE_OUT, SCALE, Plan, preflight
from testkit import ducklake

from metrics_book.output.refusal import refuse

NEEDED = {MERGED, TYPES, KEPT, "stg_e2e__events", "e2e_event_history"}
STAND_IN_SETTINGS: dict[str, object] = {
    "project": "test",
    "location": "EU",
    "max_bytes_billed_per_query": GIB,
    "max_chain_runs_per_day": 4,
}


def stop(number: int, frame: FrameType | None) -> None:
    """Ends the run through its cleanup, which a second signal does not cut short."""
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    raise SystemExit(128 + number)


def refuse_left_out(plan: Plan) -> None:
    may = e2e_project.own_models() - NEEDED
    if wrong := sorted(set(plan.leave_out) - may):
        raise refuse(
            "e2e_leave_out",
            "The run can go without some of the test's own models, and no other.",
            field=LEAVE_OUT,
            value=" ".join(wrong)[:200],
            suggestion=f"Choose from: {', '.join(sorted(may))}.",
        )


def environment(patch: pytest.MonkeyPatch, scale: float) -> None:
    patch.setenv(SCALE, str(scale))
    patch.setenv(END_DATE, SAMPLE_DAY)
    patch.setenv(SEED, "42")
    patch.setenv("MB_DUCKDB_EXTENSION_DIR", str(ducklake.extension_directory()))


def scenario(
    folder: Path,
    patch: pytest.MonkeyPatch,
    plan: Plan,
    evidence: dict[str, Any],
    save: Callable[[], None],
    *,
    connect: Callable[[Stack], Any],
    policy_limit: int | None,
    moves: bool,
    only: tuple[str, ...] = (),
) -> None:
    """The build on DuckDB, then every step in the cloud that connect gives."""
    environment(patch, plan.scale)
    today = datetime.now(UTC).date()
    project = e2e_project.make_project(
        folder / "project",
        "bigquery",
        plan.settings,
        today=today,
        left_out=plan.leave_out,
    )
    print("\ne2e: the same project on DuckDB", flush=True)
    reference = build_reference(folder / "reference", project_on_duckdb(folder), patch)
    evidence["reference_rows"] = {name: len(t.rows) for name, t in reference.items()}
    (folder / "cloud").mkdir()
    stack = Stack(folder / "cloud", project, patch)
    Scenario(
        stack,
        connect(stack),
        evidence,
        today=today,
        save=save,
        policy_limit=policy_limit,
        moves=moves,
        only=only,
    ).run(reference)


def project_on_duckdb(folder: Path) -> Any:
    """A copy of the project whose stack.yml names duckdb: a load reads the file."""
    root = folder / "project_on_duckdb"
    shutil.copytree(folder / "project", root, symlinks=True)
    settings = {"path": str(folder / "reference/build/build.duckdb")}
    return e2e_project.on_duckdb(root, settings)


def real(folder: Path, patch: pytest.MonkeyPatch, output: Path) -> None:
    plan = preflight(os.environ)
    refuse_left_out(plan)
    evidence = started(plan)

    def save() -> None:
        write_evidence(output, evidence)

    installation = str(uuid4())
    account = Account(plan.settings, installation, plan.total_bytes)
    # Before the cleanup may run: it refuses, or deletes what a maintainer listed.
    evidence["deleted_first"] = account.start_empty(plan.drop)

    def connect(stack: Stack) -> Account:
        stack.ledger.installation = installation
        return account

    try:
        scenario(
            folder,
            patch,
            plan,
            evidence,
            save,
            connect=connect,
            policy_limit=plan.total_bytes,
            moves=True,
            only=plan.steps,
        )
        evidence["status"] = "passed"
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        try:
            evidence["cleanup"] = account.clean_up(keep=plan.keep)
            evidence["billed_bytes"] = account.billed_so_far()
        finally:
            save()
    if evidence["cleanup"]["failed"]:
        raise SystemExit("e2e: the cleanup left something behind; see the evidence")


def on_the_stand_in(folder: Path, patch: pytest.MonkeyPatch, output: Path) -> None:
    from bigquery_support import throwaway_service_account
    from e2e_stand_in import stand_in

    patch.setenv(CREDENTIAL, json.dumps(throwaway_service_account()))
    plan = Plan(STAND_IN_SETTINGS, 0, 0.01, (), keep=False, leave_out=())
    evidence = started(plan)
    scenario(
        folder,
        patch,
        plan,
        evidence,
        lambda: write_evidence(output, evidence),
        connect=lambda stack: stand_in(stack, folder / "bigquery", patch),
        policy_limit=None,
        moves=False,
    )
    evidence["status"] = "passed"
    write_evidence(output, evidence)


def started(plan: Plan) -> dict[str, Any]:
    return {
        "status": "failed",
        "started_at": datetime.now(UTC).isoformat(),
        "scale": plan.scale,
        "sample_day": date.fromisoformat(SAMPLE_DAY).isoformat(),
        "left_out": list(plan.leave_out),
        "only_steps": list(plan.steps),
        "steps": {},
    }


def write_evidence(output: Path, evidence: Mapping[str, Any]) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(redacted(written(evidence), private_values(os.environ)))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stand-in", action="store_true")
    parser.add_argument("--evidence", type=Path, required=True)
    arguments = parser.parse_args()
    signal.signal(signal.SIGTERM, stop)
    chosen = on_the_stand_in if arguments.stand_in else real
    # The folder holds the project's stack.yml, which names the Google Cloud project,
    # so it goes when the run ends.
    with (
        tempfile.TemporaryDirectory(prefix="mb_e2e_") as folder,
        pytest.MonkeyPatch.context() as patch,
    ):
        chosen(Path(folder).resolve(), patch, arguments.evidence)


if __name__ == "__main__":
    main()
