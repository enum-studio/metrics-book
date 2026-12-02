"""Step-written native inputs must never be parsed by the caller."""

from pathlib import Path

import duckdb
import pytest

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_worker_native_routes_have_no_global_identity_switch() -> None:
    import ast
    import inspect

    from metrics_book_runner.warehouses import duckdb as warehouse_module

    tree = ast.parse(inspect.getsource(warehouse_module))
    assert not any(
        isinstance(node, ast.Attribute) and node.attr == "ACTIVE"
        for node in ast.walk(tree)
    )
    assert not any(
        isinstance(node, ast.Attribute) and node.attr == "geteuid"
        for node in ast.walk(tree)
    )


def test_child_metadata_decode_does_not_fabricate_a_catalog() -> None:
    import ast
    import inspect

    from metrics_book_runner.warehouses.native_child import main

    assert not any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "Catalog"
        for node in ast.walk(ast.parse(inspect.getsource(main)))
    )


def test_coded_child_refusals_are_not_ordinary_warehouse_errors() -> None:
    from metrics_book_runner.warehouses import WarehouseError
    from metrics_book_runner.warehouses.native import WarehouseRefusalError

    assert not issubclass(WarehouseRefusalError, WarehouseError)


def test_prune_never_opens_build_in_the_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    build = tmp_path / "build.duckdb"
    with duckdb.connect(str(build)) as connection:
        connection.execute("create table example as select 42 as id")
    warehouse = DuckdbWarehouse(build_path=build, marts=tmp_path / "marts")
    warehouse.marts.mkdir()
    from warehouses_support import PUBLISH_MANIFEST, write_duckdb_run

    run = "00000000-0000-0000-0000-000000000002"
    write_duckdb_run(warehouse.marts, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    connect = duckdb.connect

    def guarded_connect(*args: object, **kwargs: object) -> object:
        # Instrument the real parser, rather than substituting a database.
        if not args or str(args[0]) == str(build):
            pytest.fail("the worker opened the step's database in process")
        return connect(*args, **kwargs)

    monkeypatch.setattr(duckdb, "connect", guarded_connect)
    with warehouse.prune_session(write=False) as connection:
        assert connection.execute("select * from example").fetchall() == [(42,)]
    with warehouse.prune_session(write=True) as connection:
        connection.execute("insert into example values (43)")
    with warehouse.prune_session(write=False) as connection:
        assert connection.execute("select count(*) from example").fetchone() == (2,)
        assert (
            warehouse.prune_catalog(connection).relations[("main", "example")]
            == "table"
        )
    assert "SEQ_SCAN" in warehouse.explain_model("select * from example").plan
    assert warehouse.source_tables(["shop"]) == [[]]
    assert "READ_PARQUET" in warehouse.explain("select * from marts.fct_orders").plan


def test_explicit_schema_views_do_not_bind_parquet(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.warehouses import ddl

    warehouse = DuckdbWarehouse(build_path=tmp_path / "build", marts=tmp_path / "marts")
    warehouse.anfra_config.mkdir()
    run = "00000000-0000-0000-0000-000000000001"
    directory = warehouse.marts / run
    directory.mkdir(parents=True)
    parquet = directory / "types.parquet"
    # These cover DuckDB's Parquet scalar families and the contract's type grammar.
    with duckdb.connect() as connection:
        connection.execute(
            "copy (select true as b, 1::tinyint as i8, 1::smallint as i16, "
            "1::integer as i32, 1::bigint as i64, 1::utinyint as u8, "
            "1::usmallint as u16, 1::uinteger as u32, 1::ubigint as u64, "
            "1::hugeint as i128, 1::uhugeint as u128, 1::float as f32, "
            "1::double as f64, 1::decimal(38, 9) as money, 'text' as text, "
            "1::decimal(4,2) as small_money, 1::decimal(9,2) as medium_money, "
            "1::decimal(18,4) as large_money, "
            "null::decimal(38,38) as full_scale, "
            "'bytes'::blob as bytes, date '2026-11-07' as day, "
            "time '12:00:00' as clock, timestamp '2026-11-07 12:00:00' as moment, "
            "timestamptz '2026-11-07 12:00:00+00' as zoned, "
            "timestamp '2026-11-07'::timestamp_s as seconds, "
            "timestamp '2026-11-07'::timestamp_ms as millis, "
            "timestamp '2026-11-07'::timestamp_ns as nanos, "
            "time '12:00:00+00'::timetz as zoned_clock, "
            "'1010'::bit as bits, '1'::json as document, "
            "null::time_ns as nano_clock, 1::variant as dynamic, "
            "1::bignum as big, interval '1 day' as elapsed, "
            "uuid '00000000-0000-0000-0000-000000000001' as id, "
            "[true] as booleans, [1::tinyint] as tinyints, [1::smallint] as smallints, "
            "[1::integer] as integers, [1::bigint] as bigints, "
            "[1::utinyint] as utinyints, [1::usmallint] as usmallints, "
            "[1::uinteger] as uintegers, [1::ubigint] as ubigints, "
            "[1::hugeint] as hugeints, [1::uhugeint] as uhugeints, "
            "[1::float] as floats, [1::double] as doubles, "
            "[1::decimal(4,2)] as short_decimals, [1::decimal(9,2)] as decimals, "
            "[1::decimal(18,4)] as long_decimals, [1::decimal(38,9)] as huge_decimals, "
            "['text'] as texts, ['bytes'::blob] as blobs, "
            "[date '2026-11-07'] as dates, "
            "[time '12:00:00'] as times, [null::time_ns] as nano_times, "
            "[timestamp '2026-11-07'] as timestamps, "
            "[timestamp '2026-11-07'::timestamp_s] as second_timestamps, "
            "[timestamp '2026-11-07'::timestamp_ms] as milli_timestamps, "
            "[timestamp '2026-11-07'::timestamp_ns] as nano_timestamps, "
            "[timestamptz '2026-11-07 12:00:00+00'] as zoned_timestamps, "
            "[time '12:00:00+00'::timetz] as zoned_times, "
            "[interval '1 day'] as intervals, ['1010'::bit] as bit_arrays, "
            "['1'::json] as jsons, [1::bignum] as bignums, "
            "[uuid '00000000-0000-0000-0000-000000000001'] as ids) "
            "to ? (format parquet)",
            [str(parquet)],
        )
        expected = connection.execute(
            "select * from read_parquet(?)", [str(parquet)]
        ).fetchall()
    create = ddl.create_view_over_parquet
    original = parquet.read_bytes()

    def replace_before_bind(*args: object) -> None:
        # The child already described the valid file. Simulate a step replacing it.
        parquet.write_bytes(b"a native parser must not open this in the worker")
        create(*args)

    monkeypatch.setattr(ddl, "create_view_over_parquet", replace_before_bind)
    path = warehouse._replace_serving(run, ["types"])
    parquet.write_bytes(original)
    with duckdb.connect(str(path), read_only=True) as connection:
        assert connection.execute("select * from marts.types").fetchall() == expected
        sql = connection.execute(
            "select sql from duckdb_views() where schema_name='marts'"
        ).fetchone()[0]
        assert "getvariable" not in sql and "mb_parquet_schema" not in sql


def test_a_crashed_prune_child_refuses_with_measured_fields(tmp_path: Path) -> None:
    import json

    from metrics_book.project.warehouse_drops import DropEntry
    from metrics_book_runner.warehouses.native import WarehouseRefusalError

    build = tmp_path / "build.duckdb"
    build.write_bytes(b"not a database")
    warehouse = DuckdbWarehouse(build_path=build, marts=tmp_path / "marts")
    entry = DropEntry("20261107_drop", "reviewed", ("raw_old",), ())
    with pytest.raises(WarehouseRefusalError) as caught:
        warehouse.plan_prune(entry, {}, frozenset())
    refusal = json.loads(str(caught.value))
    assert refusal["code"] == "warehouse_child_crashed"
    assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}


def test_pinned_parquet_writer_refuses_variant_arrays(tmp_path: Path) -> None:
    # This valid SQL type is not a supported mart type in the pinned writer.
    with (
        duckdb.connect() as connection,
        pytest.raises(duckdb.NotImplementedException, match="not a root column"),
    ):
        connection.execute(
            "copy (select [1::variant] as variants) to ? (format parquet)",
            [str(tmp_path / "variant-array.parquet")],
        )
