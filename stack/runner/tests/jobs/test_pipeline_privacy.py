"""Columns a pipeline drops or pseudonymizes before anything is written, and
the load's disk limits. docs/standards/pipelines.md, Before the load."""

import gzip
import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import dlt
import duckdb
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from metrics_book.output import codes
from metrics_book.project.pipelines import PipelineSettings, ResourceColumns
from metrics_book_runner import disk_floor
from metrics_book_runner.jobs import load
from metrics_book_runner.jobs.load import ResourceReport
from metrics_book_runner.pipeline_privacy import (
    MINIMUM_KEY_CHARACTERS,
    apply,
    columns_dropped_before_load,
    cursor_column,
    pseudonym,
    pseudonymize_key,
    settings_key,
)
from metrics_book_runner.refusals import StepRefusal, refusal_in

SECRET = "s" * MINIMUM_KEY_CHARACTERS
KEY = pseudonymize_key(SECRET)
ROWS = [
    {
        "id": 1,
        "Email": "a@example.com",
        "notes": "note-7f3e1c",
        "updated_at": "2026-01-01",
    },
    {"id": 2, "Email": None, "notes": "note-7f3e1c", "updated_at": "2026-01-02"},
]


def settings(**resources: ResourceColumns) -> PipelineSettings:
    return PipelineSettings(resources=resources)


def shop_source(rows: list[dict[str, Any]]) -> Any:
    @dlt.resource(primary_key="id", write_disposition="merge")
    def customers(
        updated_at: dlt.sources.incremental[str] = dlt.sources.incremental(
            "updated_at"
        ),
    ) -> Iterator[list[dict[str, Any]]]:
        yield [dict(row) for row in rows]

    @dlt.source(name="shop", max_table_nesting=0)
    def source() -> Any:
        return customers

    return source()


def test_a_pseudonym_is_keyed_stable_and_never_the_value() -> None:
    first = pseudonym(KEY, "a@example.com", "customers.email")

    assert first == pseudonym(KEY, "a@example.com", "customers.email")
    assert first != pseudonym(pseudonymize_key("t" * 32), "a@example.com", "x")
    assert first is not None and first.startswith("p_") and len(first) == 34
    assert pseudonym(KEY, 42, "x") == pseudonym(KEY, "42", "x")
    assert pseudonym(KEY, None, "x") is None


@pytest.mark.parametrize("value", [1.5, True, {"a": 1}])
def test_only_text_and_whole_numbers_are_pseudonymized(value: object) -> None:
    with pytest.raises(StepRefusal) as raised:
        pseudonym(KEY, value, "customers.email")
    assert raised.value.code == codes.PIPELINES_PSEUDONYMIZE_VALUE


@pytest.mark.parametrize("secret", [None, "", "short"])
def test_a_missing_or_short_key_refuses_before_any_row(secret: str | None) -> None:
    with pytest.raises(StepRefusal) as raised:
        settings_key(
            settings(customers=ResourceColumns(pseudonymize=("email",))), secret
        )
    assert raised.value.code == codes.PIPELINES_PSEUDONYMIZE_KEY


def test_drop_alone_needs_no_key() -> None:
    maps = apply(
        shop_source(ROWS), settings(customers=ResourceColumns(drop=("notes",))), None
    )
    assert set(maps) == {"customers"}


def test_the_load_never_writes_a_dropped_or_clear_value(tmp_path: Path) -> None:
    data = shop_source(ROWS)
    maps = apply(
        data,
        settings(customers=ResourceColumns(drop=("notes",), pseudonymize=("email",))),
        KEY,
    )
    pipeline = dlt.pipeline(
        pipeline_name="shop",
        pipelines_dir=str(tmp_path / "dlt"),
        destination=dlt.destinations.duckdb(str(tmp_path / "build.duckdb")),
        dataset_name="raw_shop",
    )
    pipeline.extract(data)
    # Every file dlt wrote while it worked, before the load deletes any.
    written = b"".join(
        gzip.decompress(path.read_bytes())
        if path.suffix == ".gz"
        else path.read_bytes()
        for path in (tmp_path / "dlt").rglob("*")
        if path.is_file()
    )
    pipeline.normalize()
    pipeline.load().raise_on_failed_jobs()

    assert b"note-7f3e1c" not in written
    assert b"a@example.com" not in written
    with duckdb.connect(str(tmp_path / "build.duckdb")) as connection:
        columns = {
            row[0]
            for row in connection.execute(
                "select column_name from information_schema.columns "
                "where table_schema='raw_shop' and table_name='customers'"
            ).fetchall()
        }
        emails = connection.execute(
            "select email from raw_shop.customers order by id"
        ).fetchall()
    assert "notes" not in columns
    assert emails == [(pseudonym(KEY, "a@example.com", "x"),), (None,)]
    assert maps["customers"].counts.as_detail() == {
        "drop": {"notes": 2},
        "pseudonymize": {"email": 2},
    }


