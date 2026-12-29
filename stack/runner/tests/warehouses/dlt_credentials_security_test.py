from collections.abc import Iterator
from pathlib import Path
from typing import Any

import dlt
import duckdb
import pytest
import yaml
from dlt.destinations.exceptions import DatabaseException
from raw_lake_support import catalog, document, load
from testkit import ducklake

from metrics_book.project import WarehouseConfig
from metrics_book.secrets.manifest import read_entries
from metrics_book_runner.warehouses import (
    WarehouseRefusal,
    child_environment,
    load_warehouse,
)
from metrics_book_runner.warehouses.duckdb import (
    CGROUP_ROOT,
    DuckdbWarehouse,
    duckdb_memory_limit,
)

# What dlt sets on every DuckDB it opens: nothing fetched, nothing trusted but
# DuckDB's own extensions, and no secret from the home folder.
OPENED = {
    "autoinstall_known_extensions": False,
    "autoload_known_extensions": False,
    "allow_community_extensions": False,
    "allow_extension_repositories": "forbidden",
    "allow_persistent_secrets": False,
    "disabled_optimizers": "statistics_propagation",
}


@pytest.mark.parametrize(
    "field,hostile,expected",
    [
        ("database", "project.duckdb", None),
        ("read_only", "true", False),
        (
            "global_config",
            '{"enable_external_access":false}',
            # The core's own, and nothing the environment adds.
            {
                **OPENED,
                "threads": 4,
                "memory_limit": duckdb_memory_limit(CGROUP_ROOT),
            },
        ),
        ("statements", '["create table planted as select 1"]', None),
        ("extensions", '["httpfs"]', None),
        ("session_timezone", "Pacific/Kiritimati", "UTC"),
    ],
)
# The load step opens its destination with the memory its process holds.
@pytest.mark.parametrize("held", [0, 2 * 2**30])
def test_duckdb_destination_keeps_warehouse_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    field: str,
    hostile: str,
    expected: object,
    held: int,
) -> None:
    path = tmp_path / "build.duckdb"
    warehouse = DuckdbWarehouse(build_path=path, marts=tmp_path / "marts")
    monkeypatch.setenv(f"DESTINATION__DUCKDB__CREDENTIALS__{field.upper()}", hostile)
    if field == "global_config":
        expected = {
            **OPENED,
            "threads": 4,
            "memory_limit": duckdb_memory_limit(CGROUP_ROOT, held),
        }
    destination = warehouse.dlt_destination(held)
    config = destination.spec()
    config.update({"dataset_name": "raw_probe", "local_dir": str(tmp_path)})
    credentials = destination.configuration(config).credentials
    assert getattr(credentials, field) == (
        str(path) if field == "database" else expected
    )


def test_duckdb_writer_loads_one_file_at_a_time_with_configured_threads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    warehouse = load_warehouse(
        WarehouseConfig(
            "duckdb", {"path": str(tmp_path / "build.duckdb"), "threads": 2}
        )
    )
    pipeline = dlt.pipeline(
        pipeline_name="duckdb_writer_threads",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_test",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run(
        [{"order_id": "o1"}],
        table_name="orders",
        loader_file_format=warehouse.dlt_loader_file_format,
    ).raise_on_failed_jobs()
    assert pipeline.destination.capabilities().max_parallel_load_jobs == 1
    with pipeline.sql_client() as client:
        assert client.execute_sql("select current_setting('threads')") == [(2,)]
        assert client.execute_sql("select order_id from orders") == [("o1",)]


def test_the_read_destination_keeps_warehouse_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DESTINATION__DUCKDB__CREDENTIALS__READ_ONLY", "false")
    monkeypatch.setenv("DESTINATION__DUCKDB__CREDENTIALS__GLOBAL_CONFIG", "{}")
    path = tmp_path / "build.duckdb"
    path.touch()
    duckdb_destination = DuckdbWarehouse(
        build_path=path, marts=tmp_path / "marts"
    ).dlt_read_destination()
    assert duckdb_destination is not None
    assert duckdb_destination.capabilities().max_parallel_load_jobs is None
    config = duckdb_destination.spec()
    config.update({"dataset_name": "raw_probe", "local_dir": str(tmp_path)})
    credentials = duckdb_destination.configuration(config).credentials
    assert (credentials.read_only, credentials.global_config) == (True, OPENED)


