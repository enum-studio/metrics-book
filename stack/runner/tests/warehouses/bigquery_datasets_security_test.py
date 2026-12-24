"""A dataset is built into, copied from or deleted only when its name, its labels,
the installation's id and its whole access list say that this stack made it."""

import json
import uuid
from collections.abc import Callable
from concurrent.futures import Future
from threading import Barrier
from time import sleep
from typing import Any

import pytest
from bigquery_support import (
    INSTALLATION,
    OWNER_EMAIL,
    RecordedWarehouse,
    throwaway_service_account,
)
from dlt.common.schema import Schema
from google.api_core.exceptions import GoogleAPICallError

from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal, bigquery
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE, staging_dataset
from metrics_book_runner.warehouses.run_schemas import run_schema

RUN = "22222222-2222-4222-8222-222222222222"
SERVED = "33333333-3333-4333-8333-333333333333"
OTHER = "44444444-4444-4444-8444-444444444444"
OWNER = {"role": "OWNER", "userByEmail": OWNER_EMAIL}
MINE = {"mb_installation": INSTALLATION}
VIEW = {"projectId": "test", "datasetId": "other", "tableId": "spy"}

FOREIGN_ACCESS: dict[str, list[dict[str, Any]]] = {
    "empty": [],
    "project_viewers": [OWNER, {"role": "READER", "specialGroup": "projectReaders"}],
    "one_reader": [OWNER, {"role": "READER", "userByEmail": "a@example.com"}],
    "one_writer": [{"role": "WRITER", "groupByEmail": "b@example.com"}, OWNER],
    "second_owner": [OWNER, {"role": "OWNER", "userByEmail": "c@example.com"}],
    "other_owner": [{"role": "OWNER", "userByEmail": "c@example.com"}],
    "owner_twice": [OWNER, OWNER],
    "owner_as_reader": [{"role": "READER", "userByEmail": OWNER_EMAIL}],
    "owner_as_group": [{"role": "OWNER", "groupByEmail": OWNER_EMAIL}],
    "owner_on_a_condition": [{**OWNER, "condition": {"expression": "true"}}],
    "owner_and_all_users": [{"iamMember": "allUsers", **OWNER}],
    "authorized_view": [OWNER, {"view": VIEW}],
    "authorized_dataset": [
        OWNER,
        {
            "dataset": {
                "dataset": {"projectId": "test", "datasetId": "other"},
                "targetTypes": ["VIEWS"],
            }
        },
    ],
}


def run_labels(run_id: str, **changed: str) -> dict[str, str]:
    return {"mb_run": "true", "mb_run_id": run_id, **MINE, **changed}


FOREIGN_LABELS: dict[str, Callable[[str], dict[str, str]]] = {
    "none": lambda run_id: {},
    "no_installation": lambda run_id: {"mb_run": "true", "mb_run_id": run_id},
    "other_installation": lambda run_id: run_labels(run_id, mb_installation=OTHER),
    "not_a_run": lambda run_id: run_labels(run_id, mb_run="false"),
    "other_run": lambda run_id: run_labels(OTHER),
    "same_short_name": lambda run_id: run_labels(
        str(uuid.UUID(int=uuid.UUID(run_id).int ^ 1))
    ),
}


@pytest.fixture
def warehouse(monkeypatch: pytest.MonkeyPatch) -> RecordedWarehouse:
    monkeypatch.setattr(bigquery, "COPY_POLL_SECONDS", 0)
    return RecordedWarehouse(RUN)


def add_run(warehouse: RecordedWarehouse, run_id: str, *tables: str) -> str:
    dataset = run_schema(run_id)
    warehouse.cloud.add_dataset(dataset, run_labels(run_id), [OWNER])
    for table in tables:
        warehouse.cloud.add_table(dataset, table)
    return dataset


def copied_table(job: dict[str, Any]) -> str:
    name: str = job["configuration"]["copy"]["destinationTable"]["tableId"]
    return name