def file_source(folder: Path, *, leave_out: bool) -> Any:
    """A source that writes its own Parquet file and hands it to dlt as it is,
    the way a large file loads without passing through Python."""

    @dlt.resource(name="events")
    def events() -> Iterator[Any]:
        dropped = columns_dropped_before_load("events") if leave_out else ()
        connection = duckdb.connect()
        path = folder / "events.parquet"
        rows = connection.sql(
            "select * from (values (1, 'note-7f3e1c'), (2, 'note-7f3e1c')) t(id, notes)"
        )
        kept = [name for name in rows.columns if name not in dropped]
        rows.project(", ".join(kept)).write_parquet(str(path))
        columns = [{"name": "id", "data_type": "bigint"}]
        if not leave_out:
            columns.append({"name": "notes", "data_type": "text"})
        hints = dlt.mark.make_hints(columns=columns)
        yield dlt.mark.with_file_import(str(path), "parquet", 2, hints=hints)

    @dlt.source(name="files")
    def source() -> Any:
        return events

    return source()


def load_files(data: Any, folder: Path) -> Any:
    pipeline = dlt.pipeline(
        pipeline_name="files",
        pipelines_dir=str(folder / "dlt"),
        destination=dlt.destinations.duckdb(str(folder / "build.duckdb")),
        dataset_name="raw_files",
    )
    return pipeline.run(data)


def test_an_imported_file_loads_only_without_its_dropped_columns(
    tmp_path: Path,
) -> None:
    data = file_source(tmp_path, leave_out=True)
    maps = apply(data, settings(events=ResourceColumns(drop=("notes",))), None)
    load_files(data, tmp_path).raise_on_failed_jobs()

    assert pq.read_schema(tmp_path / "events.parquet").names == ["id"]
    with duckdb.connect(str(tmp_path / "build.duckdb")) as connection:
        assert connection.execute(
            "select id from raw_files.events order by id"
        ).fetchall() == [(1,), (2,)]
    assert maps["events"].counts.as_detail() == {
        "drop": {"notes": 2},
        "pseudonymize": {},
    }


def test_an_imported_file_still_holding_a_dropped_column_is_refused(
    tmp_path: Path,
) -> None:
    data = file_source(tmp_path, leave_out=False)
    apply(data, settings(events=ResourceColumns(drop=("notes",))), None)

    with pytest.raises(Exception) as caught:
        load_files(data, tmp_path)
    refusal = refusal_in(caught.value)  # dlt wraps what a map raises
    assert refusal is not None
    assert (refusal.code, refusal.refused.value) == (
        codes.PIPELINES_COLUMN_CONFLICT,
        "notes",
    )
    assert (
        not (tmp_path / "build.duckdb").exists()
        or not duckdb.connect(str(tmp_path / "build.duckdb"))
        .execute("select 1 from information_schema.tables where table_name='events'")
        .fetchall()
    )


def test_an_imported_file_cannot_be_pseudonymized(tmp_path: Path) -> None:
    data = file_source(tmp_path, leave_out=True)
    apply(data, settings(events=ResourceColumns(pseudonymize=("notes",))), KEY)

    with pytest.raises(Exception) as caught:
        load_files(data, tmp_path)
    refusal = refusal_in(caught.value)
    assert refusal is not None
    assert refusal.refused.field == "resources.events.pseudonymize"


def test_arrow_and_pandas_items_lose_the_same_columns() -> None:
    data = shop_source(ROWS)
    (column_map,) = apply(
        data,
        settings(customers=ResourceColumns(drop=("notes",), pseudonymize=("email",))),
        KEY,
    ).values()
    table = column_map(pa.Table.from_pylist([dict(row) for row in ROWS]))
    frame = column_map(pd.DataFrame([dict(row) for row in ROWS]))

    expected = [pseudonym(KEY, "a@example.com", "x"), None]
    assert "notes" not in table.column_names
    assert table.column("Email").to_pylist() == expected
    assert "notes" not in frame.columns
    # pandas keeps its own missing marker for the missing email.
    assert [None if pd.isna(v) else v for v in frame["Email"]] == expected


