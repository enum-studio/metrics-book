import importlib
import json
import uuid
from decimal import Decimal
from pathlib import Path

import dlt
import psycopg
import pytest
import yaml
from dlt.load.configuration import LoaderConfiguration
from testkit.postgres import PASSWORDS
from warehouses_support import (
    PUBLISH_MANIFEST,
    SAMPLE_DATA,
    Reader,
    column_types,
    compare_rows,
    dbt_debug,
    orders_manifest,
    write_postgres_run,
)

from metrics_book import dbt_profile
from metrics_book.project import WarehouseConfig
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import WarehouseError, load_warehouse
from metrics_book_runner.warehouses.postgres import (
    PostgresWarehouse,
    load_jobs,
    run_schema,
)


def new_run(warehouse: PostgresWarehouse, net_sales: int) -> str:
    run_id = str(uuid.uuid4())
    write_postgres_run(warehouse.url, run_id, net_sales)
    return run_id


def served_net_sales(warehouse: PostgresWarehouse) -> list[Decimal]:
    with psycopg.connect(warehouse.url) as connection:
        rows = connection.execute("select net_sales from marts.fct_orders").fetchall()
    return [row[0] for row in rows]


def schemas(warehouse: PostgresWarehouse) -> list[str]:
    with psycopg.connect(warehouse.url) as connection:
        rows = connection.execute(
            "select nspname from pg_namespace where nspname like 'marts%'"
            " order by nspname"
        ).fetchall()
    return [row[0] for row in rows]