def test_every_dataset_is_made_for_the_owner_alone_with_the_installation_id(
    warehouse: RecordedWarehouse,
) -> None:
    warehouse.prepare_datasets(RUN, ["staging", "intermediate"], {"raw_shop"})
    made = {
        body["datasetReference"]["datasetId"]: (
            body["access"],
            body["labels"],
            body["location"],
        )
        for body in warehouse.cloud.sent("POST", "/datasets")
    }
    assert made == {
        "staging": ([OWNER], MINE, "EU"),
        "intermediate": ([OWNER], MINE, "EU"),
        "raw_shop": ([OWNER], MINE, "EU"),
        "raw_shop_staging": ([OWNER], MINE, "EU"),
        run_schema(RUN): ([OWNER], run_labels(RUN), "EU"),
    }
    before = len(warehouse.cloud.writes())
    warehouse.prepare_datasets(RUN, ["staging", "intermediate"], {"raw_shop"})
    assert len(warehouse.cloud.writes()) == before


@pytest.mark.parametrize(
    "name", ["staging", "raw_shop", "raw_shop_staging", run_schema(RUN)]
)
@pytest.mark.parametrize("access", FOREIGN_ACCESS.values(), ids=FOREIGN_ACCESS)
def test_a_dataset_somebody_else_can_reach_is_refused_before_any_is_made(
    warehouse: RecordedWarehouse, name: str, access: list[dict[str, Any]]
) -> None:
    labels = run_labels(RUN) if name == run_schema(RUN) else MINE
    warehouse.cloud.add_dataset(name, labels, access)
    with pytest.raises(WarehouseRefusal) as caught:
        warehouse.prepare_datasets(RUN, ["intermediate", "staging"], ["raw_shop"])
    assert caught.value.code == "publish_foreign_marts"
    assert name in str(caught.value)
    assert "changes no row" in str(caught.value.suggestion)
    assert "delete" not in str(caught.value)
    assert warehouse.cloud.writes() == []


@pytest.mark.parametrize("labels", [{}, {"mb_installation": OTHER}])
def test_a_raw_dataset_of_another_installation_is_refused(
    warehouse: RecordedWarehouse, labels: dict[str, str]
) -> None:
    warehouse.cloud.add_dataset("raw_shop", labels, [OWNER])
    with pytest.raises(WarehouseRefusal, match="raw_shop"):
        warehouse.prepare_datasets(RUN, [], ["raw_shop"])
    assert warehouse.cloud.writes() == []


@pytest.mark.parametrize("labels", FOREIGN_LABELS.values(), ids=FOREIGN_LABELS)
def test_a_run_dataset_with_other_labels_is_not_built_into(
    warehouse: RecordedWarehouse, labels: Callable[[str], dict[str, str]]
) -> None:
    warehouse.cloud.add_dataset(run_schema(RUN), labels(RUN), [OWNER])
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        warehouse.prepare_datasets(RUN, [], [])
    assert warehouse.cloud.writes() == []


def test_a_build_schema_cannot_be_another_runs_dataset(
    warehouse: RecordedWarehouse,
) -> None:
    kept = add_run(warehouse, SERVED, "fct")
    with pytest.raises(WarehouseRefusal, match=kept):
        warehouse.prepare_datasets(RUN, [kept], [])
    warehouse.prepare_datasets(RUN, [run_schema(RUN)], [])


@pytest.mark.parametrize("name", ["other.raw", "Raw", "raw`; drop", ""])
def test_an_unsafe_dataset_name_is_refused(
    warehouse: RecordedWarehouse, name: str
) -> None:
    with pytest.raises(WarehouseRefusal, match="warehouse_unsafe_name"):
        warehouse.prepare_datasets(RUN, [], [name])
    assert warehouse.cloud.writes() == []