def test_a_resource_the_source_lacks_is_refused() -> None:
    with pytest.raises(StepRefusal) as raised:
        apply(
            shop_source(ROWS), settings(orders=ResourceColumns(drop=("notes",))), None
        )
    assert raised.value.code == codes.PIPELINES_RESOURCE_UNKNOWN
    assert "customers" in raised.value.refused.suggestion


@pytest.mark.parametrize(
    ("columns", "value"),
    [
        (ResourceColumns(drop=("id",)), "id"),
        (ResourceColumns(drop=("updated_at",)), "updated_at"),
        (ResourceColumns(pseudonymize=("updated_at",)), "updated_at"),
        (ResourceColumns(pseudonymize=("amount",)), "amount"),
        (ResourceColumns(drop=("amount",)), "amount"),
    ],
)
def test_a_key_cursor_or_typed_column_is_refused(
    columns: ResourceColumns, value: str
) -> None:
    data = shop_source(ROWS)
    data.resources["customers"].apply_hints(
        columns={"amount": {"data_type": "decimal"}}
    )
    with pytest.raises(StepRefusal) as raised:
        apply(data, settings(customers=columns), KEY)
    assert raised.value.code == codes.PIPELINES_COLUMN_CONFLICT
    assert raised.value.refused.value == value


def test_a_pseudonymized_primary_key_still_merges() -> None:
    apply(
        shop_source(ROWS),
        settings(customers=ResourceColumns(pseudonymize=("id",))),
        KEY,
    )


def test_a_refusal_is_one_json_line() -> None:
    refusal = StepRefusal(
        codes.BUILD_DISK_FLOOR, field="f", value=1, rule="r", suggestion="s"
    )
    assert json.loads(refusal.json())["code"] == codes.BUILD_DISK_FLOOR


