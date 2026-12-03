"""Assert exact ACL requests, independently of anonymous reader queries.

The pinned emulator accepts ACL updates but does not persist them.
These tests prove the exact requests sent. Only the real-account run proves
what the service stores, including persisted ACLs and reader denial.
"""

import json
import uuid
from collections.abc import Iterator
from dataclasses import replace
from urllib.parse import urlsplit

import pytest
from bigquery_support import CONFIG, EmulatedWarehouse, build, manifest
from bigquery_support import emulator as emulator
from google.cloud.bigquery import AccessEntry, Client, Dataset, DatasetReference
from requests import Response
from warehouses_support import recorded_run

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.warehouses import cloud_sql
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema

OWNER = AccessEntry("OWNER", "userByEmail", "owner@test.iam.gserviceaccount.com")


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


def test_only_configured_reader_gets_marts_and_authorized_dataset_rights(
    emulator: Client,
    acl_requests: dict[str, list[list[AccessEntry]]],
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    run_id = str(uuid.uuid4())
    build(warehouse, run_id, 1, "fct")
    warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    reader = AccessEntry("READER", "userByEmail", warehouse.reader_service_account)
    assert acl_requests["marts"] == [[OWNER], [OWNER, reader]]
    authorized = AccessEntry(
        None,
        "dataset",
        {
            "dataset": DatasetReference("test", "marts").to_api_repr(),
            "targetTypes": ["VIEWS"],
        },
    )
    assert acl_requests[run_schema(run_id)] == [[OWNER], [OWNER, authorized]]
    assert set(acl_requests) == {"marts", run_schema(run_id)}


def test_adopting_empty_marts_removes_foreign_acl(
    emulator: Client,
    acl_requests: dict[str, list[list[AccessEntry]]],
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    target = Dataset("test.marts")
    target.location = "EU"
    target.access_entries = [
        OWNER,
        AccessEntry("READER", "userByEmail", "attacker@evil.example"),
    ]
    emulator.create_dataset(target)
    assert emulator.get_dataset("marts").access_entries == target.access_entries
    run_id = str(uuid.uuid4())
    build(warehouse, run_id, 1, "fct")
    warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    assert acl_requests["marts"] == [
        [OWNER, AccessEntry("READER", "userByEmail", "attacker@evil.example")],
        [OWNER, AccessEntry("READER", "userByEmail", warehouse.reader_service_account)],
    ]


def test_changing_reader_revokes_the_old_reader(
    emulator: Client,
    acl_requests: dict[str, list[list[AccessEntry]]],
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    target = Dataset("test.marts")
    target.location, target.labels = "EU", {"mb_served": "true"}
    target.access_entries = [
        OWNER,
        AccessEntry("READER", "userByEmail", warehouse.reader_service_account),
    ]
    emulator.create_dataset(target)
    first = str(uuid.uuid4())
    build(warehouse, first, 1, "fct")
    warehouse.publish(first, export_models=(), manifest=manifest("fct"))
    config = replace(
        CONFIG,
        settings={
            **CONFIG.settings,
            "reader_service_account": "new_reader@test.iam.gserviceaccount.com",
        },
    )
    changed = EmulatedWarehouse(config, emulator)
    second = str(uuid.uuid4())
    build(changed, second, 2, "fct")
    changed.publish(second, export_models=(), manifest=manifest("fct"))
    assert acl_requests["marts"] == [
        [OWNER, AccessEntry("READER", "userByEmail", warehouse.reader_service_account)],
        [OWNER, AccessEntry("READER", "userByEmail", changed.reader_service_account)],
    ]


@pytest.mark.parametrize("mode", ["new", "adopt", "change"])
def test_real_client_sends_exact_roles_principal_and_authorized_dataset(
    emulator: Client,
    acl_requests: dict[str, list[list[AccessEntry]]],
    mode: str,
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    if mode != "new":
        target = Dataset("test.marts")
        target.location, target.labels = "EU", {"mb_served": "true"}
        target.access_entries = [
            OWNER,
            AccessEntry(
                "READER",
                "userByEmail",
                warehouse.reader_service_account
                if mode == "change"
                else "attacker@evil.example",
            ),
        ]
        emulator.create_dataset(target)
    if mode == "change":
        old = str(uuid.uuid4())
        build(warehouse, old, 1, "fct")
        warehouse.publish(old, export_models=(), manifest=manifest("fct"))
        warehouse = EmulatedWarehouse(
            replace(
                CONFIG,
                settings={
                    **CONFIG.settings,
                    "reader_service_account": "new_reader@test.iam.gserviceaccount.com",
                },
            ),
            emulator,
        )
    run_id = str(uuid.uuid4())
    build(warehouse, run_id, 1, "fct")
    warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    expected_datasets = {"marts", run_schema(run_id)}
    if mode == "change":
        expected_datasets.add(run_schema(old))
    assert set(acl_requests) == expected_datasets
    assert acl_requests["marts"] == [
        [OWNER]
        if mode == "new"
        else [
            OWNER,
            AccessEntry(
                "READER",
                "userByEmail",
                CONFIG.settings["reader_service_account"]
                if mode == "change"
                else "attacker@evil.example",
            ),
        ],
        [OWNER, AccessEntry("READER", "userByEmail", warehouse.reader_service_account)],
    ]
    assert acl_requests[run_schema(run_id)] == [
        [OWNER],
        [
            OWNER,
            AccessEntry(
                None,
                "dataset",
                {
                    "dataset": {"projectId": "test", "datasetId": "marts"},
                    "targetTypes": ["VIEWS"],
                },
            ),
        ],
    ]


def test_legacy_control_acl_and_history_cannot_affect_publication(
    emulator: Client,
    acl_requests: dict[str, list[list[AccessEntry]]],
    context: JobContext,
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    foreign = AccessEntry("READER", "userByEmail", "attacker@evil.example")
    target = Dataset("test.serving")
    target.location, target.labels = "EU", {"mb_served": "true"}
    target.access_entries = [OWNER, foreign]
    emulator.create_dataset(target)
    from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE

    driver = warehouse._driver(OWNER_VARIABLE)
    driver.query("create table `serving`.`served_run` as select 'garbage' as run_id")
    driver.query("create table `serving`.`switching` as select 'garbage' as run_id")
    runs = [recorded_run(context) for _ in range(3)]
    for value, run_id in enumerate(runs):
        build(warehouse, run_id, value, "fct")
        publish_built(context, run_id, empty=False, manifest=manifest("fct"))
    assert warehouse.rollback_target() == (runs[2], runs[1])
    assert [run.run_id for run in replay_publications(context.connection)] == list(
        reversed(runs)
    )
    assert warehouse.rollback() == runs[1]
    assert driver.query("select run_id from `serving`.`served_run`") == [("garbage",)]
    assert driver.query("select run_id from `serving`.`switching`") == [("garbage",)]
    assert acl_requests["serving"] == [[OWNER, foreign]]
    assert emulator.get_dataset("serving").access_entries == [OWNER, foreign]


def test_run_authorization_removes_foreign_readers(
    emulator: Client,
    acl_requests: dict[str, list[list[AccessEntry]]],
) -> None:
    from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE

    warehouse = EmulatedWarehouse(CONFIG, emulator)
    run_id = str(uuid.uuid4())
    warehouse.create_run_dataset(run_id)
    dataset = run_schema(run_id)
    warehouse._driver(OWNER_VARIABLE).delete_dataset(dataset)
    foreign = AccessEntry("READER", "userByEmail", "attacker@evil.example")
    target = Dataset(f"test.{dataset}")
    target.location, target.labels = "EU", {"mb_run": "true", "mb_run_id": run_id}
    target.access_entries = [OWNER, foreign]
    emulator.create_dataset(target)
    build(warehouse, run_id, 1, "fct")
    warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    authorized = AccessEntry(
        None,
        "dataset",
        {
            "dataset": {"projectId": "test", "datasetId": "marts"},
            "targetTypes": ["VIEWS"],
        },
    )
    assert acl_requests[dataset] == [[OWNER], [OWNER, foreign], [OWNER, authorized]]


def test_labels_without_the_configured_owner_cannot_authorize_retention(
    emulator: Client,
    context: JobContext,
    acl_requests: dict[str, list[list[AccessEntry]]],
) -> None:
    from google.cloud.bigquery import SchemaField, Table

    from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE

    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    foreign_run, current = str(uuid.uuid4()), recorded_run(context)
    dataset = run_schema(foreign_run)
    target = Dataset(f"test.{dataset}")
    target.location, target.labels = (
        "EU",
        {
            "mb_run": "true",
            "mb_run_id": foreign_run,
        },
    )
    foreign_owner = AccessEntry("OWNER", "userByEmail", "finance@evil.example")
    target.access_entries = [foreign_owner]
    emulator.create_dataset(target)
    table = emulator.create_table(
        Table(f"test.{dataset}.ledger", schema=[SchemaField("value", "INT64")])
    )
    assert emulator.insert_rows_json(table, [{"value": 99}]) == []
    build(warehouse, current, 1, "fct")
    publish_built(context, current, empty=False, manifest=manifest("fct"))
    driver = warehouse._driver(OWNER_VARIABLE)
    assert driver.query(cloud_sql.bigquery_read(dataset, "ledger")) == [(99,)]
    assert acl_requests[dataset] == [[foreign_owner]]
    assert acl_requests["marts"] == [
        [OWNER],
        [OWNER, AccessEntry("READER", "userByEmail", warehouse.reader_service_account)],
    ]


@pytest.mark.parametrize(
    "ownership", ["false_label", "wrong_prefix", "same_prefix_other_uuid", "owned"]
)
def test_retention_requires_true_label_dataset_match_and_full_recorded_uuid(
    emulator: Client, context: JobContext, ownership: str
) -> None:
    from google.cloud.bigquery import SchemaField, Table

    from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE

    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    run_id = str(uuid.uuid4())
    dataset = run_schema(run_id)
    label_id = run_id
    if ownership == "wrong_prefix":
        label_id = str(uuid.uuid4())
        assert run_schema(label_id) != dataset
    elif ownership == "same_prefix_other_uuid":
        label_id = str(uuid.UUID(int=uuid.UUID(run_id).int ^ 1))
        assert label_id != run_id and run_schema(label_id) == dataset
        from datetime import UTC, datetime

        context.record_step(
            "publish",
            "publish",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail={"run_id": run_id, "marts": ["ledger"], "empty": False},
        )
    target = Dataset(f"test.{dataset}")
    target.location = "EU"
    target.labels = {
        "mb_run": "false" if ownership == "false_label" else "true",
        "mb_run_id": label_id,
    }
    target.access_entries = [OWNER]
    emulator.create_dataset(target)
    table = emulator.create_table(
        Table(f"test.{dataset}.ledger", schema=[SchemaField("value", "INT64")])
    )
    assert emulator.insert_rows_json(table, [{"value": 99}]) == []
    for value in range(3):
        current = recorded_run(context)
        build(warehouse, current, value, "fct")
        publish_built(context, current, empty=False, manifest=manifest("fct"))
    driver = warehouse._driver(OWNER_VARIABLE)
    assert driver.dataset_exists(dataset) == (ownership != "owned")
    if ownership != "owned":
        assert driver.query(cloud_sql.bigquery_read(dataset, "ledger")) == [(99,)]
