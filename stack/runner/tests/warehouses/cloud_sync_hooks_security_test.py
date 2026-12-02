"""Reverse ETL hooks on the cloud warehouses refuse a sync or stay silent, by design.

No test here opens a connection: a driver request fails the test.
"""

from collections.abc import Callable
from typing import Any

import pytest

from metrics_book.project import WarehouseConfig
from metrics_book_runner.sync_destination import _stage_refusal
from metrics_book_runner.warehouses import (
    PrunedGenerations,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.bigquery import BigQueryWarehouse
from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse

BIGQUERY = WarehouseConfig(
    "bigquery",
    {
        "project": "test",
        "location": "EU",
        "reader_service_account": "reader@test.iam.gserviceaccount.com",
        "max_bytes_billed_per_query": 123456,
        "max_chain_runs_per_day": 3,
        "job_timeout_seconds": 10,
    },
)
SNOWFLAKE = {
    "account": "sample-org",
    "database": "analytics",
    "warehouse": "compute_wh",
    "owner_user": "loader",
    "owner_role": "builder",
    "reader_user": "reader",
    "reader_role": "served_reader",
    "statement_timeout_seconds": 60,
    "max_chain_runs_per_day": 24,
}


class ConnectedError(AssertionError):
    pass


class OfflineBigQuery(BigQueryWarehouse):
    def _driver(self, variable: str) -> Any:
        raise ConnectedError(variable)


class OfflineSnowflake(SnowflakeWarehouse):
    def driver_for(self, user: str, role: str, key_variable: str) -> Any:
        raise ConnectedError(key_variable)


@pytest.fixture(
    params=[
        pytest.param(lambda: OfflineBigQuery(BIGQUERY), id="bigquery"),
        pytest.param(lambda: OfflineSnowflake(**SNOWFLAKE), id="snowflake"),
    ]
)
def cloud(request: pytest.FixtureRequest) -> Any:
    build: Callable[[], Any] = request.param
    return build()


def test_read_published_refuses_with_the_registered_code(cloud: Any) -> None:
    with pytest.raises(WarehouseRefusal) as caught:
        cloud.read_published(None, None)
    refusal = caught.value
    assert refusal.code == "sync_warehouse_unsupported"
    assert refusal.field == "warehouse.type"
    assert refusal.value == cloud.type
    assert refusal.suggestion == "Remove the sync from syncs.yml."
    staged = _stage_refusal(refusal)
    assert staged.code == refusal.code
    assert staged.field == refusal.field
    assert staged.value == refusal.value
    assert staged.rule == refusal.rule
    assert staged.suggestion == refusal.suggestion


@pytest.mark.parametrize("dry_run", [False, True])
def test_prune_published_finds_no_export_generation_and_connects_nowhere(
    cloud: Any, dry_run: bool
) -> None:
    assert cloud.prune_published(dry_run=dry_run) == PrunedGenerations()


def test_unrelated_warehouse_failures_stay_masked() -> None:
    error = WarehouseRefusal(
        "export_snapshot",
        field="source",
        value="unavailable",
        rule="A retained source is required.",
        suggestion="Publish again.",
    )
    assert _stage_refusal(error).code == "sync.unavailable"
    assert _stage_refusal(WarehouseError("export_bounds")).code == "sync.limit_exceeded"


def test_remove_stale_staging_removes_nothing_and_connects_nowhere(
    cloud: Any,
) -> None:
    assert cloud.remove_stale_staging() == 0
