from dataclasses import replace
from uuid import UUID

import duckdb
import psycopg
import pytest
from bigquery_support import CONFIG
from google.auth.credentials import AnonymousCredentials
from google.cloud import bigquery
from snowflake_support import SETTINGS
from testkit.postgres import Database

from metrics_book_runner.warehouses import Warehouse, WarehouseRefusal
from metrics_book_runner.warehouses.bigquery import (
    BigQueryWarehouse,
    GoogleBigQueryDriver,
)
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse

MODEL = ModelPreviewRelation(
    name="profile_demo",
    schema="staging",
    alias="profile_demo",
    columns=("active",),
    publication_run=str(UUID(int=62)),
    mart=False,
    synthetic=False,
)
MODEL_DDL = """
    create table staging.profile_demo as
    select * from (values (true, 'private'), (false, 'private'), (null, 'private'))
      as rows(active, forbidden_text)
"""


def _check_approved_fields(warehouse: Warehouse) -> None:
    profile = warehouse.profile_model(MODEL)
    assert profile is not None
    assert profile["row_count"] == 3
    assert profile["columns"] == [
        {
            "name": "active",
            "null_count": 1,
            "non_null_count": 2,
            "distinct_count": 2,
            "classification": {
                "role": "boolean",
                "reason": "physical_type",
                "version": 2,
            },
            "metrics": {"true_count": 1, "false_count": 1},
        },
    ]


