import json
import os
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol, runtime_checkable

import yaml

from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import (
    DATA_SOURCE_NAME,
    DATA_SOURCES_FILE,
    KEPT_RUNS,
    RUN_ID,
    WarehouseError,
    refuse_environment_references,
    refuse_unless_run_id,
    refuse_unsafe_serving_directory,
    replace_file,
)

RUN_SCHEMA_PREFIX = "marts__"
RUN_SCHEMA = r"^marts__[0-9a-f]{12}\Z"


def run_schema(run_id: str) -> str:
    refuse_unless_run_id(run_id)
    return f"{RUN_SCHEMA_PREFIX}{uuid.UUID(run_id).hex[:12]}"


@dataclass(frozen=True)
class ServedRun:
    run_id: str
    empty: bool
    marts: tuple[str, ...]


@runtime_checkable
class ReplayPublication(Protocol):
    def served_marts(self) -> ServedRun | None:
        """Read the marker, with no recoverable marts when its source is missing."""
        ...

    def retain(self, run_id: str) -> None: ...
    def cleanup_stage(self) -> None: ...


def replay_publications(
    connection: Connection, marker: ServedRun | None = None
) -> list[ServedRun]:
    history: list[ServedRun] = []
    for step_id, kind, detail in connection.execute(
        "select s.id,s.kind,s.detail from run_step s join run r on r.id=s.run_id "
        "where s.status='passed' and r.trigger <> 'bench' "
        "and s.kind in ('publish','rollback') order by s.id"
    ):
        if not isinstance(detail, dict):
            raise WarehouseError(f"publish_history_invalid: step {step_id}: detail")
        run_id = detail.get("run_id")
        marts, empty = detail.get("marts", []), detail.get("empty", False)
        if (
            not isinstance(run_id, str)
            or not RUN_ID.fullmatch(run_id)
            or not isinstance(marts, list)
            or not all(isinstance(name, str) for name in marts)
            or not isinstance(empty, bool)
        ):
            raise WarehouseError(
                f"publish_history_invalid: step {step_id}: detail fields"
            )
        if kind == "rollback":
            position = next(
                (i for i, run in enumerate(history) if run.run_id == run_id), None
            )
            if position is not None:
                history = history[position:]
        else:
            history = [
                ServedRun(run_id, empty, tuple(marts)),
                *(run for run in history if run.run_id != run_id),
            ]
    if marker is not None and (not history or history[0].run_id != marker.run_id):
        position = next(
            (i for i, run in enumerate(history) if run.run_id == marker.run_id), None
        )
        history = [marker, *history] if position is None else history[position:]
    return history


def newest_nonempty(
    history: Sequence[ServedRun], *, skip_first: bool = True
) -> str | None:
    return next(
        (
            run.run_id
            for run in history[int(skip_first) :]
            if not run.empty and run.marts
        ),
        None,
    )


def kept_after(history: Sequence[ServedRun]) -> tuple[str, ...]:
    # Retention keeps legacy non-empty rows too; rollback requires saved marts.
    nonempty = next((run.run_id for run in history if not run.empty), None)
    return tuple(
        run.run_id
        for i, run in enumerate(history)
        if i < KEPT_RUNS or run.run_id == nonempty
    )


def check_rollback(
    history: Sequence[ServedRun], actual: str | None, expected: tuple[str, str] | None
) -> tuple[str, str]:
    previous = newest_nonempty(history)
    if not history or actual is None or (expected is None and previous is None):
        raise WarehouseError(
            "rollback_no_nonempty_run: build and publish a successful run first"
        )
    if expected is None:
        current = actual
    else:
        current, previous = expected
    if previous not in {run.run_id for run in history} or actual not in {
        current,
        previous,
    }:
        raise WarehouseError("rollback_conflict")
    if actual == current and newest_nonempty(history) != previous:
        raise WarehouseError("rollback_conflict")
    target = next(run for run in history if run.run_id == previous)
    if target.empty or not target.marts:
        raise WarehouseError("rollback_empty_target")
    return current, target.run_id


def write_outbound_hosts(out_dir: Path, hosts: Iterable[str]) -> None:
    out_dir = out_dir / "gateway"
    refuse_unsafe_serving_directory(out_dir)
    replace_file(out_dir / "outbound_hosts.json", json.dumps(sorted(hosts)) + "\n")


def write_credentialed_data_source(
    out_dir: Path, data_source: dict[str, object], credential_key: str, env_name: str
) -> None:
    refuse_environment_references(data_source)
    out_dir.mkdir(parents=True, exist_ok=True)
    source = {key: value for key, value in data_source.items() if key != "connection"}
    source["connection"] = data_source["connection"]
    replace_file(
        out_dir / "data_sources.template.yml",
        yaml.safe_dump({"data_sources": {DATA_SOURCE_NAME: source}}, sort_keys=False),
    )
    replace_file(out_dir / "data_sources.credential", f"{credential_key} {env_name}\n")
    staged = out_dir / f".{DATA_SOURCES_FILE}.new"
    staged.unlink(missing_ok=True)
    staged.symlink_to("/run/anfra_credentials/data_sources.yml")
    os.replace(staged, out_dir / DATA_SOURCES_FILE)
