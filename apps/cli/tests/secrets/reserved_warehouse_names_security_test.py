from metrics_book.project.warehouse_traits import warehouse_traits
from metrics_book.secrets.manifest import PROJECT_RESERVED_NAMES, WAREHOUSE_DBT_SECRETS


def test_reserved_warehouse_names_are_complete() -> None:
    expected = {
        "DBT_ENV_SECRET_WAREHOUSE_PASSWORD",
        "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY",
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY",
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY_ID",
        "DBT_ENV_SECRET_BIGQUERY_CLIENT_EMAIL",
    }
    assert sorted(WAREHOUSE_DBT_SECRETS) == sorted(expected)
    assert expected | {"SNOWFLAKE_DISABLE_PLATFORM_DETECTION"} <= set(
        PROJECT_RESERVED_NAMES
    )


def test_every_trait_environment_name_is_reserved() -> None:
    for trait in warehouse_traits().values():
        assert set(trait.fixed_environment_names + trait.dbt_secret_names) <= set(
            PROJECT_RESERVED_NAMES
        )


def test_the_duckdb_extension_folder_is_the_core_s() -> None:
    # A project value would point DuckDB at extensions of the project's choosing
    # (docs/specs/2026-12-09-ducklake-marts.md, D9).
    assert "MB_DUCKDB_EXTENSION_DIR" in PROJECT_RESERVED_NAMES


def test_the_duckdb_allocator_policy_is_the_core_s() -> None:
    # A project value would replace the jobs image's policy in every lane and
    # drop it from step children, so dbt's freed memory would stay resident
    # again (docs/decisions/runner.md, "dbt's memory on duckdb").
    assert "DUCKDB_JE_MALLOC_CONF" in PROJECT_RESERVED_NAMES
