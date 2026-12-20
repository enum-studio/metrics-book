import gzip
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import dlt
import duckdb
import pytest
from dlt.common.pipeline import LoadInfo
from dlt.pipeline.exceptions import PipelineStepFailed

from metrics_book_runner.warehouses.duckdb_pipeline import (
    DuckdbDestination,
    DucklakeDestination,
    holds_nothing,
)

pytestmark = pytest.mark.usefixtures("no_telemetry")
NOTHING = gzip.compress(b"", mtime=0)
ROW = b'{"id":"a"}\n'


@pytest.fixture
def no_telemetry(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")


@pytest.mark.parametrize(
    ("name", "content", "expected"),
    [
        ("stock.1a.0.jsonl.gz", NOTHING, True),
        ("stock.1a.0.jsonl.gz", gzip.compress(ROW, mtime=0), False),
        ("stock.1a.0.jsonl", ROW, False),
        # Cut short, or it could be: what it held is not known, so DuckDB reads
        # or refuses it.
        ("stock.1a.0.jsonl", b"", False),
        ("stock.1a.0.jsonl.gz", b"", False),
        ("stock.1a.0.jsonl.gz", NOTHING[:-4], False),
        ("stock.1a.0.jsonl.gz", gzip.compress(ROW, mtime=0)[:12], False),
        ("stock.1a.0.jsonl.gz", b"not compressed", False),
        ("stock.1a.0.parquet", b"", False),
    ],
)
def test_only_a_whole_json_lines_file_without_a_byte_holds_nothing(
    tmp_path: Path, name: str, content: bytes, expected: bool
) -> None:
    path = tmp_path / name
    path.write_bytes(content)
    assert holds_nothing(path) is expected


def a_pipeline(root: Path) -> dlt.Pipeline:
    return dlt.pipeline(
        "shop",
        destination=DuckdbDestination(str(root / "build.duckdb")),
        dataset_name="raw",
        pipelines_dir=str(root / "dlt"),
    )


def stock(*rows: dict[str, object], columns: bool = False) -> Any:
    def pages() -> Iterator[Any]:
        if columns:
            yield dlt.mark.materialize_table_schema()
        yield from rows

    return dlt.resource(
        pages,
        name="stock",
        write_disposition="replace",
        columns={"id": {"data_type": "text"}},
    )


def ids(root: Path) -> list[tuple[str]]:
    with duckdb.connect(str(root / "build.duckdb"), read_only=True) as connection:
        return connection.execute("select id from raw.stock").fetchall()


def run(pipeline: dlt.Pipeline, resource: Any) -> LoadInfo:
    return pipeline.run(resource, loader_file_format="jsonl")


@pytest.mark.parametrize("strategy", ["truncate-and-insert", "insert-from-staging"])
def test_a_table_is_emptied_by_either_way_to_replace_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, strategy: str
) -> None:
    monkeypatch.setenv("DESTINATION__REPLACE_STRATEGY", strategy)
    pipeline = a_pipeline(tmp_path)
    # A source that names its columns gets its table before its first row.
    run(pipeline, stock(columns=True)).raise_on_failed_jobs()
    assert ids(tmp_path) == []
    run(pipeline, stock({"id": "a"})).raise_on_failed_jobs()
    assert ids(tmp_path) == [("a",)]
    run(pipeline, stock()).raise_on_failed_jobs()
    assert ids(tmp_path) == []


def test_a_load_file_cut_short_still_fails_the_load(tmp_path: Path) -> None:
    pipeline = a_pipeline(tmp_path)
    pipeline.extract(stock({"id": "a"}), loader_file_format="jsonl")
    pipeline.normalize()
    [file] = (tmp_path / "dlt").rglob("new_jobs/stock.*.jsonl.gz")
    file.write_bytes(b"")
    with pytest.raises(PipelineStepFailed, match="Input is not a GZIP stream"):
        pipeline.load().raise_on_failed_jobs()


def test_dlt_knows_each_destination_by_its_own_name() -> None:
    # Its settings and a pipeline's stored state are found by these two.
    for destination, plain in (
        (DuckdbDestination("build.duckdb"), dlt.destinations.duckdb("build.duckdb")),
        (DucklakeDestination(), dlt.destinations.ducklake()),
    ):
        assert destination.destination_name == plain.destination_name
        assert destination.destination_type == plain.destination_type
