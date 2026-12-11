"""A load's DuckDB leaves room for what the load's own process already holds."""

from pathlib import Path
from typing import Any, ClassVar

import dlt
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from dlt.common.destination import Destination

from metrics_book.dbt_profile import (
    DUCKDB_HEADROOM_SETTING,
    MIN_DUCKDB_HEADROOM_BYTES,
    MIN_DUCKDB_MIB,
    duckdb_budget,
)
from metrics_book_runner.jobs.load import peak_memory_bytes, run_steps
from metrics_book_runner.warehouses import duckdb as duckdb_warehouse

MIB = 2**20
GIB = 2**30
# A larger real project's first 0.5.0 load: pyarrow decoded one Parquet file's
# 631 MiB footer into about 5 GiB in the load's process, and the jobs
# container's 25 GB limit killed the load at the 1 GiB default headroom.
JOBS_LIMIT = 25 * 10**9
HELD_BY_THE_FOOTER = 5 * GIB


def duckdb_mib(limit: int, held: int) -> int:
    value = duckdb_budget(limit, held)["duckdb_memory_limit_mib"]["value"]
    assert isinstance(value, int)
    return value


def test_the_large_footer_load_fits_where_the_default_did_not(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(DUCKDB_HEADROOM_SETTING, raising=False)

    # The default, which knows nothing of what the process holds, overflows.
    assert duckdb_mib(JOBS_LIMIT, 0) * MIB + HELD_BY_THE_FOOTER > JOBS_LIMIT
    # Measured, DuckDB's budget and what the process holds fit, with room for
    # what DuckDB does not count.
    assert (
        duckdb_mib(JOBS_LIMIT, HELD_BY_THE_FOOTER) * MIB
        + HELD_BY_THE_FOOTER
        + MIN_DUCKDB_HEADROOM_BYTES
        <= JOBS_LIMIT
    )


def test_a_small_load_keeps_the_default_and_an_operator_floor_still_wins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(DUCKDB_HEADROOM_SETTING, raising=False)
    assert duckdb_mib(2560 * MIB, 300 * MIB) == duckdb_mib(2560 * MIB, 0) == 1536

    monkeypatch.setenv(DUCKDB_HEADROOM_SETTING, str(8 * GIB))
    assert duckdb_mib(JOBS_LIMIT, HELD_BY_THE_FOOTER) == (JOBS_LIMIT - 8 * GIB) // MIB


def test_duckdb_never_gets_less_than_its_minimum(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(DUCKDB_HEADROOM_SETTING, raising=False)

    assert duckdb_mib(2560 * MIB, 2400 * MIB) == MIN_DUCKDB_MIB


class Recording:
    """A warehouse that loads into a DuckDB file and keeps what the load step
    was told the process holds."""

    dlt_loader_file_format = "jsonl"

    def __init__(self, path: Path) -> None:
        self.path = path
        self.held: list[int] = []

    def dlt_destination(self, held_bytes: int = 0) -> Destination[Any, Any]:
        self.held.append(held_bytes)
        return dlt.destinations.duckdb(str(self.path))


def test_the_load_step_is_told_what_extract_and_normalize_held(
    tmp_path: Path,
) -> None:
    # A file a source imports, as one loading an export's files does, with a
    # footer of many row groups that normalize decodes into this process.
    export = tmp_path / "export.parquet"
    columns = {f"c{i}": list(range(2000)) for i in range(20)}
    pq.write_table(pa.table(columns), export, row_group_size=10)

    # An imported file brings no schema: the resource declares its columns.
    @dlt.resource(name="events", columns={c: {"data_type": "bigint"} for c in columns})
    def events() -> Any:
        yield dlt.mark.with_file_import(str(export), "parquet", 2000)

    @dlt.source(name="probe")
    def probe() -> Any:
        return events()

    warehouse = Recording(tmp_path / "warehouse.duckdb")
    pipeline = dlt.pipeline(
        pipeline_name="headroom",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_headroom",
    )
    before = peak_memory_bytes()

    steps = run_steps(pipeline, warehouse, probe(), "jsonl")  # type: ignore[arg-type]

    steps.loaded.raise_on_failed_jobs()
    assert steps.normalized is not None
    assert steps.normalized.row_counts["events"] == 2000
    # Opened once to create the pipeline and once for the load step, the
    # second after normalize, with the peak this process had reached by then.
    assert len(warehouse.held) == 2
    assert before <= warehouse.held[1] <= peak_memory_bytes()


# A source holds this while it extracts, as pyarrow kept the decoded footer of
# the larger real project's first file, so the process's peak passes it.
HELD_BY_THE_SOURCE: list[bytearray] = []


def test_a_large_first_input_on_a_fresh_state_fits_without_a_setting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The failed load's shape: a fresh project, no DUCKDB_HEADROOM_BYTES, and
    a first input that leaves more held in the load's process than the 1 GiB
    default leaves room for, beside what DuckDB does not count. Nothing is
    learned from an earlier run: the load step's DuckDB is sized in this one."""
    monkeypatch.delenv(DUCKDB_HEADROOM_SETTING, raising=False)
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    limit = 8 * GIB
    cgroup = tmp_path / "cgroup"
    cgroup.mkdir()
    (cgroup / "memory.max").write_text(str(limit))
    monkeypatch.setattr(duckdb_warehouse, "CGROUP_ROOT", cgroup)

    @dlt.resource(name="events")
    def events() -> Any:
        # Written, not only reserved, so every page counts in resident memory.
        HELD_BY_THE_SOURCE.append(bytearray(b"\x01") * (600 * MIB))
        yield [{"id": index} for index in range(100)]

    @dlt.source(name="first")
    def first() -> Any:
        return events()

    class Measured(duckdb_warehouse.DuckdbWarehouse):
        """The DuckDB warehouse, keeping the budget the load step got."""

        budgets: ClassVar[list[tuple[int, str]]] = []

        def dlt_destination(self, held_bytes: int = 0) -> Destination[Any, Any]:
            destination = super().dlt_destination(held_bytes)
            credentials = destination.config_params["credentials"]
            self.budgets.append((held_bytes, credentials.global_config["memory_limit"]))
            return destination

    warehouse = Measured(build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts")
    pipeline = dlt.pipeline(
        pipeline_name="first",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_first",
    )
    try:
        steps = run_steps(pipeline, warehouse, first(), "jsonl")  # type: ignore[arg-type]
        steps.loaded.raise_on_failed_jobs()
    finally:
        HELD_BY_THE_SOURCE.clear()

    held, budget = Measured.budgets[-1]
    duckdb_bytes = int(budget.removesuffix("MiB")) * MIB
    assert held >= 600 * MIB
    # The 1 GiB default leaves DuckDB a budget that, beside what the process
    # holds and what DuckDB does not count, passes the container's limit.
    assert limit - GIB + held + MIN_DUCKDB_HEADROOM_BYTES > limit
    # The load step's DuckDB, sized in this run, leaves room for both.
    assert duckdb_bytes + held + MIN_DUCKDB_HEADROOM_BYTES <= limit
