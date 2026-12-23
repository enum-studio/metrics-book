"""A run's dataset carries only the owner's login, and is deleted only when its
name, its labels, the installation's id and its whole access list say that this
stack made it.

The pinned emulator accepts ACL updates but does not persist them, so the ACL
cases prove the exact requests sent.
"""

import json
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import pytest
from bigquery_support import (
    CONFIG,
    OWNER_EMAIL,
    EffectDriver,
    EmulatedWarehouse,
    FailingDriver,
    build,
    throwaway_service_account,
)
from bigquery_support import emulator as emulator
from google.api_core.client_options import ClientOptions
from google.api_core.exceptions import GoogleAPIError, ServiceUnavailable
from google.auth.credentials import AnonymousCredentials
from google.cloud.bigquery import AccessEntry, Client, Dataset, SchemaField, Table
from requests import PreparedRequest, Response
from requests.adapters import HTTPAdapter

from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal, cloud_sql
from metrics_book_runner.warehouses.bigquery import (
    OWNER_VARIABLE,
    BigQueryWarehouse,
    GoogleBigQueryDriver,
    installation_id,
)
from metrics_book_runner.warehouses.run_schemas import run_schema

OWNER = AccessEntry("OWNER", "userByEmail", OWNER_EMAIL)
FOREIGN_OWNER = AccessEntry("OWNER", "userByEmail", "finance@evil.example")
READER = AccessEntry("READER", "specialGroup", "projectReaders")


@pytest.fixture
def warehouse(emulator: Client) -> EmulatedWarehouse:
    return EmulatedWarehouse(CONFIG, emulator)


@pytest.fixture
def acl_requests(emulator: Client) -> Iterator[dict[str, list[list[AccessEntry]]]]:
    entries: dict[str, list[list[AccessEntry]]] = {}

    def record(response: Response, **kwargs: object) -> None:
        request = response.request
        path = urlsplit(request.url).path
        if request.method == "PATCH" or (
            request.method == "POST" and path.endswith("/datasets")
        ):
            payload = json.loads(request.body)
            if "access" in payload:
                dataset = (
                    payload["datasetReference"]["datasetId"]
                    if request.method == "POST"
                    else path.rsplit("/", 1)[1]
                )
                entries.setdefault(dataset, []).append(
                    [AccessEntry.from_api_repr(entry) for entry in payload["access"]]
                )

    emulator._http.hooks["response"].append(record)
    try:
        yield entries
    finally:
        emulator._http.hooks["response"].remove(record)


def foreign_dataset(
    emulator: Client,
    dataset: str,
    labels: dict[str, str],
    access: tuple[AccessEntry, ...] = (OWNER,),
) -> None:
    """A dataset with a run dataset's name that holds somebody's ledger."""
    target = Dataset(f"test.{dataset}")
    target.location, target.labels = "EU", labels
    target.access_entries = list(access)
    emulator.create_dataset(target)
    table = emulator.create_table(
        Table(f"test.{dataset}.ledger", schema=[SchemaField("value", "INT64")])
    )
    assert emulator.insert_rows_json(table, [{"value": 99}]) == []


def record_run(context: JobContext, run_id: str) -> None:
    context.connection.execute(
        "insert into run(id, job, trigger, git_sha, status) "
        "values (%s, 'transform', 'manual', %s, 'failed')",
        (run_id, context.git_sha),
    )


def ledger(warehouse: EmulatedWarehouse, dataset: str) -> list[tuple[Any, ...]]:
    return warehouse._driver().query(cloud_sql.bigquery_read(dataset, "ledger"))