def test_publish_serves_a_run_and_rollback_serves_the_one_before(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    first = new_run(postgres_warehouse, net_sales=1)
    postgres_warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_net_sales(postgres_warehouse) == [Decimal(1)]
    second = new_run(postgres_warehouse, net_sales=2)
    postgres_warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_net_sales(postgres_warehouse) == [Decimal(2)]

    assert postgres_warehouse.rollback() == first
    assert served_net_sales(postgres_warehouse) == [Decimal(1)]
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        postgres_warehouse.rollback()


def test_publish_after_rollback_replaces_the_rolled_away_history(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    first = new_run(postgres_warehouse, net_sales=1)
    postgres_warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    second = new_run(postgres_warehouse, net_sales=2)
    postgres_warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert postgres_warehouse.rollback() == first
    assert served_net_sales(postgres_warehouse) == [Decimal(1)]
    third = new_run(postgres_warehouse, net_sales=3)
    postgres_warehouse.publish(third, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_net_sales(postgres_warehouse) == [Decimal(3)]
    assert postgres_warehouse.rollback() == first
    assert postgres_warehouse.current_run() == first
    assert served_net_sales(postgres_warehouse) == [Decimal(1)]


def test_publish_keeps_the_three_newest_run_schemas(
    postgres_warehouse: PostgresWarehouse,
    context: JobContext,
) -> None:
    runs = []
    for net_sales in range(1, 5):
        runs.append(new_run(postgres_warehouse, net_sales))
        postgres_warehouse.publish(
            runs[-1], export_models=(), manifest=PUBLISH_MANIFEST
        )
    # A failed build is retired by prune after a later successful publish.
    failed = new_run(postgres_warehouse, net_sales=0)
    runs.append(new_run(postgres_warehouse, net_sales=5))
    postgres_warehouse.publish(runs[-1], export_models=(), manifest=PUBLISH_MANIFEST)

    for run_id in (*runs, failed):
        context.connection.execute(
            "insert into run(id,job,trigger,git_sha,status) "
            "values(%s,'chain','manual',%s,%s)",
            (run_id, context.git_sha, "failed" if run_id == failed else "passed"),
        )
    assert len(schemas(postgres_warehouse)) == 7
    postgres_warehouse.bind_run(context.connection, context.run_id)
    pruned = postgres_warehouse.prune_published()
    assert set(pruned.removed) == {*runs[:2], failed}
    # Postgres has no reader grace; the field keeps one shape for both.
    assert pruned.waiting == ()

    kept = sorted(run_schema(run_id) for run_id in runs[2:])
    assert schemas(postgres_warehouse) == ["marts", *kept]
    with psycopg.connect(postgres_warehouse.url) as connection:
        served = connection.execute(
            "select run_id::text from serving.served_run order by published_at"
        ).fetchall()
    assert [row[0] for row in served] == runs[2:]
    assert postgres_warehouse.rollback() == runs[3]
    assert postgres_warehouse.rollback() == runs[2]
    assert served_net_sales(postgres_warehouse) == [Decimal(3)]


def test_rollback_fails_before_any_publish(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        postgres_warehouse.rollback()


def test_publish_refuses_a_run_without_marts(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    run_id = str(uuid.uuid4())
    with pytest.raises(WarehouseError, match="publish_no_marts"):
        postgres_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    with pytest.raises(WarehouseError, match="not a run id"):
        postgres_warehouse.publish("a", export_models=(), manifest=PUBLISH_MANIFEST)
    assert "marts" not in schemas(postgres_warehouse)


def test_a_reader_sees_the_old_or_the_new_marts_during_a_switch(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    first = new_run(postgres_warehouse, net_sales=1)
    postgres_warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    second = new_run(postgres_warehouse, net_sales=2)
    postgres_warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)

    # As warehouse_reader, so a view it sees must already be granted to it.
    with psycopg.connect(postgres_warehouse.reader_url, autocommit=True) as connection:
        query = "select net_sales from marts.fct_orders"
        reader = Reader(lambda: connection.execute(query).fetchall())
        reader.start()
        for _ in range(25):
            postgres_warehouse.publish(
                second, export_models=(), manifest=PUBLISH_MANIFEST
            )
            postgres_warehouse.publish(
                first, export_models=(), manifest=PUBLISH_MANIFEST
            )
        reader.stop()

    assert reader.errors == []
    assert {str(answer) for answer in reader.answers} == {
        "[(Decimal('1.0000'),)]",
        "[(Decimal('2.0000'),)]",
    }


def test_anfra_logs_in_as_the_reader_from_a_file_with_no_password(
    postgres_warehouse: PostgresWarehouse, tmp_path: Path
) -> None:
    postgres_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
    )
    text = (tmp_path / "anfra" / "data_sources.yml").read_text()
    assert PASSWORDS["warehouse"] not in text
    assert PASSWORDS["warehouse_reader"] not in text
    assert yaml.safe_load(text) == {
        "data_sources": {
            "serve": {
                "type": "postgresql",
                "settings": {"statement_timeout_ms": 30_000},
                "connection": {
                    "host": "127.0.0.1",
                    "port": postgres_warehouse.port,
                    "user": "warehouse_reader",
                    "dbname": "warehouse",
                },
            }
        }
    }


def test_the_dbt_target_passes_dbt_debug_with_the_password_from_the_environment(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = postgres_warehouse.dbt_target()
    assert PASSWORDS["warehouse"] not in json.dumps(target)
    environment = postgres_warehouse.dbt_environment(str(uuid.uuid4()))
    assert environment == {"DBT_ENV_SECRET_WAREHOUSE_PASSWORD": PASSWORDS["warehouse"]}
    for name, value in environment.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("DBT_SEND_ANONYMOUS_USAGE_STATS", "false")
    output = dbt_debug(tmp_path, target)
    assert "All checks passed!" in output


def schema_names(url: str) -> list[str]:
    with psycopg.connect(url) as connection:
        rows = connection.execute(
            "select nspname from pg_namespace order by nspname"
        ).fetchall()
    return [row[0] for row in rows]


def test_dbt_catalog_environment_names_the_newest_served_run_and_makes_nothing(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    url = postgres_warehouse.url
    assert url is not None
    # Publishing drops the schema of any run not yet published, so build one
    # run at a time.
    first = new_run(postgres_warehouse, 1)
    postgres_warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    second = new_run(postgres_warehouse, 2)
    postgres_warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    before = schema_names(url)

    environment = postgres_warehouse.dbt_catalog_environment()

    assert environment == {
        "MB_RUN_ID": second,
        "DBT_ENV_SECRET_WAREHOUSE_PASSWORD": PASSWORDS["warehouse"],
    }
    assert schema_names(url) == before


def test_catalog_reads_do_not_bootstrap_or_replace_existing_views(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / "transform/target"
    target.mkdir(parents=True)
    manifest = orders_manifest(target / "manifest.json")
    monkeypatch.setenv("PROJECT_ROOT", str(tmp_path))
    environment = postgres_warehouse.dbt_catalog_environment()
    assert environment["MB_RUN_ID"] == str(uuid.UUID(int=0))
    assert postgres_warehouse.current_run() is None
    assert schemas(postgres_warehouse) == []
    postgres_warehouse.create_unpublished_views(manifest)
    assert served_net_sales(postgres_warehouse) == []
    run_id = new_run(postgres_warehouse, 1)
    postgres_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    with psycopg.connect(postgres_warehouse.url) as connection:
        connection.execute("delete from serving.served_run")
    assert postgres_warehouse.dbt_catalog_environment()["MB_RUN_ID"] == str(
        uuid.UUID(int=0)
    )
    postgres_warehouse.create_unpublished_views(manifest)
    assert served_net_sales(postgres_warehouse) == [Decimal(1)]


def test_dbt_gets_no_environment_without_the_owners_password() -> None:
    run_id = str(uuid.uuid4())
    reader_only = PostgresWarehouse(
        url=None, reader_url="postgresql://warehouse_reader@postgres/warehouse"
    )
    with pytest.raises(WarehouseError, match="WAREHOUSE_DATABASE_URL is not set"):
        reader_only.dbt_environment(run_id)
    no_password = PostgresWarehouse(url="postgresql://warehouse@postgres/warehouse")
    with pytest.raises(WarehouseError, match="holds no password"):
        no_password.dbt_environment(run_id)


def test_dlt_loads_into_the_warehouse_database(
    postgres_warehouse: PostgresWarehouse, tmp_path: Path
) -> None:
    pipeline = dlt.pipeline(
        pipeline_name="warehouse_test",
        destination=postgres_warehouse.dlt_destination(),
        dataset_name="raw_test",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run([{"order_id": "o1"}], table_name="orders")
    with psycopg.connect(postgres_warehouse.url) as connection:
        rows = connection.execute("select order_id from raw_test.orders").fetchall()
    assert rows == [("o1",)]


def test_a_load_sends_the_server_at_most_4_mib_of_insert_statements_at_once(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    # The server holds about 50 times a statement's size while it parses it
    # (docs/decisions/runner.md, "The postgres server's memory"). The test
    # server keeps Postgres's default shared_buffers, as an unsized stack does.
    capabilities = postgres_warehouse.dlt_destination().capabilities()
    # dlt sends a file as statements of up to half of max_query_length.
    statement = capabilities.max_query_length // 2
    # Unset, dlt runs as many jobs at once as it has load workers.
    jobs = capabilities.max_parallel_load_jobs or LoaderConfiguration.workers
    assert statement * jobs <= 4 * 2**20, f"{statement} bytes, {jobs} at once"


@pytest.mark.parametrize(
    ("shared_buffers_mib", "jobs"),
    # Unsized and at the 1 GiB floor, 4; a quarter of a 4 GiB Postgres, 16; at
    # most dlt's 20 load workers.
    [(128, 4), (256, 4), (1024, 16), (4924, 20)],
)
def test_the_load_jobs_follow_the_servers_shared_buffers(
    shared_buffers_mib: int, jobs: int
) -> None:
    assert load_jobs(shared_buffers_mib * 2**20) == jobs
    # About 64 MiB a job: together they stay within shared_buffers, or the
    # 4 measured at the 1 GiB floor.
    assert jobs * 64 <= max(shared_buffers_mib, 256)


def test_the_sample_loads_the_types_and_rows_dlts_defaults_load(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    url = postgres_warehouse.url
    assert url is not None
    monkeypatch.syspath_prepend(str(SAMPLE_DATA))
    sample = importlib.import_module("sample_ecommerce")
    loads = {
        "raw_warehouse": (
            postgres_warehouse.dlt_destination(),
            postgres_warehouse.dlt_loader_file_format,
        ),
        "raw_dlt_defaults": (
            dlt.destinations.postgres(credentials=url),
            "insert_values",
        ),
    }
    for dataset, (destination, file_format) in loads.items():
        pipeline = dlt.pipeline(
            pipeline_name=dataset,
            destination=destination,
            dataset_name=dataset,
            pipelines_dir=str(tmp_path / "dlt"),
        )
        pipeline.run(
            sample.source(scale=0.2, end_date="2026-06-30"),
            loader_file_format=file_format,
        ).raise_on_failed_jobs()

    types = column_types(url, "raw_warehouse")
    # The 16 resources; a list inside a row loads as JSON on its row.
    assert len(types) == 16
    assert types == column_types(url, "raw_dlt_defaults")
    compared = compare_rows(url, "raw_warehouse", "raw_dlt_defaults")
    assert all(rows > 0 for rows, _ in compared.values()), compared
    assert {table: n for table, (_, n) in compared.items() if n} == {}


def test_explain_writes_nothing(postgres_warehouse: PostgresWarehouse) -> None:
    postgres_warehouse.publish(
        new_run(postgres_warehouse, net_sales=1),
        export_models=(),
        manifest=PUBLISH_MANIFEST,
    )
    # Permissions still refuse DML while plain planning never calls a function
    # that could create a large object.
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        postgres_warehouse.explain(
            "with gone as (delete from marts.fct_orders returning 1) select * from gone"
        )
    with psycopg.connect(postgres_warehouse.url) as connection:
        before = connection.execute(
            "select count(*) from pg_largeobject_metadata"
        ).fetchone()
        plan = postgres_warehouse.explain("select lo_create(0)")
        assert "Actual Rows" not in plan.plan
        assert (
            connection.execute(
                "select count(*) from pg_largeobject_metadata"
            ).fetchone()
            == before
        )
    assert served_net_sales(postgres_warehouse) == [Decimal(1)]


def test_storage_sizes_each_schema(postgres_warehouse: PostgresWarehouse) -> None:
    run_id = new_run(postgres_warehouse, net_sales=1)
    postgres_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    sizes = {part.name: part for part in postgres_warehouse.storage().parts}
    assert {"public", "marts", run_schema(run_id)} <= set(sizes)
    assert sizes[run_schema(run_id)].kind == "schema"
    assert sizes[run_schema(run_id)].bytes > 0


def test_load_warehouse_reads_the_url_and_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL", "postgresql://warehouse:pw_4b9e@postgres/warehouse"
    )
    warehouse = load_warehouse(
        WarehouseConfig(type="postgres", settings={"threads": 2})
    )
    assert isinstance(warehouse, PostgresWarehouse)
    assert warehouse.dbt_target() == {
        "type": "postgres",
        "host": "postgres",
        "port": 5432,
        "user": "warehouse",
        "password": "{{ env_var('DBT_ENV_SECRET_WAREHOUSE_PASSWORD') }}",
        "dbname": "warehouse",
        "schema": "public",
        "threads": 2,
    }


def test_a_url_the_warehouse_would_not_pass_on_is_refused_without_its_password(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = WarehouseConfig(type="postgres", settings={})
    for url in (
        "postgresql://warehouse:pw_4b9e@postgres/warehouse?sslmode=require",
        "postgresql://warehouse:pw_4b9e@postgres/warehouse?bad option",
    ):
        monkeypatch.setenv("WAREHOUSE_DATABASE_URL", url)
        with pytest.raises(WarehouseError) as refused:
            load_warehouse(config)
        assert "pw_4b9e" not in str(refused.value)
        assert refused.value.__cause__ is None


def test_the_reader_logs_in_to_the_owners_database_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = "postgresql://warehouse:pw_4b9e@postgres/warehouse"
    monkeypatch.setenv("WAREHOUSE_DATABASE_URL", owner)
    config = WarehouseConfig(type="postgres", settings={})
    for url in (
        "postgresql://warehouse_reader:pw_7c1a@elsewhere/warehouse",
        "postgresql://warehouse_reader:pw_7c1a@postgres:5433/warehouse",
        "postgresql://warehouse_reader:pw_7c1a@postgres/metrics_book",
        "postgresql://warehouse_reader:pw_7c1a@postgres/warehouse?sslmode=require",
    ):
        monkeypatch.setenv("WAREHOUSE_READER_DATABASE_URL", url)
        with pytest.raises(WarehouseError, match="WAREHOUSE_READER_DATABASE_URL"):
            load_warehouse(config)

    monkeypatch.setenv("WAREHOUSE_READER_DATABASE_URL", owner)
    with pytest.raises(WarehouseError, match="a role that can read only the marts"):
        load_warehouse(config)

    # Loading, transforming and publishing need no reader; anfra and explain do.
    monkeypatch.delenv("WAREHOUSE_READER_DATABASE_URL")
    warehouse = load_warehouse(config)
    for needs_the_reader in (
        warehouse.anfra_data_source,
        lambda: warehouse.explain("select 1"),
    ):
        with pytest.raises(WarehouseError, match="READER_DATABASE_URL is not set"):
            needs_the_reader()


@pytest.fixture
def reader_only(monkeypatch: pytest.MonkeyPatch) -> PostgresWarehouse:
    """The warehouse as serve_init sees it: the reader's URL and not the owner's."""
    monkeypatch.delenv("WAREHOUSE_DATABASE_URL", raising=False)
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL",
        "postgresql://warehouse_reader:pw_7c1a@postgres/warehouse",
    )
    warehouse = load_warehouse(WarehouseConfig(type="postgres", settings={}))
    assert isinstance(warehouse, PostgresWarehouse)
    return warehouse


def test_serving_needs_only_the_readers_url(
    reader_only: PostgresWarehouse, tmp_path: Path
) -> None:
    reader_only.prepare_serving(tmp_path / "manifest.json", tmp_path / "anfra")

    written = yaml.safe_load((tmp_path / "anfra" / "data_sources.yml").read_text())
    (source,) = written["data_sources"].values()
    assert source["connection"] == {
        "host": "postgres",
        "port": 5432,
        "user": "warehouse_reader",
        "dbname": "warehouse",
    }


def test_what_the_owner_does_fails_in_one_line_without_the_owners_url(
    reader_only: PostgresWarehouse,
) -> None:
    for needs_the_owner in (
        reader_only.dlt_destination,
        reader_only.dbt_target,
        lambda: reader_only.publish(
            str(uuid.uuid4()), export_models=(), manifest=PUBLISH_MANIFEST
        ),
        reader_only.rollback,
        reader_only.storage,
    ):
        with pytest.raises(WarehouseError) as refused:
            needs_the_owner()
        assert str(refused.value).startswith("WAREHOUSE_DATABASE_URL is not set;")
        assert "\n" not in str(refused.value)


def test_a_postgres_warehouse_needs_the_owners_url_or_the_readers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("WAREHOUSE_DATABASE_URL", raising=False)
    monkeypatch.delenv("WAREHOUSE_READER_DATABASE_URL", raising=False)

    with pytest.raises(WarehouseError, match="neither WAREHOUSE_DATABASE_URL nor"):
        load_warehouse(WarehouseConfig(type="postgres", settings={}))


def test_the_dbt_target_matches_the_dev_profile_but_for_its_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL", "postgresql://warehouse:pw_4b9e@postgres/warehouse"
    )
    config = WarehouseConfig(type="postgres", settings={})
    runtime = load_warehouse(config).dbt_target()
    dev = dict(dbt_profile.postgres_target(port=25432))
    assert (runtime.pop("host"), runtime.pop("port")) == ("postgres", 5432)
    assert (dev.pop("host"), dev.pop("port")) == ("127.0.0.1", 25432)
    assert runtime == dev
