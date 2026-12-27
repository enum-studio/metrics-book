"""A bounded read of approved fields in one model on the build lane."""

import re
from collections.abc import Mapping
from dataclasses import dataclass, field

from psycopg.sql import SQL, Composed, Identifier

from metrics_book.project.profile_settings import approved_category_labels
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.model_profile import (
    CategoryDeclarations,
)

NAME = re.compile(r"[a-z_][a-z0-9_]{0,127}")
ROWS = 50
COLUMNS = 12
# What catalog_model_preview_relation_check takes. A larger one fails the whole sync.
DESCRIPTOR_BYTES = 4096
# The same of catalog_demo_profile_binding_relation_check.
BINDING_BYTES = 32768
DEMO_PROFILE_COLUMNS = 128
CELL = 256
PreviewRows = list[list[str | None]]
# The most text one sample of a cloud relation holds. It fits in a message to the
# DuckDB child (native.MAX_BYTES) and in a request to BigQuery (10 MB).
SAMPLE_BYTES = 3 * 1024 * 1024
DUCKDB_TYPE = re.compile(r"[A-Z][A-Z ]*(?:\(\d{1,2}, \d{1,2}\))?")


@dataclass(frozen=True)
class Sample:
    """The first rows of a relation that DuckDB does not hold, as text with the DuckDB
    type of each column. `more` is whether the relation has other rows."""

    types: tuple[str, ...]
    rows: PreviewRows
    more: bool

    def __post_init__(self) -> None:
        if any(DUCKDB_TYPE.fullmatch(kind) is None for kind in self.types) or any(
            len(row) != len(self.types) for row in self.rows
        ):
            raise WarehouseError("model_preview_sample")


@dataclass(frozen=True)
class ModelPreviewRelation:
    name: str
    schema: str
    alias: str
    columns: tuple[str, ...]
    publication_run: str
    mart: bool
    synthetic: bool
    raw: bool = False
    profile_categories: CategoryDeclarations = field(default_factory=dict)
    profile_identifiers: frozenset[str] = frozenset()
    full_profile: bool = False
    # What BigQuery must hold for the proof to say something of it, by schema.name: the
    # digest (cloud_sql.definition_digest) of the SQL of the model where dbt makes it a
    # view and of each view it reads, and nothing for a table that the views read.
    views: Mapping[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if (
            any(
                not isinstance(name, str) or NAME.fullmatch(name) is None
                for name in (self.name, self.schema, self.alias, *self.columns)
            )
            or not 1
            <= len(self.columns)
            <= (DEMO_PROFILE_COLUMNS if self.full_profile else COLUMNS)
            or (self.full_profile and not self.synthetic)
            or len(set(self.columns)) != len(self.columns)
            or any(
                name not in self.columns
                or (labels != () and approved_category_labels(labels) is None)
                for name, labels in self.profile_categories.items()
            )
            or not self.profile_identifiers.issubset(self.columns)
            or not isinstance(self.raw, bool)
            or (self.raw and (self.mart or not self.schema.startswith("raw_")))
            or (
                not self.raw
                and not self.mart
                and self.schema not in {"staging", "intermediate"}
            )
            or not isinstance(self.mart, bool)
            or not isinstance(self.synthetic, bool)
        ):
            raise WarehouseError("model_preview_relation")

    @property
    def descriptor(self) -> dict[str, object]:
        return {
            "schema": self.schema,
            "alias": self.alias,
            "columns": list(self.columns),
            "mart": self.mart,
            **({"raw": True} if self.raw else {}),
            **({"full_profile": True} if self.full_profile else {}),
            **({"views": dict(self.views)} if self.views else {}),
            **(
                {"profile_identifiers": sorted(self.profile_identifiers)}
                if self.profile_identifiers
                else {}
            ),
            **(
                {"profile_categories": dict(self.profile_categories)}
                if self.profile_categories
                else {}
            ),
        }


def preview_query(
    table: Identifier, columns: tuple[str, ...], *, only: bool = False
) -> Composed:
    fields = SQL(", ").join(
        SQL("left(cast({} as varchar), 256)").format(Identifier(name))
        for name in columns
    )
    source = SQL("only {}").format(table) if only else table
    return SQL("select {} from {} limit 50").format(fields, source)


def preview_rows(value: object, columns: int) -> PreviewRows | None:
    if not isinstance(value, list) or len(value) > ROWS:
        return None
    rows: PreviewRows = []
    for row in value:
        if not isinstance(row, (list, tuple)) or len(row) != columns:
            return None
        record: list[str | None] = []
        for cell in row:
            if cell is None:
                record.append(None)
            elif isinstance(cell, str) and len(cell) <= CELL and "\0" not in cell:
                record.append(cell)
            else:
                return None
        rows.append(record)
    return rows