def test_dbt_prepares_a_run_dataset_only_the_owner_can_read(
    warehouse: EmulatedWarehouse,
    context: JobContext,
    acl_requests: dict[str, list[list[AccessEntry]]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(OWNER_VARIABLE, json.dumps(throwaway_service_account()))
    warehouse.dbt_environment(context.run_id)
    dataset = run_schema(context.run_id)
    assert warehouse._driver().dataset_labels(dataset) == {
        "mb_run": "true",
        "mb_run_id": context.run_id,
        "mb_installation": installation_id(context.connection),
    }
    assert acl_requests == {dataset: [[OWNER]]}


def test_a_build_refuses_the_dataset_of_a_run_with_the_same_short_name(
    warehouse: EmulatedWarehouse,
) -> None:
    a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    b = "aaaaaaaa-aaaa-4bbb-8bbb-bbbbbbbbbbbb"
    build(warehouse, a, 1, "fct")
    with pytest.raises(WarehouseRefusal) as caught:
        build(warehouse, b, 2, "fct")
    assert caught.value.code == "publish_foreign_marts"
    assert caught.value.field == "warehouse.settings.project"
    assert caught.value.value == "test"
    assert caught.value.rule and caught.value.suggestion
    assert warehouse._driver().query(cloud_sql.bigquery_read(run_schema(a), "fct")) == [
        (1,)
    ]


def test_only_the_runs_the_caller_names_are_kept(
    warehouse: EmulatedWarehouse, context: JobContext
) -> None:
    abandoned, kept = str(uuid.uuid4()), str(uuid.uuid4())
    build(warehouse, abandoned, 1, "fct")
    # A database from before the run says nothing of it: its rows may be the newest.
    warehouse.drop_run_datasets({kept})
    assert warehouse._driver().dataset_exists(run_schema(abandoned))
    record_run(context, abandoned)
    build(warehouse, kept, 2, "fct")
    driver = warehouse._driver()
    driver.create_dataset("raw_orders", "EU", {})
    warehouse.drop_run_datasets({kept})
    assert not driver.dataset_exists(run_schema(abandoned))
    assert driver.dataset_exists("raw_orders")
    assert driver.query(cloud_sql.bigquery_read(run_schema(kept), "fct")) == [(2,)]


@pytest.mark.parametrize(
    "ownership",
    [
        "no_labels",
        "false_label",
        "wrong_prefix",
        "same_prefix_other_uuid",
        "foreign_owner",
        "extra_reader",
        "extra_owner",
        "no_installation",
        "other_installation",
        "owned",
    ],
)
def test_deletion_requires_every_label_the_recorded_run_and_the_owner_alone(
    warehouse: EmulatedWarehouse,
    emulator: Client,
    context: JobContext,
    ownership: str,
) -> None:
    run_id = str(uuid.uuid4())
    record_run(context, run_id)
    dataset = run_schema(run_id)
    label_id = run_id
    if ownership == "wrong_prefix":
        label_id = str(uuid.uuid4())
        assert run_schema(label_id) != dataset
        # Known, so that its label alone is what keeps the dataset.
        record_run(context, label_id)
    elif ownership == "same_prefix_other_uuid":
        label_id = str(uuid.UUID(int=uuid.UUID(run_id).int ^ 1))
        assert label_id != run_id and run_schema(label_id) == dataset
        record_run(context, label_id)
        context.record_step(
            "publish",
            "publish",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail={"run_id": run_id, "marts": ["ledger"], "empty": False},
        )
    labels = {
        "mb_run": "false" if ownership == "false_label" else "true",
        "mb_run_id": label_id,
        "mb_installation": installation_id(context.connection),
    }
    if ownership == "no_installation":
        del labels["mb_installation"]
    elif ownership == "other_installation":
        labels["mb_installation"] = str(uuid.uuid4())
    access = {
        "foreign_owner": (FOREIGN_OWNER,),
        "extra_reader": (OWNER, READER),
        "extra_owner": (OWNER, FOREIGN_OWNER),
    }.get(ownership, (OWNER,))
    foreign_dataset(
        emulator,
        dataset,
        {"owner": "finance"} if ownership == "no_labels" else labels,
        access,
    )
    warehouse.drop_run_datasets(())
    assert warehouse._driver().dataset_exists(dataset) == (ownership != "owned")
    if ownership != "owned":
        assert ledger(warehouse, dataset) == [(99,)]


def test_a_lost_lock_stops_before_the_next_deletion(
    warehouse: EmulatedWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    orphan = str(uuid.uuid4())
    record_run(context, orphan)
    build(warehouse, orphan, 99, "fct")
    driver = warehouse._driver()
    effect = EffectDriver(
        driver,
        run_schema(orphan),
        lambda: context.connection.execute("select pg_advisory_unlock_all()"),
        method="dataset_owned",
    )
    monkeypatch.setattr(warehouse, "_driver", lambda: effect)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.drop_run_datasets(())
    assert effect.applied
    assert effect.writes_after_effect == []
    assert driver.dataset_exists(run_schema(orphan))


def test_a_warehouse_outside_a_run_deletes_nothing(
    warehouse: EmulatedWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    orphan = str(uuid.uuid4())
    build(warehouse, orphan, 1, "fct")
    unbound = BigQueryWarehouse(CONFIG)
    monkeypatch.setattr(unbound, "_driver", warehouse._driver)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        unbound.drop_run_datasets(())
    assert warehouse._driver().dataset_exists(run_schema(orphan))


@pytest.mark.parametrize(
    ("method", "failure"),
    [
        ("list_datasets", ServiceUnavailable("injected read failure")),
        ("dataset_labels", ServiceUnavailable("injected read failure")),
        ("delete_dataset", GoogleAPIError("injected delete failure")),
    ],
)
def test_a_failed_deletion_is_raised_and_the_next_one_finishes(
    warehouse: EmulatedWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    method: str,
    failure: Exception,
) -> None:
    orphan = str(uuid.uuid4())
    record_run(context, orphan)
    build(warehouse, orphan, 1, "fct")
    driver = warehouse._driver()
    failing = FailingDriver(driver, method, 1, failure=failure)
    with monkeypatch.context() as patched:
        patched.setattr(warehouse, "_driver", lambda: failing)
        with pytest.raises(GoogleAPIError, match="injected"):
            warehouse.drop_run_datasets(())
    assert driver.dataset_exists(run_schema(orphan))
    warehouse.drop_run_datasets(())
    assert not driver.dataset_exists(run_schema(orphan))


def test_recursive_delete_removes_a_queried_dataset(emulator: Client) -> None:
    driver = GoogleBigQueryDriver(
        emulator, maximum_bytes_billed=123456, owner_email="owner@test"
    )
    dataset = "marts__aaaaaaaaaaaa"
    driver.create_dataset(dataset, "EU", {})
    table = emulator.create_table(
        Table(f"test.{dataset}.fct", schema=[SchemaField("value", "INT64")])
    )
    assert emulator.insert_rows_json(table, [{"value": 1}]) == []
    assert driver.query(cloud_sql.bigquery_read(dataset, "fct")) == [(1,)]
    driver.delete_dataset(dataset)
    assert not driver.dataset_exists(dataset)


@pytest.mark.parametrize(
    "method",
    [
        "dataset_exists",
        "dataset_labels",
        "dataset_owned",
        "delete_dataset",
        "list_tables",
        "table_names",
        "table",
        "copy_table",
        "list_models",
        "list_routines",
        "create_dataset",
    ],
)
def test_driver_refuses_qualified_dataset_names(method: str) -> None:
    class RefuseHTTP(HTTPAdapter):
        def send(self, request: PreparedRequest, *args: Any, **kwargs: Any) -> Response:
            pytest.fail("qualified dataset refusal must not make an HTTP request")

    client = Client(
        project="test",
        credentials=AnonymousCredentials(),
        client_options=ClientOptions(api_endpoint="http://127.0.0.1:1"),
    )
    client._http.mount("http://", RefuseHTTP())
    driver = GoogleBigQueryDriver(
        client,
        maximum_bytes_billed=123456,
        owner_email=OWNER_EMAIL,
        job_timeout_seconds=2,
    )
    extra: tuple[object, ...] = {
        "create_dataset": ("EU", {}),
        "table": ("fct",),
        "copy_table": ("source", "target", "EU"),
    }.get(method, ())
    with client, pytest.raises(WarehouseRefusal, match="warehouse_unsafe_name"):
        getattr(driver, method)("other_project.dataset", *extra)