def test_the_child_prints_a_wrapped_refusal_as_its_one_line(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def wrapped(*_: object) -> None:
        refusal = StepRefusal(
            codes.PIPELINES_PSEUDONYMIZE_VALUE,
            field="resources.customers.pseudonymize",
            value="float",
            rule="r",
            suggestion="s",
        )
        try:
            raise refusal
        except StepRefusal as error:
            raise RuntimeError("Pipeline execution failed at stage extract") from error

    monkeypatch.setattr(load, "load_in_child", wrapped)
    with pytest.raises(SystemExit):
        load.main(["--child", "shop", "--project-root", ".", "--result", "r"])

    line = capsys.readouterr().err.strip()
    assert json.loads(line)["code"] == codes.PIPELINES_PSEUDONYMIZE_VALUE


@contextmanager
def opened(path: Path) -> Iterator[int]:
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        yield descriptor
    finally:
        os.close(descriptor)


def test_the_watch_stops_a_package_past_its_ceiling(tmp_path: Path) -> None:
    package_work = tmp_path / "shop"
    package_work.mkdir()
    (package_work / "extracted.jsonl").write_bytes(b"x" * 64 * 1024)
    with opened(tmp_path) as work, opened(package_work) as package:
        watch = load.ScratchWatch(work, package, floor=0, ceiling=1024)

        with pytest.raises(StepRefusal) as raised:
            watch()
    assert raised.value.code == codes.LOAD_SCRATCH_CEILING
    assert isinstance(raised.value.refused.value, int)


def test_the_ceiling_follows_the_scratch_disk_unless_an_operator_sets_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    gib = 1024**3
    with opened(tmp_path) as work:
        # A first load of ~9 GB fits a host with 100 GiB free: half above the floor.
        monkeypatch.setattr(load, "free_bytes", lambda _: 100 * gib)
        assert load.scratch_ceiling(work, 2 * gib, None) == 49 * gib
        # A small disk keeps the old 8 GiB; the floor stops the load first.
        monkeypatch.setattr(load, "free_bytes", lambda _: 10 * gib)
        assert load.scratch_ceiling(work, 2 * gib, None) == 8 * gib
        # The operator's setting wins over the disk, zero included.
        assert load.scratch_ceiling(work, 2 * gib, 1024) == 1024
        assert load.scratch_ceiling(work, 2 * gib, 0) == 0


def test_the_watch_stops_a_load_below_the_disk_floor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(disk_floor, "free_bytes", lambda _: 10)
    with opened(tmp_path) as work:
        watch = load.ScratchWatch(work, work, floor=100, ceiling=2**40)

        with pytest.raises(StepRefusal) as raised:
            watch()
        assert raised.value.code == codes.BUILD_DISK_FLOOR
        with pytest.raises(StepRefusal):
            disk_floor.refuse_if_below(work, 100)


def test_the_watch_measures_at_most_every_interval(tmp_path: Path) -> None:
    now = [0.0]
    with opened(tmp_path) as work:
        watch = load.ScratchWatch(
            work, work, floor=0, ceiling=2**40, clock=lambda: now[0]
        )
        watch()
        (tmp_path / "big").write_bytes(b"x" * 8192)
        watch.ceiling = 1
        now[0] = load.WATCH_INTERVAL_SECONDS / 2
        watch()  # not measured yet
        now[0] = load.WATCH_INTERVAL_SECONDS
        with pytest.raises(StepRefusal):
            watch()


def test_the_floor_watch_checks_every_folder_and_names_the_failing_ones_free_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    low, high = tmp_path / "low", tmp_path / "high"
    low.mkdir()
    high.mkdir()
    free = {str(low): 10, str(high): 10**12}
    monkeypatch.setattr(disk_floor, "free_bytes", lambda path: free[str(path)])

    with pytest.raises(StepRefusal) as raised:
        disk_floor.FloorWatch([high, low], floor=100)()
    assert raised.value.code == codes.BUILD_DISK_FLOOR
    assert raised.value.refused.field == "BUILD_DISK_FLOOR_BYTES"
    assert raised.value.refused.value == 10
    disk_floor.FloorWatch([high, high], floor=100)()


def test_the_floor_watch_measures_at_most_every_interval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = [0.0]
    free = [10**12]
    monkeypatch.setattr(disk_floor, "free_bytes", lambda _: free[0])
    watch = disk_floor.FloorWatch([tmp_path], floor=100, clock=lambda: now[0])
    watch()
    free[0] = 10
    now[0] = disk_floor.WATCH_INTERVAL_SECONDS / 2
    watch()  # not measured yet
    now[0] = disk_floor.WATCH_INTERVAL_SECONDS
    with pytest.raises(StepRefusal):
        watch()


def test_the_floor_comes_from_build_disk_floor_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(disk_floor.BUILD_DISK_FLOOR, raising=False)
    assert disk_floor.build_floor_bytes() == 2 * 1024**3
    monkeypatch.setenv(disk_floor.BUILD_DISK_FLOOR, str(2**62))
    with pytest.raises(StepRefusal):
        disk_floor.refuse_below_floor([tmp_path])
    monkeypatch.setenv(disk_floor.BUILD_DISK_FLOOR, "0")
    disk_floor.refuse_below_floor([tmp_path, tmp_path])
    monkeypatch.setenv(disk_floor.BUILD_DISK_FLOOR, "2GiB")
    with pytest.raises(disk_floor.ByteSettingError):
        disk_floor.build_floor_bytes()


def test_a_killed_loads_scratch_is_removed_by_the_next(tmp_path: Path) -> None:
    (tmp_path / "mb_load_old/shop/dlt").mkdir(parents=True)
    (tmp_path / "kept").mkdir()

    load.remove_stale_scratch(tmp_path)

    assert sorted(path.name for path in tmp_path.iterdir()) == ["kept"]


def test_the_scratch_root_is_a_local_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(load.SCRATCH_URI, raising=False)
    assert load.scratch_root() is None
    monkeypatch.setenv(load.SCRATCH_URI, (tmp_path / "scratch").as_uri())
    assert load.scratch_root() == tmp_path / "scratch"
    assert (tmp_path / "scratch").is_dir()
    monkeypatch.setenv(load.SCRATCH_URI, "s3://bucket/scratch")
    with pytest.raises(load.PipelineError):
        load.scratch_root()


def test_the_core_and_package_dlt_settings_reach_dlt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in (*load.CORE_DLT_SETTINGS, "DATA_WRITER__BUFFER_MAX_ITEMS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(load.os, "environ", dict(load.os.environ))

    load.configure_dlt(PipelineSettings(buffer_max_items=1000))

    assert load.os.environ["LOAD__DELETE_COMPLETED_JOBS"] == "true"
    assert load.os.environ["NORMALIZE__WORKERS"] == "1"
    assert load.os.environ["DATA_WRITER__BUFFER_MAX_ITEMS"] == "1000"
    assert "EXTRACT__WORKERS" not in load.os.environ


def test_a_report_with_a_malformed_before_load_is_refused(tmp_path: Path) -> None:
    report = {
        "name": "customers",
        "started_at": "2026-01-01T00:00:00+00:00",
        "extract_ms": 1,
        "normalize_ms": 1,
        "load_ms": 1,
        "rows": 1,
        "tables": {"customers": 1},
        "before_load": {"drop": {"notes": 2}},
        "answered": True,
        "nothing_new": False,
    }
    path = tmp_path / "shop.json"
    path.write_text(json.dumps({"resources": [report]}))
    # Accepted first, so the refusal below can only come from before_load.
    assert load.read_reports(path) == [load.ResourceReport(**report)]
    report["before_load"] = {"drop": {"notes": "2"}}
    path.write_text(json.dumps({"resources": [report]}))
    with pytest.raises(load.ArtifactError):
        load.read_reports(path)


def called_source(rows: list[dict[str, Any]]) -> Any:
    """The standard's form: the source calls the resource, so dlt binds the
    cursor only when the generator starts."""

    @dlt.resource(primary_key="id", write_disposition="merge")
    def customers(
        given: list[dict[str, Any]],
        updated_at: dlt.sources.incremental[str] = dlt.sources.incremental(
            "updated_at"
        ),
    ) -> Iterator[list[dict[str, Any]]]:
        yield [dict(row) for row in given]

    @dlt.source(name="shop", max_table_nesting=0)
    def source() -> Any:
        yield customers(rows)

    return source()


@pytest.mark.parametrize(
    "path", ["updated_at", "$.updated_at", "$['updated_at']", "updated_at.at"]
)
def test_a_cursor_written_as_a_jsonpath_names_the_same_column(path: str) -> None:
    assert cursor_column(path) == "updated_at"


@pytest.mark.parametrize("kind", ["pseudonymize", "drop"])
def test_a_cursor_bound_when_the_source_calls_the_resource_is_refused(
    kind: str,
) -> None:
    data = called_source(ROWS)
    columns = ResourceColumns(**{kind: ("updated_at",)})
    apply(data, settings(customers=columns), KEY)

    with pytest.raises(Exception) as caught:
        list(data)
    refusal = refusal_in(caught.value)
    assert refusal is not None
    assert (refusal.code, refusal.refused.field, refusal.refused.value) == (
        codes.PIPELINES_COLUMN_CONFLICT,
        f"resources.customers.{kind}",
        "updated_at",
    )


def test_an_arrow_table_given_as_file_hints_is_read_by_its_schema(
    tmp_path: Path,
) -> None:
    path = tmp_path / "events.parquet"
    pq.write_table(pa.table({"id": [1]}), path)
    data = file_source(tmp_path, leave_out=True)
    (column_map,) = apply(
        data, settings(events=ResourceColumns(drop=("notes",))), None
    ).values()
    meta = dlt.mark.with_file_import(
        str(path), "parquet", 1, hints=pa.table({"id": [1], "notes": ["x"]})
    ).meta

    with pytest.raises(StepRefusal) as raised:
        column_map.imported(pa.table({"id": [1], "notes": ["x"]}), meta)
    assert raised.value.refused.value == "notes"


def test_the_scratch_root_refuses_a_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "real").mkdir()
    (tmp_path / "link").symlink_to(tmp_path / "real")
    monkeypatch.setenv(load.SCRATCH_URI, (tmp_path / "link").as_uri())

    with pytest.raises(load.PipelineError, match="symlink"):
        load.scratch_root()


def test_stale_scratch_removal_and_measuring_never_follow_a_link(
    tmp_path: Path,
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "kept").write_bytes(b"x" * 8192)
    root = tmp_path / "scratch"
    root.mkdir()
    (root / f"{load.SCRATCH_PREFIX}linked").symlink_to(outside)
    package = root / "package"
    package.mkdir()
    (package / "through").symlink_to(outside)

    with opened(package) as descriptor:
        assert load.used_bytes(descriptor) < 8192
    load.remove_stale_scratch(root)

    assert (outside / "kept").exists()


def test_only_a_package_that_pseudonymizes_gets_the_key() -> None:
    assert load.package_secrets(
        settings(customers=ResourceColumns(pseudonymize=("email",)))
    ) == (load.PSEUDONYMIZE_KEY,)
    assert (
        load.package_secrets(settings(customers=ResourceColumns(drop=("notes",)))) == ()
    )
    assert load.package_secrets(PipelineSettings()) == ()  # records, or no file


def test_a_report_counting_a_column_pipeline_yml_does_not_name_is_refused() -> None:
    named = settings(customers=ResourceColumns(drop=("notes",)))
    report = ResourceReport(
        name="customers",
        started_at="2026-12-08T00:00:00+00:00",
        extract_ms=0,
        normalize_ms=0,
        load_ms=0,
        rows=1,
        tables={},
        before_load={"drop": {"notes": 1}, "pseudonymize": {}},
    )
    assert load.before_load_named(report, named)
    assert not load.before_load_named(
        replace(report, before_load={"drop": {"email": 1}}), named
    )
