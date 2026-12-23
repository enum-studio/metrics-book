"""What a build half says about the marts it built, so the copy into the lake needs
no knowledge of the cloud warehouse (D12 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class SourceColumn:
    name: str
    # The warehouse's own name for the type, such as `NUMERIC(10, 2)`.
    declared: str
    # The lake's type, from the core's table for that warehouse.
    lake: str


@dataclass(frozen=True)
class SourceTable:
    """One mart in the run's dataset, from the warehouse's metadata."""

    name: str
    columns: tuple[SourceColumn, ...]
    rows: int
    logical_bytes: int
    # The date or time column the table is partitioned by, and its grain: hour, day,
    # month or year. Both None without one.
    partition_column: str | None = None
    partition_grain: str | None = None
    clustering: tuple[str, ...] = ()