def test_dlt_stages_a_merge_in_the_dataset_made_for_it(
    warehouse: RecordedWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(OWNER_VARIABLE, json.dumps(throwaway_service_account()))
    monkeypatch.setenv("DESTINATION__BIGQUERY__STAGING_DATASET_NAME_LAYOUT", "%s_other")
    destination = warehouse.dlt_destination()
    config = destination.configuration(
        destination.spec()._bind_dataset_name(dataset_name="raw_shop")
    )
    assert config.normalize_staging_dataset_name(Schema("shop")) == staging_dataset(
        "raw_shop"
    )


def test_without_an_installation_id_nothing_is_made_copied_or_dropped(
    warehouse: RecordedWarehouse,
) -> None:
    add_run(warehouse, SERVED, "fct")
    warehouse.app.installation = None
    for attempt in (
        lambda: warehouse.prepare_datasets(RUN, [], []),
        lambda: warehouse.refuse_missing_served_marts(SERVED, ["fct"]),
        lambda: warehouse.copy_served_marts(SERVED, ["fct"]),
        lambda: warehouse.drop_run_datasets(()),
    ):
        with pytest.raises(WarehouseError, match=r"^installation_unreadable$"):
            attempt()
    assert warehouse.cloud.writes() == []


def test_a_served_dataset_that_is_absent_foreign_or_short_refuses_by_mart(
    warehouse: RecordedWarehouse,
) -> None:
    dataset = run_schema(SERVED)

    def refusal(*models: str) -> WarehouseRefusal:
        with pytest.raises(WarehouseRefusal) as caught:
            warehouse.refuse_missing_served_marts(SERVED, models)
        assert caught.value.code == "build.served_mart_missing"
        assert '{"full_refresh": true}' in str(caught.value)
        return caught.value

    assert refusal("fct_orders").value == "fct_orders"
    add_run(warehouse, SERVED, "fct_orders")
    warehouse.cloud.add_table(dataset, "fct_view", type="VIEW")
    warehouse.cloud.add_table(dataset, "fct_kept", type="MATERIALIZED_VIEW")
    assert warehouse.views([dataset, "missing"]) == {
        (dataset, "fct_view"): "view",
        (dataset, "fct_kept"): "materialized_view",
    }
    warehouse.refuse_missing_served_marts(SERVED, ["fct_orders"])
    assert refusal("fct_orders", "fct_view", "fct_gone").value == "fct_gone, fct_view"
    for access in FOREIGN_ACCESS.values():
        warehouse.cloud.add_dataset(dataset, run_labels(SERVED), access)
        with pytest.raises(WarehouseRefusal, match="publish_foreign_marts") as shared:
            warehouse.refuse_missing_served_marts(SERVED, ["fct_orders"])
        # Nothing is lost here, so nothing in it says to drop or rebuild.
        assert f"access list of {dataset}" in str(shared.value.suggestion)
        assert "full_refresh" not in str(shared.value)
    for labels in FOREIGN_LABELS.values():
        warehouse.cloud.add_dataset(dataset, labels(SERVED), [OWNER])
        assert refusal("fct_orders").value == "fct_orders"
    assert {verb for verb, _, _ in warehouse.cloud.requests} == {"GET"}


def test_nothing_served_is_asked_for_without_an_incremental_mart(
    warehouse: RecordedWarehouse,
) -> None:
    warehouse.refuse_missing_served_marts(SERVED, [])
    warehouse.copy_served_marts(SERVED, [])
    assert warehouse.source_marts([]) == ()
    assert warehouse.cloud.requests == []


def test_each_served_mart_is_copied_with_one_job_and_again_after_a_stop(
    warehouse: RecordedWarehouse,
) -> None:
    source = add_run(warehouse, SERVED, "fct_a", "fct_b", "dim_c")
    target = add_run(warehouse, RUN)
    warehouse.cloud.polls_until_done = 2
    warehouse.copy_served_marts(SERVED, {"fct_b", "fct_a"})
    # They run side by side, in any order.
    jobs = sorted(warehouse.cloud.sent("POST", "/jobs"), key=copied_table)
    assert [job["configuration"] for job in jobs] == [
        {
            "copy": {
                "sourceTables": [
                    {"projectId": "test", "datasetId": source, "tableId": name}
                ],
                "destinationTable": {
                    "projectId": "test",
                    "datasetId": target,
                    "tableId": name,
                },
                "operationType": "COPY",
                "writeDisposition": "WRITE_TRUNCATE",
            },
            "jobTimeoutMs": "10000",
        }
        for name in ("fct_a", "fct_b")
    ]
    assert {job["jobReference"]["location"] for job in jobs} == {"EU"}
    assert warehouse.driver.table_names(target) == {"fct_a", "fct_b"}
    warehouse.copy_served_marts(SERVED, {"fct_b", "fct_a"})
    assert len(warehouse.cloud.jobs) == 4
    assert set(warehouse.cloud.timeouts) == {10}


def test_a_lost_answer_waits_for_the_job_that_was_taken(
    warehouse: RecordedWarehouse,
) -> None:
    add_run(warehouse, SERVED, "fct")
    add_run(warehouse, RUN)
    warehouse.cloud.lost_answers = [503]
    warehouse.copy_served_marts(SERVED, ["fct"])
    keys = [
        job["jobReference"]["jobId"] for job in warehouse.cloud.sent("POST", "/jobs")
    ]
    assert len(keys) == 2 and len(set(keys)) == 1 == len(warehouse.cloud.jobs)


def test_a_failed_copy_raises_and_is_not_submitted_again(
    warehouse: RecordedWarehouse,
) -> None:
    names = [f"fct_{number:02}" for number in range(3 * warehouse.threads)]
    add_run(warehouse, SERVED, *names)
    add_run(warehouse, RUN)
    # A reason the client's own retry of a query would take up again.
    warehouse.cloud.job_error = {"reason": "backendError", "message": "copy broke"}
    with pytest.raises(GoogleAPICallError, match="copy broke"):
        warehouse.copy_served_marts(SERVED, names)
    sent = [copied_table(job) for job in warehouse.cloud.sent("POST", "/jobs")]
    # No more than ran side by side when the first one failed, and each once.
    assert len(sent) == len(set(sent)) <= warehouse.threads


def test_copies_run_side_by_side_and_each_confirms_the_locks(
    warehouse: RecordedWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    names = [f"fct_{number:02}" for number in range(2 * warehouse.threads)]
    add_run(warehouse, SERVED, *names)
    add_run(warehouse, RUN)
    together = Barrier(warehouse.threads, timeout=10)
    copied: list[str] = []

    def copy_table(name: str, *_: Any) -> None:
        together.wait()
        copied.append(name)
        # The locks are lost while the first copies run, so no other one starts.
        warehouse.app.locked = False

    monkeypatch.setattr(warehouse.driver, "copy_table", copy_table)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.copy_served_marts(SERVED, names)
    assert sorted(copied) == names[: warehouse.threads]


def test_a_stop_cancels_the_copies_that_run(
    warehouse: RecordedWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Stopped(KeyboardInterrupt):
        pass

    names = [f"fct_{number:02}" for number in range(2 * warehouse.threads)]
    add_run(warehouse, SERVED, *names)
    add_run(warehouse, RUN)
    warehouse.cloud.polls_until_done = 10_000
    monkeypatch.setattr(bigquery, "COPY_POLL_SECONDS", 0.01)
    # The deadline of a copy, which cancels it too, is out of reach.
    monkeypatch.setattr(bigquery, "monotonic", lambda: 0.0)

    def stop_once_all_run(*_: Any) -> None:
        while len(warehouse.cloud.sent("POST", "/jobs")) < warehouse.threads:
            sleep(0.01)
        raise Stopped

    # Where a signal lands: the main thread waits for the first copy.
    monkeypatch.setattr(Future, "result", stop_once_all_run)
    with pytest.raises(Stopped):
        warehouse.copy_served_marts(SERVED, names)
    assert len(warehouse.cloud.sent("POST", "/jobs")) == warehouse.threads
    assert len(warehouse.cloud.sent("POST", "/cancel")) == warehouse.threads


def test_a_copy_past_its_deadline_is_cancelled(
    warehouse: RecordedWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    add_run(warehouse, SERVED, "fct")
    add_run(warehouse, RUN)
    warehouse.cloud.polls_until_done = 100
    clock = iter(range(0, 1000, 6))
    monkeypatch.setattr(bigquery, "monotonic", lambda: next(clock))
    with pytest.raises(WarehouseRefusal, match="warehouse_query_timeout"):
        warehouse.copy_served_marts(SERVED, ["fct"])
    assert len(warehouse.cloud.sent("POST", "/cancel")) == 1
    assert len(warehouse.cloud.sent("POST", "/jobs")) == 1


@pytest.mark.parametrize("side", ["served", "own"])
def test_a_copy_checks_both_datasets_first(
    warehouse: RecordedWarehouse, side: str
) -> None:
    add_run(warehouse, SERVED, "fct")
    add_run(warehouse, RUN)
    run_id = SERVED if side == "served" else RUN
    for access in FOREIGN_ACCESS.values():
        warehouse.cloud.add_dataset(run_schema(run_id), run_labels(run_id), access)
        with pytest.raises(WarehouseRefusal, match=run_schema(run_id)):
            warehouse.copy_served_marts(SERVED, ["fct"])
    for labels in FOREIGN_LABELS.values():
        warehouse.cloud.add_dataset(run_schema(run_id), labels(run_id), [OWNER])
        with pytest.raises(WarehouseRefusal, match=run_schema(run_id)):
            warehouse.copy_served_marts(SERVED, ["fct"])
    del warehouse.cloud.datasets[run_schema(run_id)]
    with pytest.raises(WarehouseRefusal, match=run_schema(run_id)):
        warehouse.copy_served_marts(SERVED, ["fct"])
    assert warehouse.cloud.writes() == []


def test_a_copy_needs_the_runs_locks(warehouse: RecordedWarehouse) -> None:
    add_run(warehouse, SERVED, "fct")
    add_run(warehouse, RUN)
    warehouse.app.locked = False
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.copy_served_marts(SERVED, ["fct"])
    assert warehouse.cloud.writes() == []


def test_only_old_run_datasets_of_this_installation_are_dropped(
    warehouse: RecordedWarehouse,
) -> None:
    old = str(uuid.uuid4())
    for run_id in (old, SERVED, RUN):
        add_run(warehouse, run_id, "fct")
    warehouse.cloud.add_dataset("raw_shop", MINE, [OWNER])
    warehouse.cloud.add_dataset("marts__not_a_run", run_labels(old), [OWNER])
    expected = set(warehouse.cloud.datasets) - {run_schema(old)}
    assert warehouse.drop_run_datasets({SERVED}, dry_run=True) == (old,)
    assert warehouse.cloud.writes() == []
    assert warehouse.drop_run_datasets({SERVED}) == (old,)
    assert set(warehouse.cloud.datasets) == expected
    assert warehouse.drop_run_datasets({SERVED}) == ()


def test_a_foreign_run_dataset_is_never_dropped(warehouse: RecordedWarehouse) -> None:
    old = str(uuid.uuid4())
    # Two run ids can share a dataset name; the published one is the recorded one.
    warehouse.app.published = [old]
    for access in FOREIGN_ACCESS.values():
        warehouse.cloud.add_dataset(run_schema(old), run_labels(old), access)
        assert warehouse.drop_run_datasets(()) == ()
    for labels in FOREIGN_LABELS.values():
        warehouse.cloud.add_dataset(run_schema(old), labels(old), [OWNER])
        assert warehouse.drop_run_datasets(()) == ()
    assert warehouse.cloud.writes() == []


def test_a_dataset_that_names_a_known_run_of_another_dataset_is_never_dropped(
    warehouse: RecordedWarehouse,
) -> None:
    named, dataset = str(uuid.uuid4()), run_schema(str(uuid.uuid4()))
    warehouse.cloud.add_dataset(dataset, run_labels(named), [OWNER])
    assert warehouse.drop_run_datasets(()) == ()
    assert warehouse.cloud.writes() == []


def test_the_dataset_of_a_run_the_app_database_forgot_is_never_dropped(
    warehouse: RecordedWarehouse, caplog: pytest.LogCaptureFixture
) -> None:
    newest = str(uuid.uuid4())
    add_run(warehouse, newest, "fct")
    warehouse.app.forgotten = {newest}
    assert warehouse.drop_run_datasets(()) == ()
    assert run_schema(newest) in caplog.text
    assert warehouse.cloud.writes() == []


def test_a_lost_lock_stops_before_the_next_dataset(
    warehouse: RecordedWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    for _ in range(2):
        add_run(warehouse, str(uuid.uuid4()))
    delete = warehouse.driver.delete_dataset

    def delete_and_lose_the_lock(dataset: str) -> None:
        delete(dataset)
        warehouse.app.locked = False

    monkeypatch.setattr(warehouse.driver, "delete_dataset", delete_and_lose_the_lock)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.drop_run_datasets(())
    assert len(warehouse.cloud.datasets) == 1
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.drop_run_datasets((), dry_run=True)
