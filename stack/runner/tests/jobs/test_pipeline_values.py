"""What the load child changes in a record so dlt's simplejson path stores what
orjson stored. docs/decisions/dependencies.md has the measured differences."""

import json
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from enum import Enum
from pathlib import Path
from typing import Any, NamedTuple
from uuid import UUID

import dlt
import duckdb
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import simplejson
from dlt.common.configuration.container import Container
from dlt.common.pipeline import StateInjectableContext
from dlt.common.schema.typing import TColumnSchema
from pydantic import BaseModel

from metrics_book.project.pipelines import PipelineSettings, ResourceColumns
from metrics_book_runner.pipeline_privacy import (
    MINIMUM_KEY_CHARACTERS,
    pseudonym,
    pseudonymize_key,
)
from metrics_book_runner.pipeline_privacy import apply as apply_column_maps
from metrics_book_runner.pipeline_values import apply, orjson_floats, plain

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


def load_rows(
    folder: Path,
    data: Any,
    select: str = "id, rate",
    file_format: Any = "jsonl",
    **hints: Any,
) -> list[tuple[Any, ...]]:
    """Loads one resource as the load child does, into duckdb."""
    hints.setdefault("columns", {"rate": {"data_type": "double"}})
    resource = dlt.resource(data, name="readings", **hints)
    source = dlt.source(lambda: resource, name="values", max_table_nesting=0)()
    apply(source, file_format)
    pipeline = dlt.pipeline(
        "values",
        pipelines_dir=str(folder / "dlt"),
        destination=dlt.destinations.duckdb(str(folder / "build.duckdb")),
        dataset_name="raw",
    )
    pipeline.run(source, loader_file_format=file_format).raise_on_failed_jobs()
    with duckdb.connect(str(folder / "build.duckdb")) as connection:
        return connection.execute(
            f"select {select} from raw.readings order by id"
        ).fetchall()


def imported_file(folder: Path, **hints: Any) -> Callable[[], Iterator[Any]]:
    table = pa.table({"id": ["a", "b"], "rate": [NAN, 1.5]})

    def rows() -> Iterator[Any]:
        path = folder / "readings.parquet"
        pq.write_table(table, path)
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


@pytest.mark.parametrize("file_format", ["jsonl", "insert_values"])
def test_nan_inside_a_nested_column_of_a_table_loads_as_null(
    file_format: str, tmp_path: Path
) -> None:
    # postgres loads insert_values, where dlt writes nested columns as JSON too.
    nested = [[{"a": NAN, "b": 1.5}], [{"a": 2.0, "b": float("inf")}]]
    table = pa.table({"id": ["a", "b"], "rate": nested})
    path = tmp_path / "nested.parquet"
    pq.write_table(table, path)

    def file() -> Iterator[Any]:
        yield dlt.mark.with_file_import(str(path), "parquet", 2, hints=table)

    for name, data in (("arrow", iter([table])), ("file", file)):
        rows = load_rows(tmp_path / name, data, file_format=file_format, columns={})
        assert [json.loads(rate) for _, rate in rows] == [
            [{"a": None, "b": 1.5}],
            [{"a": 2.0, "b": None}],
        ]


def test_an_infinity_in_a_pandas_column_of_objects_loads_as_null(
    tmp_path: Path,
) -> None:
    infinity = float("inf")
    frame = pd.DataFrame(
        {"id": ["a", "b"], "rate": [infinity, 1.5], "body": [{"x": infinity}, {"x": 1}]}
    )
    frame["rate"] = frame["rate"].astype(object)

    rows = load_rows(tmp_path, iter([frame]), "id, rate, body->>'x'")

    assert rows == [("a", None, None), ("b", 1.5, "1.0")]
    assert frame["rate"][0] == infinity  # the source's own frame is left alone


@pytest.mark.parametrize(
    "text",
    [
        '{"n":1e999}',
        '{"n":' + "9" * 400 + "}",
        r'"\ud800"',
        "\ufeff{}",
        "[" * 1025 + "]" * 1025,
        "[" * 20_000 + "]" * 20_000,
    ],
    ids=["infinity", "400 digits", "half a pair", "mark", "deep", "deeper"],
)
def test_json_text_orjson_refused_still_loads_as_text(
    text: str, tmp_path: Path
) -> None:
    columns: Any = {"body": {"data_type": "json"}}
    rows = [{"id": 1, "body": text}, {"id": 2, "body": '{"n":1}'}]

    loaded = load_rows(tmp_path, rows, "id, body, body__v_text", columns=columns)

    assert loaded == [(1, None, text), (2, '{"n":1}', None)]


