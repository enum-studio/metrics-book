import json
import os
import subprocess
import sys
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import dlt
import pytest

from metrics_book.project import ProjectError, validate
from metrics_book.record_publish import (
    published_types,
    record_columns,
    record_row,
    record_source,
)
from metrics_book_runner.jobs.load import record_engine, run
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

TEMPLATE = Path(__file__).resolve().parents[4] / "templates/ecommerce"

FIELDS = [
    {"name": "text", "type": "text"},
    {"name": "amount", "type": "number", "scale": 9},
    {"name": "day", "type": "date"},
    {"name": "done", "type": "bool"},
    {"name": "status", "type": "choice"},
    {"name": "assignee", "type": "person"},
]
ROW = {
    "id": "00000000-0000-4000-8000-000000000000",
    "type": "customer_note",
    "entity_key": "C-1",
    "fields": {
        "text": "called",
        "amount": "12.125",
        "day": "2026-11-24",
        "done": False,
        "status": "open",
        "assignee": "person",
        "extra": "drop",
    },
    "author": "author",
    "created_at": "2026-11-23T10:00:00+00:00",
    "updated_at": "2026-11-24T10:00:00+00:00",
}


def test_declared_fields_become_typed_columns_without_extra_fields() -> None:
    columns = record_columns(FIELDS)
    assert {
        key: columns[key]["data_type"]
        for key in ("text", "amount", "day", "done", "status", "assignee")
    } == {
        "text": "text",
        "amount": "decimal",
        "day": "date",
        "done": "bool",
        "status": "text",
        "assignee": "text",
    }
    row = record_row(ROW, FIELDS)
    assert row == {
        "_record_id": ROW["id"],
        "_entity_key": "C-1",
        "_author": "author",
        "_created_at": datetime.fromisoformat(str(ROW["created_at"])),
        "_updated_at": datetime.fromisoformat(str(ROW["updated_at"])),
        "text": "called",
        "amount": Decimal("12.125"),
        "day": date(2026, 11, 24),
        "done": False,
        "status": "open",
        "assignee": "person",
    }


@pytest.mark.parametrize(
    "name", ["record_id", "entity_key", "author", "created_at", "updated_at", "id"]
)
def test_missing_values_are_null_and_metadata_cannot_collide(name: str) -> None:
    row = record_row(ROW, [{"name": name, "type": "text"}])
    assert row[name] is None
    for column in record_columns([]):
        assert row[column] == record_row(ROW, [])[column]


@pytest.mark.parametrize("value", ["0.1234567891", "1e29"])
def test_number_fields_assert_the_database_precision_invariant(value: str) -> None:
    with pytest.raises(ValueError, match=r"records\.publish_invariant"):
        record_row({**ROW, "fields": {"amount": value}}, FIELDS)


def test_number_columns_declare_the_exact_supported_precision() -> None:
    column = record_columns(FIELDS)["amount"]
    assert (column["precision"], column["scale"]) == (38, 9)
    for value in ("12345678901234567890123456789.123456789", "0E+40", "1.0000000000"):
        assert record_row({**ROW, "fields": {"amount": value}}, FIELDS)[
            "amount"
        ] == Decimal(value)


def test_each_resource_replaces_its_table_even_when_empty(tmp_path: Path) -> None:
    (tmp_path / "customer_note.jsonl").write_text(json.dumps(ROW) + "\n")
    definitions = {"customer_note": FIELDS, "empty_note": []}
    (tmp_path / "empty_note.jsonl").write_text("")
    source = record_source(tmp_path, definitions)
    resource = source.resources["customer_note"]
    assert resource.write_disposition == "replace"
    assert list(resource) == [record_row(ROW, FIELDS)]
    empty = source.resources["empty_note"]
    assert empty.write_disposition == "replace"
    assert list(empty) == []
    assert empty.compute_table_schema()["columns"]["_record_id"]["data_type"] == "text"


def test_empty_type_materializes_a_load_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    (tmp_path / "empty_note.jsonl").write_text("")
    pipeline = dlt.pipeline(
        pipeline_name="records", pipelines_dir=str(tmp_path / "dlt")
    )
    pipeline.extract(record_source(tmp_path, {"empty_note": []}))
    (package_id,) = pipeline.list_extracted_load_packages()
    package = pipeline.get_load_package_info(package_id)
    assert "empty_note" in {
        job.job_file_info.table_name for job in package.jobs["new_jobs"]
    }


