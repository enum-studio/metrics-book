"""What the load child changes in a record so dlt's simplejson path stores what
orjson stored. docs/decisions/dependencies.md has the measured differences."""

import json
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NamedTuple
from uuid import UUID

import dlt
import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from dlt.common.schema.typing import TColumnSchema
from pydantic import BaseModel

from metrics_book_runner.pipeline_values import apply, plain

NAN = float("nan")
KEY = UUID(int=5)


class Model(BaseModel):
    id: UUID
    rate: float | None


class Pair(NamedTuple):
    id: UUID
    rate: float


@dataclass
class Record:
    id: UUID
    rate: float
    _seen: bool = True


def load_rows(folder: Path, data: Any, **hints: Any) -> list[tuple[Any, ...]]:
    """Loads one resource as the load child does on duckdb; returns id and rate."""
    hints.setdefault("columns", {"rate": {"data_type": "double"}})
    resource = dlt.resource(data, name="readings", **hints)
    source = dlt.source(lambda: resource, name="values", max_table_nesting=0)()
    apply(source, "jsonl")
    pipeline = dlt.pipeline(
        "values",
        pipelines_dir=str(folder / "dlt"),
        destination=dlt.destinations.duckdb(str(folder / "build.duckdb")),
        dataset_name="raw",
    )
    pipeline.run(source, loader_file_format="jsonl").raise_on_failed_jobs()
    with duckdb.connect(str(folder / "build.duckdb")) as connection:
        return connection.execute(
            "select id, rate from raw.readings order by id"
        ).fetchall()


def imported_file(folder: Path, **hints: Any) -> Callable[[], Iterator[Any]]:
    def rows() -> Iterator[Any]:
        path = folder / "readings.parquet"
        pq.write_table(pa.table({"id": ["a", "b"], "rate": [NAN, 1.5]}), path)
        columns: list[TColumnSchema] = [
            {"name": "id", "data_type": "text"},
            {"name": "rate", "data_type": "double"},
        ]
        marks = dlt.mark.make_hints(columns=columns, **hints)
        yield dlt.mark.with_file_import(str(path), "parquet", 2, hints=marks)

    return rows


@pytest.mark.parametrize(
    "row",
    [
        {"id": KEY, "rate": NAN},
        Model(id=KEY, rate=NAN),
        Pair(KEY, NAN),
        Record(KEY, NAN),
    ],
)
def test_a_row_of_any_kind_loads_its_uuid_as_text_and_nan_as_null(
    row: object, tmp_path: Path
) -> None:
    assert load_rows(tmp_path, [row]) == [(str(KEY), None)]


def test_a_row_a_pydantic_model_validated_still_loads(tmp_path: Path) -> None:
    row = {"id": str(KEY), "rate": NAN}
    assert load_rows(tmp_path, [row], columns=Model) == [(str(KEY), None)]


def test_arrow_and_imported_files_load_nan_as_null(tmp_path: Path) -> None:
    expected = [("a", None), ("b", 1.5)]
    table = pa.table({"id": ["a", "b"], "rate": [NAN, 1.5]})

    assert load_rows(tmp_path / "arrow", iter([table])) == expected
    assert load_rows(tmp_path / "file", imported_file(tmp_path)) == expected


def test_a_table_loaded_as_parquet_keeps_its_nan(tmp_path: Path) -> None:
    rows = load_rows(tmp_path, imported_file(tmp_path, file_format="parquet"))
    assert str(rows) == "[('a', nan), ('b', 1.5)]"


def test_a_keyless_row_at_the_cursor_is_not_loaded_twice(tmp_path: Path) -> None:
    """dlt hashes such a row as JSON to know it again in the next load."""
    row = {"id": KEY, "rate": NAN}
    hints = {
        "write_disposition": "append",
        "incremental": dlt.sources.incremental("id"),
    }

    for _ in range(2):
        rows = load_rows(tmp_path, [row], **hints)
    assert rows == [(str(KEY), None)]


def test_a_whole_number_past_64_bits_is_refused_not_rounded() -> None:
    assert plain({"n": [2**64 - 1, -(2**63)]}) == {"n": [2**64 - 1, -(2**63)]}
    for number in (2**64, -(2**63) - 1):
        with pytest.raises(ValueError, match="outside 64 bits"):
            plain({"n": [number]})


def test_a_row_with_nothing_to_replace_is_the_sources_own() -> None:
    row = {"id": 1, "rate": 1.5, "body": {"tags": ["a", {"low": 1e-7}]}}
    changed = {**row, "body": {"rate": NAN}}

    assert plain(row) is row
    assert json.dumps(plain(changed)["body"]) == '{"rate": null}'
    assert str(changed["body"]) == "{'rate': nan}"
