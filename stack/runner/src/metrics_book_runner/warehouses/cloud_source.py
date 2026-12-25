"""What a build half says about the marts it built, so the copy into the lake needs
no knowledge of the cloud warehouse (D12 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).
"""

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class SourceColumn:
    name: str
    # The warehouse's own name for the type, such as `NUMERIC(10, 2)`.
    declared: str
    # The lake's type, from the core's table for that warehouse.
    lake: str
    # The copy asks the warehouse for its values as text: DuckDB cannot read the type.
    as_text: bool = False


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
    # The warehouse refuses a query of the table without a condition on that column.
    filter_required: bool = False
    # When the warehouse last changed the table, by its own clock.
    modified: datetime | None = None


@dataclass(frozen=True)
class Partition:
    """The warehouse's own record of one partition of a mart. The copy takes two equal
    records to say that nothing wrote the partition between them."""

    rows: int
    logical_bytes: int
    modified: datetime