@pytest.mark.parametrize("count", [0, 1])
def test_template_budget_loads_into_duckdb_with_or_without_rows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, count: int
) -> None:
    # A fresh stack has no budget yet; read_json gave an empty JSONL file one
    # column named json, and the records step failed on the budget table.
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    definitions = published_types(TEMPLATE)
    fields = definitions["budget"]
    row = {**ROW, "type": "budget", "entity_key": None, "fields": {"value": "10.50"}}
    (tmp_path / "budget.jsonl").write_text((json.dumps(row) + "\n") * count)
    pipeline = dlt.pipeline(
        pipeline_name="records",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=dlt.destinations.duckdb(str(tmp_path / "build.duckdb")),
        dataset_name="raw_records",
    )
    pipeline.run(
        record_source(tmp_path, definitions),
        loader_file_format=DuckdbWarehouse.dlt_loader_file_format,
    ).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        described = client.execute_sql("describe raw_records.budget")
        loaded = client.execute_sql("select value from raw_records.budget")
    assert described is not None
    assert [name for name, *_ in described if not name.startswith("_dlt")] == list(
        record_columns(fields)
    )
    assert dict((name, kind) for name, kind, *_ in described)["value"] == (
        "DECIMAL(38,2)"
    )
    assert loaded == [(Decimal("10.50"),)] * count
    # Hiding every budget later replaces the table with no rows.
    (tmp_path / "budget.jsonl").write_text("")
    pipeline.run(
        record_source(tmp_path, definitions),
        loader_file_format=DuckdbWarehouse.dlt_loader_file_format,
    ).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        assert client.execute_sql("select count(*) from raw_records.budget") == [(0,)]


@pytest.mark.parametrize("layout", ["absent", "unpublished"])
def test_no_published_type_needs_no_database(
    tmp_path: Path, layout: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
    if layout == "unpublished":
        (tmp_path / "records").mkdir()
        (tmp_path / "records/customer_note.yml").write_text("fields: []\nedit: own\n")
    assert published_types(tmp_path) == {}
    # A context without a database, and with a warehouse that only clears its own
    # leftovers and is told of no dataset, cannot open either one.
    prepared: list[list[str]] = []
    steps: list[dict[str, object]] = []
    run(
        SimpleNamespace(
            args={},
            project=SimpleNamespace(root=tmp_path),
            warehouse=SimpleNamespace(
                clear_stale_build=lambda: None, prepare_load=prepared.append
            ),
            record_step=lambda *args, **kwargs: steps.append(kwargs),
        )
    )
    assert steps == []
    assert prepared == [[]]


@pytest.mark.parametrize("name", tuple(record_columns([])))
def test_deployed_fields_cannot_use_reserved_column_names(name: str) -> None:
    with pytest.raises(ProjectError):
        validate(
            "records/customer_note.yml",
            {
                "entity": "customers.customer_id",
                "key": "customers.customer_id",
                "fields": [{"name": name, "type": "text", "max": 280}],
                "edit": "own",
                "publish": True,
            },
            "record_type",
        )


@pytest.mark.parametrize("scale", [0, 2, 9])
def test_number_columns_use_the_declared_scale(scale: int) -> None:
    fields = [{"name": "amount", "type": "number", "scale": scale}]
    column = record_columns(fields)["amount"]
    assert (column["precision"], column["scale"]) == (38, scale)
    assert record_row({**ROW, "fields": {"amount": "1"}}, fields)["amount"] == Decimal(
        1
    )
    with pytest.raises(ValueError, match=r"records\.publish_invariant"):
        record_row({**ROW, "fields": {"amount": "0." + "0" * scale + "1"}}, fields)


def test_decimal_invariant_survives_optimized_python() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-O",
            "-c",
            """
import json, sys
from metrics_book.record_publish import record_row
payload = json.load(sys.stdin)
try:
    record_row(payload['row'], payload['fields'])
except ValueError as error:
    print(json.dumps({'name': type(error).__name__,
                      'code': error.code, 'field': error.field}))
else:
    raise SystemExit('invalid decimal reached the destination')
""",
        ],
        input=json.dumps(
            {"row": {**ROW, "fields": {"amount": "0.1234567891"}}, "fields": FIELDS}
        ),
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        "name": "RecordPublishInvariantError",
        "code": "records.publish_invariant",
        "field": "amount",
    }


@pytest.mark.parametrize("scheme", ["postgres", "postgresql"])
def test_record_engine_loads_the_configured_app_database_dialect(
    monkeypatch: pytest.MonkeyPatch, scheme: str
) -> None:
    configured = (
        f"{scheme}://jobs_rw@localhost:5432/metrics_book?application_name=records"
    )
    monkeypatch.setenv("DATABASE_URL", configured)
    engine = record_engine()
    try:
        assert engine.dialect.name == "postgresql"
        assert engine.dialect.driver == "psycopg"
        assert engine.url.username == "jobs_rw"
        assert engine.url.host == "localhost"
        assert engine.url.port == 5432
        assert engine.url.database == "metrics_book"
        assert engine.url.query == {"application_name": "records"}
        assert os.environ["DATABASE_URL"] == configured
    finally:
        engine.dispose()