def test_duckdb_profile_reads_only_approved_fields(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    with duckdb.connect(str(duckdb_warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute(MODEL_DDL)

    _check_approved_fields(duckdb_warehouse)


def test_duckdb_wide_raw_profile_keeps_one_bounded_sample(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    columns = tuple(f"copy_{index:02d}" for index in range(13))
    with duckdb.connect(str(duckdb_warehouse.build_path)) as connection:
        connection.execute("create schema raw_sample_ecommerce")
        amounts = connection.sql(
            "select case when idx=10001 then 99999 else idx end as amount "
            "from generate_series(1,10001) as rows(idx)"
        )
        amounts.select(
            *[duckdb.ColumnExpression("amount").alias(column) for column in columns],
            duckdb.ConstantExpression("unapproved source value").alias("forbidden"),
        ).create("raw_sample_ecommerce.wide_demo")
    relation = replace(
        MODEL,
        name="wide_demo",
        alias="wide_demo",
        schema="raw_sample_ecommerce",
        columns=columns,
        synthetic=True,
        raw=True,
        full_profile=True,
    )
    profile = duckdb_warehouse.profile_model(relation)
    assert profile is not None
    assert profile["row_count"] == 10_000 and profile["sampled"]
    assert tuple(column["name"] for column in profile["columns"]) == columns
    for field in profile["columns"]:
        assert field["numeric_distribution"]["max"] == "10000"
        assert field["numeric_distribution"]["median"] == "5000"
        assert field["distinct_count"] == 10_000


CATEGORY_DDL = """
    create table staging.category_demo as
    select case when row_id=10001 then 'excluded sentinel'
                when row_id % 4 = 0 then 'DK'
                when row_id % 4 = 1 then 'NL'
                when row_id % 4 = 2 then 'private source value'
                else null end as country
    from generate_series(1,10001) as rows(row_id)
"""


def _check_categories(warehouse: Warehouse) -> None:
    relation = replace(
        MODEL,
        name="category_demo",
        alias="category_demo",
        columns=("country",),
        profile_categories={"country": ("DK", "NL")},
    )
    profile = warehouse.profile_model(relation)
    assert profile is not None
    assert profile["sampled"] and profile["row_count"] == 10_000
    column = profile["columns"][0]
    assert column["null_count"] == 2500
    assert column["distinct_count"] == 3
    assert column["category_frequencies"] == {
        "buckets": [
            {"label": "DK", "count": 2500},
            {"label": "NL", "count": 2500},
            {"count": 2500},
        ],
        "other_count": 0,
    }
    assert "private" not in str(profile)
    assert "sentinel" not in str(profile)


def test_duckdb_category_distribution_stays_on_the_profile_sample(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    with duckdb.connect(str(duckdb_warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute(CATEGORY_DDL)
    _check_categories(duckdb_warehouse)


def test_cloud_profilers_do_not_open_billable_sessions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unexpected_driver(*args: object, **kwargs: object) -> None:
        pytest.fail("disabled profiling must not open a cloud driver")

    monkeypatch.setattr(BigQueryWarehouse, "_driver", unexpected_driver)
    monkeypatch.setattr("snowflake.connector.connect", unexpected_driver)
    assert BigQueryWarehouse(CONFIG).profile_model(MODEL) is None
    assert SnowflakeWarehouse(**SETTINGS).profile_model(MODEL) is None


def test_duckdb_profiling_uses_saved_resources_in_native_child(
    database: Database,
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    with duckdb.connect(str(duckdb_warehouse.build_path)) as warehouse:
        warehouse.execute("create schema staging")
        warehouse.execute(
            """create view staging.profile_demo as select
            current_setting('threads')=2
            and current_setting('memory_limit')='96.0 MiB'
            and current_setting('temp_directory')=''
            and current_setting('max_temp_directory_size')='0 bytes' as active"""
        )
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            "insert into warehouse_resource_policy "
            "values ('duckdb',true,1,96,5,2,0,0,0,80)"
        )
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs:
        duckdb_warehouse.bind_run(jobs, MODEL.publication_run)
        profile = duckdb_warehouse.profile_model(MODEL)
        assert profile is not None
        assert profile["columns"][0]["metrics"] == {"true_count": 1, "false_count": 0}
        preview = duckdb_warehouse.read_model_previews({MODEL.name: MODEL})
        assert preview[MODEL.name] == [["false"]]
        with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
            owner.execute(
                "update warehouse_resource_policy set configured=false,revision=2 "
                "where warehouse='duckdb'"
            )
        default_profile = duckdb_warehouse.profile_model(MODEL)
        assert default_profile is not None
        assert default_profile["columns"][0]["metrics"]["false_count"] == 1


def test_bigquery_driver_observes_policy_changes_before_each_submission(
    database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[int | None] = []

    def submit(
        sql: str,
        *,
        job_config: bigquery.QueryJobConfig,
        **kwargs: object,
    ) -> list[tuple[int]]:
        sent.append(job_config.maximum_bytes_billed)
        return [(1,)]

    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:
        monkeypatch.setattr(client, "query_and_wait", submit)
        driver = GoogleBigQueryDriver(
            client, maximum_bytes_billed=123_456, owner_email="owner@example.com"
        )
        monkeypatch.setattr(
            "metrics_book_runner.warehouses.bigquery.driver_from_env",
            lambda *args, **kwargs: driver,
        )
        with (
            psycopg.connect(database.url("migrator"), autocommit=True) as owner,
            psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs,
        ):
            owner.execute(
                "delete from warehouse_resource_policy where warehouse='bigquery'"
            )
            warehouse = BigQueryWarehouse(CONFIG)
            warehouse.bind_run(jobs, MODEL.publication_run)
            active = warehouse._driver()
            assert active.query("select 1") == [(1,)]
            owner.execute(
                "insert into warehouse_resource_policy "
                "values ('bigquery',true,1,64,5,1,0,120000,0,80)"
            )
            assert active.query("select 1") == [(1,)]
            with pytest.raises(WarehouseRefusal, match="warehouse_budget_exhausted"):
                active.query("select 1")
            owner.execute(
                "update warehouse_resource_policy set configured=false,revision=2 "
                "where warehouse='bigquery'"
            )
            assert active.query("select 1") == [(1,)]
            owner.execute(
                "update warehouse_resource_policy set configured=true,revision=3 "
                "where warehouse='bigquery'"
            )
            with pytest.raises(WarehouseRefusal, match="warehouse_budget_exhausted"):
                active.query("select 1")
            assert sent == [123_456, 120_000, 123_456]
