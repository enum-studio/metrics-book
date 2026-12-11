from pathlib import Path

import dlt
import duckdb
import psycopg
import pytest
import yaml

from metrics_book.project import WarehouseConfig
from metrics_book.secrets.manifest import read_entries
from metrics_book_runner.warehouses import child_environment, load_warehouse
from metrics_book_runner.warehouses.duckdb import (
    CGROUP_ROOT,
    DuckdbWarehouse,
    duckdb_memory_limit,
)
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


@pytest.mark.parametrize(
    "field,hostile,expected",
    [
        ("host", "project.invalid", "warehouse.invalid"),
        ("port", "6543", 5432),
        ("connect_timeout", "71", 15),
        ("client_encoding", "not_a_postgres_encoding", None),
        ("query", '{"sslmode":"disable"}', {}),
        ("session_timezone", "Pacific/Kiritimati", None),
    ],
)
def test_postgres_destination_keeps_warehouse_credentials(
    monkeypatch: pytest.MonkeyPatch, field: str, hostile: str, expected: object
) -> None:
    warehouse = PostgresWarehouse(
        url="postgresql://warehouse:synthetic@warehouse.invalid/warehouse"
    )
    monkeypatch.setenv(f"DESTINATION__POSTGRES__CREDENTIALS__{field.upper()}", hostile)
    destination = warehouse.dlt_destination()
    config = destination.spec()
    config.update({"dataset_name": "raw_probe"})
    credentials = destination.configuration(config).credentials
    assert getattr(credentials, field) == expected


@pytest.mark.parametrize(
    "field,hostile,expected",
    [
        ("database", "project.duckdb", None),
        ("read_only", "true", False),
        (
            "global_config",
            '{"enable_external_access":false}',
            # The core's own, and nothing the environment adds.
            {"threads": 4, "memory_limit": duckdb_memory_limit(CGROUP_ROOT)},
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


def test_read_destinations_keep_warehouse_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DESTINATION__POSTGRES__CREDENTIALS__CONNECT_TIMEOUT", "71")
    monkeypatch.setenv("DESTINATION__POSTGRES__CREDENTIALS__CLIENT_ENCODING", "x")
    monkeypatch.setenv("DESTINATION__POSTGRES__CREDENTIALS__PORT", "6543")
    monkeypatch.setenv("DESTINATION__DUCKDB__CREDENTIALS__READ_ONLY", "false")
    monkeypatch.setenv("DESTINATION__DUCKDB__CREDENTIALS__GLOBAL_CONFIG", "{}")
    postgres = PostgresWarehouse(
        url="postgresql://warehouse:synthetic@warehouse.invalid/warehouse"
    ).dlt_read_destination()
    config = postgres.spec()
    config.update({"dataset_name": "raw_probe"})
    credentials = postgres.configuration(config).credentials
    assert (
        credentials.port,
        credentials.connect_timeout,
        credentials.client_encoding,
    ) == (5432, 15, None)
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
    assert (credentials.read_only, credentials.global_config) == (True, None)


@pytest.mark.parametrize("fixture", ["duckdb_warehouse", "postgres_warehouse"])
def test_project_credentials_cannot_redirect_load(
    request: pytest.FixtureRequest,
    fixture: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = request.getfixturevalue(fixture)
    assert isinstance(warehouse, (DuckdbWarehouse, PostgresWarehouse))
    values = (
        {"HOST": "project.invalid", "CLIENT_ENCODING": "not_a_postgres_encoding"}
        if isinstance(warehouse, PostgresWarehouse)
        else {"DATABASE": str(tmp_path / "project.duckdb"), "READ_ONLY": "true"}
    )
    values = {
        f"DESTINATION__{warehouse.type.upper()}__CREDENTIALS__{key}": value
        for key, value in values.items()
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
    if isinstance(warehouse, DuckdbWarehouse):
        warehouse.build_path.parent.mkdir()
    pipeline = dlt.pipeline(
        pipeline_name="warehouse_credentials",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_test",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run([{"order_id": "o1"}], table_name="orders")
    if isinstance(warehouse, PostgresWarehouse):
        assert warehouse.url is not None
        with psycopg.connect(warehouse.url) as connection:
            rows = connection.execute("select order_id from raw_test.orders").fetchall()
    else:
        with duckdb.connect(str(warehouse.build_path), read_only=True) as connection:
            rows = connection.execute("select order_id from raw_test.orders").fetchall()
    assert rows == [("o1",)]