def test_odd_text_moves_only_out_of_a_json_column(tmp_path: Path) -> None:
    """A column no hint names is json where its first value is an object."""
    rows = [
        {"id": 1, "body": {"a": 1}, "code": "7a"},
        {"id": 2, "body": "1e999", "code": "1e999"},
    ]
    select = "id, body, body__v_text, code"

    assert load_rows(tmp_path, rows, select, columns={}) == [
        (1, '{"a":1}', None, "7a"),
        (2, None, "1e999", "1e999"),
    ]


def test_a_table_loaded_as_parquet_keeps_its_nan(tmp_path: Path) -> None:
    rows = load_rows(tmp_path, imported_file(tmp_path, file_format="parquet"))
    assert str(rows) == "[('a', nan), ('b', 1.5)]"


def test_a_keyless_row_at_the_cursor_is_not_loaded_twice(tmp_path: Path) -> None:
    """dlt hashes such a row as JSON to know it again in the next load."""
    row = {"id": KEY, "rate": NAN}
    hints: Any = {
        "write_disposition": "append",
        "incremental": dlt.sources.incremental("id"),
    }

    for _ in range(2):
        rows = load_rows(tmp_path, [row], **hints)
    assert rows == [(str(KEY), None)]


# What dlt 1.31.0 stored for HASHED with orjson 3.13.0: an scd2 row's version and
# the hashes an incremental keeps of the rows at the last cursor value.
HASHED = {
    "id": datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC),
    "rate": 1.5e-5,
    "body": {"low": [1e-7, 1.234e-5], "price": Decimal("1.50"), "key": KEY},
    "text": '{"n":1e999}',
}
ROW_VERSION = "WsebWUF79IFYyQ"
WHOLE_ROW_HASH = "zwF9QNz3BGHw"
KEY_HASH = "uMNPSTbKjW0N"
JSON_TEXT: Any = {"text": {"data_type": "json"}}


def test_an_unchanged_scd2_row_keeps_the_version_orjson_gave_it(
    tmp_path: Path,
) -> None:
    scd2: Any = {"disposition": "merge", "strategy": "scd2"}
    for _ in range(2):
        rows = load_rows(
            tmp_path,
            [HASHED],
            "_dlt_id, _dlt_valid_to, rate, text__v_text",
            write_disposition=scd2,
            columns=JSON_TEXT,
        )
    assert rows == [(ROW_VERSION, None, 1.5e-5, '{"n":1e999}')]


@pytest.mark.parametrize(
    ("key", "expected"), [([], WHOLE_ROW_HASH), (["rate"], KEY_HASH)]
)
def test_the_incremental_step_hashes_a_row_as_orjson_wrote_it(
    key: list[str], expected: str, tmp_path: Path
) -> None:
    resource = dlt.resource(
        [HASHED],
        name="readings",
        primary_key=key,
        columns=JSON_TEXT,
        incremental=dlt.sources.incremental("id"),
    )
    source = dlt.source(lambda: resource, name="values", max_table_nesting=0)()
    apply(source, "jsonl")
    pipeline = dlt.pipeline("hashes", pipelines_dir=str(tmp_path), destination="duckdb")
    pipeline.extract(source)

    state = pipeline.state["sources"]["values"]["resources"]["readings"]
    assert state["incremental"]["id"]["unique_hashes"] == [expected]


def test_dropped_and_hashed_columns_go_before_the_values_step(tmp_path: Path) -> None:
    """A value the values step refuses must not stop a load that drops it, and
    a pseudonym is made of the source's value, not of one that step rewrote."""
    rows = [{"id": 1, "rate": 1.5, "secret": 2**70, "email": "a@example.com"}]
    resource = dlt.resource(
        rows, name="readings", incremental=dlt.sources.incremental("id")
    )
    source = dlt.source(lambda: resource, name="values", max_table_nesting=0)()
    columns = ResourceColumns(drop=("secret",), pseudonymize=("email",))
    key = pseudonymize_key("s" * MINIMUM_KEY_CHARACTERS)

    # The load child adds the steps in this order (jobs/load.py).
    apply_column_maps(source, PipelineSettings(resources={"readings": columns}), key)
    apply(source, "jsonl")

    pipe = source.resources["readings"]._pipe
    steps = [type(step).__name__ for step in pipe.steps[1:]]
    assert steps == ["MapItem", "PlainValues", "Incremental", "RowsAsBefore"]
    expected = {"id": 1, "rate": 1.5, "email": pseudonym(key, "a@example.com", "x")}
    with Container().injectable_context(StateInjectableContext(state={})):
        assert list(source) == [expected]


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


def test_a_float_with_a_repr_of_its_own_is_spelled_by_its_number() -> None:
    class Rate(float, Enum):
        LOW = 1.5e-5

    assert simplejson.dumps(orjson_floats({"rate": Rate.LOW})) == '{"rate": 0.000015}'