@pytest.mark.parametrize("dimension,value", [(None, None), ("country", "DK")])
def test_period_metadata_is_published_only_for_period_types(
    dimension: str | None, value: str | None
) -> None:
    source = {
        **ROW,
        "attach_metric": "net_sales",
        "period_start": "2032-01-01",
        "period_end": "2032-01-31",
        "grain": "month",
        "split_dimension": dimension,
        "split_value": value,
    }
    columns = record_columns(FIELDS, period=True)
    row = record_row(source, FIELDS, period=True)
    extra = {
        "_attach_metric": "net_sales",
        "_period_start": date(2032, 1, 1),
        "_period_end": date(2032, 1, 31),
        "_grain": "month",
        "_split_dimension": dimension,
        "_split_value": value,
    }
    assert row == record_row(ROW, FIELDS) | extra
    assert set(columns) == set(record_columns(FIELDS)) | set(extra)
    assert columns["_period_start"]["data_type"] == "date"
    assert columns["_period_end"]["data_type"] == "date"
    assert record_row(source, FIELDS) == record_row(ROW, FIELDS)


@pytest.mark.parametrize("split", [False, True])
def test_period_columns_load_into_each_warehouse(
    warehouse: Warehouse,
    tmp_path: Path,
    split: bool,
) -> None:
    row = {
        **ROW,
        "entity_key": None,
        "attach_metric": "net_sales",
        "period_start": "2032-01-01",
        "period_end": "2032-01-31",
        "grain": "month",
        "split_dimension": "country" if split else None,
        "split_value": "DK" if split else None,
        "fields": {"amount": "1200.25"},
    }
    (tmp_path / "budget.jsonl").write_text(json.dumps(row) + "\n")
    fields = [{"name": "amount", "type": "number", "scale": 2}]
    source = record_source(tmp_path, {"budget": fields}, period_types={"budget"})
    pipeline = dlt.pipeline(
        pipeline_name="records_budget",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_records",
    )
    pipeline.run(source).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        assert client.execute_sql(
            "select _attach_metric,_period_start,_period_end,_grain,"
            "_split_dimension,_split_value,amount from raw_records.budget"
        ) == [
            (
                "net_sales",
                date(2032, 1, 1),
                date(2032, 1, 31),
                "month",
                "country" if split else None,
                "DK" if split else None,
                Decimal("1200.25"),
            )
        ]
    (tmp_path / "empty_budget.jsonl").write_text("")
    empty = record_source(
        tmp_path, {"empty_budget": fields}, period_types={"empty_budget"}
    )
    pipeline.run(empty).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        assert (
            client.execute_sql(
                "select _attach_metric,_period_start,_period_end,_grain,"
                "_split_dimension,_split_value,amount from raw_records.empty_budget"
            )
            == []
        )
    # Replacing a previously populated type must also leave an empty table
    # with its metadata and declared decimal column intact.
    (tmp_path / "budget.jsonl").write_text("")
    replacement = record_source(tmp_path, {"budget": fields}, period_types={"budget"})
    pipeline.run(replacement).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        assert (
            client.execute_sql(
                "select _attach_metric,_period_start,_period_end,_grain,"
                "_split_dimension,_split_value,amount from raw_records.budget"
            )
            == []
        )


@pytest.mark.parametrize("period", [False, True])
def test_empty_types_and_replacements_load_on_duckdb(
    tmp_path: Path, period: bool
) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "warehouse.duckdb", marts=tmp_path / "marts"
    )
    fields = [{"name": "amount", "type": "number", "scale": 2}]
    periods = {"budget"} if period else set()
    path = tmp_path / "budget.jsonl"
    pipeline = dlt.pipeline(
        pipeline_name="empty_records",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_records",
    )
    populated = {
        **ROW,
        "attach_metric": "net_sales",
        "period_start": "2032-01-01",
        "period_end": "2032-01-31",
        "grain": "month",
        "split_dimension": None,
        "split_value": None,
        "fields": {"amount": "1200.25"},
    }
    for rows, expected_count in [("", 0), (json.dumps(populated) + "\n", 1), ("", 0)]:
        path.write_text(rows)
        source = record_source(tmp_path, {"budget": fields}, period_types=periods)
        pipeline.run(source).raise_on_failed_jobs()
        with pipeline.sql_client() as client:
            assert client.execute_sql("select count(*) from raw_records.budget") == [
                (expected_count,)
            ]
            assert client.execute_sql("select amount from raw_records.budget") == (
                [(Decimal("1200.25"),)] if expected_count else []
            )
            columns = client.execute_sql(
                "select column_name from information_schema.columns "
                "where table_schema='raw_records' and table_name='budget'"
            )
            assert set(record_columns(fields, period=period)) <= {
                column[0] for column in columns
            }