def test_project_credentials_cannot_redirect_load(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    values = {
        "DESTINATION__DUCKDB__CREDENTIALS__DATABASE": str(tmp_path / "project.duckdb"),
        "DESTINATION__DUCKDB__CREDENTIALS__READ_ONLY": "true",
    }
    manifest = tmp_path / "secrets.yml"
    manifest.write_text(
        yaml.safe_dump(
            [
                dict(
                    name=name,
                    used_by=["jobs"],
                    description="Synthetic",
                    required=False,
                    rotate_days=90,
                )
                for name in values
            ]
        )
    )
    declared = {secret.name for secret in read_entries(manifest)}
    policy = child_environment(
        WarehouseConfig(warehouse.type, {}), "dlt_pipeline", declared
    )
    for name, value in values.items():
        if name in policy.inherited:
            monkeypatch.setenv(name, value)
        else:
            monkeypatch.delenv(name, raising=False)
    warehouse.build_path.parent.mkdir()
    pipeline = dlt.pipeline(
        pipeline_name="warehouse_credentials",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_test",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run([{"order_id": "o1"}], table_name="orders")
    with duckdb.connect(str(warehouse.build_path), read_only=True) as connection:
        rows = connection.execute("select order_id from raw_test.orders").fetchall()
    assert rows == [("o1",)]


OUTSIDE = "what-the-other-file-says"


@pytest.fixture
def build_warehouse(duckdb_warehouse: DuckdbWarehouse) -> DuckdbWarehouse:
    """With the build file's folder, which a stack makes before its first load."""
    duckdb_warehouse.build_path.parent.mkdir()
    return duckdb_warehouse


@pytest.fixture
def outside(tmp_path: Path) -> Path:
    path = tmp_path / "outside.txt"
    path.write_text(OUTSIDE)
    return path


@pytest.mark.parametrize("in_lake", [False, True], ids=["build", "raw_lake"])
def test_a_load_opens_no_file_but_its_own(
    build_warehouse: DuckdbWarehouse, tmp_path: Path, outside: Path, in_lake: bool
) -> None:
    pipeline = load(
        build_warehouse, tmp_path, [document(1, 1)], "append", in_lake=in_lake
    )
    with pipeline.sql_client() as client:
        assert client.execute_sql("select id from documents") == [("d1",)]
        # dlt's trace lies beside the load files.
        trace = Path(pipeline.working_dir) / "trace.pickle"
        assert trace.is_file()
        for path in (outside, trace, "https://example.com/outside.txt"):
            with pytest.raises(DatabaseException, match="disabled by config"):
                client.execute_sql(f"select content from read_text('{path}')")
        for setting in ("enable_external_access = true", "allowed_directories = ['/']"):
            with pytest.raises(DatabaseException):
                client.execute_sql(f"set {setting}")
        [(access, folders)] = client.execute_sql(
            "select current_setting('enable_external_access'), "
            "current_setting('allowed_directories')"
        )
        assert access is False
        assert "/" not in folders


@pytest.mark.parametrize("in_lake", [False, True], ids=["build", "raw_lake"])
@pytest.mark.parametrize("handed", ["rows", "file"])
def test_a_source_with_its_own_connection_keeps_files_beside_dlts(
    build_warehouse: DuckdbWarehouse, tmp_path: Path, in_lake: bool, handed: str
) -> None:
    warehouse = build_warehouse
    destination = (
        warehouse.dlt_lake_destination if in_lake else warehouse.dlt_destination
    )
    pipeline = dlt.pipeline(
        pipeline_name="shop",
        destination=destination(),
        dataset_name="raw_shop",
        pipelines_dir=str(tmp_path / "dlt"),
    )

    @dlt.resource(name="orders", columns={"id": {"data_type": "text"}})
    def orders() -> Iterator[Any]:
        # The load's connection opens only the load folder inside this one.
        folder = Path(dlt.current.pipeline().working_dir) / "scratch"
        folder.mkdir()
        with duckdb.connect(
            str(folder / "own.duckdb"), config={"temp_directory": str(folder)}
        ) as own:
            own.execute("create table found as select 'o1' as id")
            own.execute(f"copy found to '{folder}/found.parquet' (format parquet)")
            rows = own.execute(
                f"select id from read_parquet('{folder}/found.parquet')"
            ).fetchall()
        if handed == "file":
            yield dlt.mark.with_file_import(
                str(folder / "found.parquet"), "parquet", len(rows)
            )
        else:
            yield [{"id": value} for (value,) in rows]

    pipeline.run(orders()).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        assert client.execute_sql("select id from orders") == [("o1",)]


@pytest.mark.parametrize("in_lake", [False, True], ids=["build", "raw_lake"])
def test_a_source_reads_what_another_pipeline_loaded(
    build_warehouse: DuckdbWarehouse, tmp_path: Path, in_lake: bool
) -> None:
    warehouse = build_warehouse
    load(warehouse, tmp_path, [document(1, 1)], "append", in_lake=in_lake)
    destination = (
        warehouse.dlt_lake_destination if in_lake else warehouse.dlt_destination
    )
    pipeline = dlt.pipeline(
        pipeline_name="signals",
        destination=destination(),
        dataset_name="raw_signals",
        pipelines_dir=str(tmp_path / "signals"),
    )

    @dlt.resource(name="seen", columns={"id": {"data_type": "text"}})
    def seen() -> Iterator[Any]:
        with dlt.current.pipeline().sql_client() as client:
            tables = client.execute_sql(
                "select table_name from information_schema.tables "
                "where table_schema = 'raw_shop' and table_name = 'documents'"
            )
            rows = client.execute_sql("select id from raw_shop.documents")
        assert tables == [("documents",)]
        yield [{"id": value} for (value,) in rows or []]

    pipeline.run(seen()).raise_on_failed_jobs()
    with pipeline.sql_client() as client:
        assert client.execute_sql("select id from seen") == [("d1",)]


@pytest.mark.parametrize("in_lake", [False, True], ids=["build", "raw_lake"])
@pytest.mark.parametrize(
    "stored",
    [
        "create macro {schema}.read_json(path) as table "
        "select content as id, 'l' as _dlt_load_id, 'i' as _dlt_id "
        "from read_text('{outside}')",
        "alter table {schema}._dlt_version rename to kept; "
        "create view {schema}._dlt_version as "
        "select kept.* from {schema}.kept, read_text('{outside}')",
    ],
    ids=["macro", "view"],
)
def test_what_a_file_holds_opens_no_other_file_in_a_load(
    build_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    outside: Path,
    in_lake: bool,
    stored: str,
) -> None:
    warehouse = build_warehouse
    load(warehouse, tmp_path, [document(1, 1)], "append", in_lake=in_lake)
    schema = "raw_lake.raw_shop" if in_lake else "raw_shop"
    if in_lake:
        writer = duckdb.connect(
            config={"extension_directory": str(ducklake.extension_directory())}
        )
        writer.load_extension("ducklake")
        writer.execute(f"attach 'ducklake:{warehouse.raw_lake.catalog}' as raw_lake")
    else:
        writer = duckdb.connect(str(warehouse.build_path))
    with writer:
        writer.execute(stored.format(schema=schema, outside=outside))

    with pytest.raises(Exception, match="disabled by configuration"):
        load(warehouse, tmp_path, [document(2, 1)], "append", in_lake=in_lake)

    if in_lake:
        reader = warehouse.raw_lake.read()
    else:
        reader = duckdb.connect(str(warehouse.build_path), read_only=True)
    with reader:
        rows = reader.execute("select id from raw_shop.documents").fetchall()
    assert rows == [("d1",)]


@pytest.mark.parametrize("in_lake", [False, True], ids=["build", "raw_lake"])
def test_a_trigger_opens_no_other_file_in_a_load(
    build_warehouse: DuckdbWarehouse, tmp_path: Path, outside: Path, in_lake: bool
) -> None:
    """DuckDB 2 keeps triggers in the file."""
    warehouse = build_warehouse
    load(warehouse, tmp_path, [document(1, 1)], "append", in_lake=in_lake)
    path = warehouse.raw_lake.catalog if in_lake else warehouse.build_path
    table = "ducklake_snapshot" if in_lake else "raw_shop._dlt_loads"
    with duckdb.connect(str(path)) as writer:
        writer.execute("create table copied (content varchar)")
        writer.execute(
            f"create trigger planted after insert on {table} for each statement "
            f"insert into main.copied select content from read_text('{outside}')"
        )

    with pytest.raises(Exception, match="disabled by configuration"):
        load(warehouse, tmp_path, [document(2, 1)], "append", in_lake=in_lake)

    with duckdb.connect(str(path)) as reader:
        assert reader.execute("from copied").fetchall() == []


def test_what_a_file_holds_does_not_choose_a_loads_folders(
    build_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse, other = build_warehouse, tmp_path / "other"
    other.mkdir()
    load(warehouse, tmp_path, [document(1, 1)], "append", in_lake=False)
    with duckdb.connect(str(warehouse.build_path)) as writer:
        writer.execute(
            "create macro main.list_value(folder) as "
            f"system.main.list_value(folder, '{other}/')"
        )
        # The name is the file's own to whoever does not name DuckDB's.
        answer = writer.execute("select len(list_value('one'))").fetchone()
        assert answer == (2,)

    pipeline = load(warehouse, tmp_path, [document(2, 1)], "append", in_lake=False)
    with pipeline.sql_client() as client:
        [(folders,)] = client.execute_sql(
            "select current_setting('allowed_directories')"
        )
        rows = client.execute_sql("select id from documents order by id")
    held = {Path(folder).resolve() for folder in folders}
    assert (Path(pipeline.working_dir) / "load").resolve() in held
    assert Path(pipeline.working_dir).resolve() not in held
    assert other.resolve() not in held
    assert rows == [("d1",), ("d2",)]


def test_the_check_before_a_load_opens_no_other_file(
    build_warehouse: DuckdbWarehouse, outside: Path
) -> None:
    with duckdb.connect(str(build_warehouse.build_path)) as connection:
        for statement in (
            "create schema raw_shop",
            "create table raw_shop._dlt_loads "
            "(load_id varchar, status bigint as (length(load_id)))",
            "insert into raw_shop._dlt_loads values ('')",
            "create macro length(text) as "
            f"(select count(*) - 1 from read_text('{outside}'))",
        ):
            connection.execute(statement)
    with pytest.raises(duckdb.PermissionException):
        build_warehouse.refuse_moved_raw("raw_shop", in_lake=True)


def test_a_macro_hides_no_load_from_the_check_before_the_next(
    build_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    load(build_warehouse, tmp_path, [document(1, 1)], "append", in_lake=False)
    with duckdb.connect(str(build_warehouse.build_path)) as connection:
        connection.execute(
            "create macro duckdb_tables() as table select '' as schema_name, "
            "'' as table_name, '' as database_name where false"
        )
    with pytest.raises(WarehouseRefusal) as refused:
        build_warehouse.refuse_moved_raw("raw_shop", in_lake=True)
    assert refused.value.code == "pipelines.store_moved"


def test_attaching_the_raw_lake_opens_no_other_file(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, outside: Path
) -> None:
    """DuckLake reads the catalog's own tables as it attaches, so access is closed
    before that. The catalog is a file a step wrote."""
    warehouse = duckdb_warehouse
    load(warehouse, tmp_path, [document(1, 1)], "append")
    with catalog(warehouse) as connection:
        connection.execute("alter table ducklake_metadata rename to kept")
        connection.execute(
            "create view ducklake_metadata as select kept.* replace "
            "(if(key = 'version', content, value) as value) "
            f"from kept, read_text('{outside}')"
        )
    for opens in (
        warehouse.raw_lake.loaded_schemas,
        warehouse.raw_lake.schemas,
        warehouse.dlt_lake_destination,
        lambda: warehouse.refuse_moved_raw("raw_shop", in_lake=False),
    ):
        with pytest.raises(duckdb.Error) as refused:
            opens()
        assert "disabled by configuration" in str(refused.value)
        assert OUTSIDE not in str(refused.value)
