"""Exact, value-private plans before the first destination call."""

import json
import os
import pickle
from collections.abc import Iterator
from contextlib import AbstractContextManager, nullcontext
from dataclasses import asdict, replace
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import duckdb
import psycopg
import pytest
from psycopg.sql import SQL, Identifier
from sync_destination_security_test import Harness, harness, sync_service, upserts
from warehouses.parquet_support import copy_to_parquet

__all__ = ["harness", "sync_service", "upserts"]

from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book.project.syncs import SyncLimits
from metrics_book_runner.sync_preview import SyncRefusedError, format_batches
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.export import PublishedBatch
from metrics_book_runner.warehouses.postgres import run_schema

DESCRIPTOR = AdapterDescriptor(
    "fixture",
    "a" * 40,
    "PUT",
    "/records/{key}",
    "Authorization",
    tuple(AdapterDescriptor.encodings.items()),
    "idempotent",
    "all_rows_or_raise",
)
MAPPING = {"id": "external_id", "amount": "value", "day": "date", "at": "timestamp"}


def test_exact_scalars_and_counts() -> None:
    batch = PublishedBatch(
        tuple(MAPPING),
        (
            (
                "ø/1",
                Decimal("1.2300"),
                date(2026, 11, 10),
                datetime(2026, 11, 10, tzinfo=UTC),
            ),
        ),
    )
    plan = format_batches([batch], MAPPING, ("id",), DESCRIPTOR, SyncLimits())
    body = (
        '{"external_id":"ø/1","value":"1.2300","date":"2026-11-10",'
        '"timestamp":"2026-11-10T00:00:00+00:00"}'
    ).encode()
    assert plan.records[0].body == body
    assert plan.records[0].key == "ø/1"
    assert (
        plan.rows,
        plan.bytes,
        plan.requests,
        plan.callback_requests,
        plan.reserve,
    ) == (1, len(body) + 10, 1, 1, 4)
    assert "ø/1" not in repr(plan)


def test_local_rows_cannot_be_serialized() -> None:
    from metrics_book_runner.sync_preview import PreviewResult

    result = PreviewResult(1, 3, 1, 1, 4, (), (1,)).with_rows((b"private",))
    assert b"private" not in repr(asdict(result)).encode()
    assert "local_rows" not in asdict(result)
    with pytest.raises(TypeError, match="cannot be serialized"):
        pickle.dumps(result)


def test_every_delivery_refusal_has_registered_agent_metadata() -> None:
    from metrics_book.output import codes
    from metrics_book_runner.sync_preview import REFUSALS

    assert REFUSALS.keys() <= set(codes.ALL)
    for code in REFUSALS:
        refusal = SyncRefusedError(code)
        assert refusal.code == code
        assert refusal.field and refusal.rule and refusal.suggestion
        assert set(asdict(refusal.refusals[0])) == {
            "code",
            "field",
            "value",
            "rule",
            "suggestion",
        }


@pytest.mark.parametrize(
    "value", [None, "", ".", "..", Decimal("NaN"), datetime(2026, 11, 10)]
)
def test_invalid_keys_and_types_refuse_without_values(value: object) -> None:
    with pytest.raises(SyncRefusedError) as caught:
        format_batches(
            [PublishedBatch(("id",), ((value,),))],
            {"id": "external_id"},
            ("id",),
            DESCRIPTOR,
            SyncLimits(),
        )
    assert str(caught.value) in {"sync.contract", "sync.limit_exceeded"}


@pytest.mark.parametrize(
    "rows,callback,ceiling,allowed,reserve",
    [
        (8, 100, 16, True, 8),
        (9, 100, 16, False, 9),
        (12, 1, 16, True, 4),
        (13, 1, 16, False, 4),
        (24, 1, 32, True, 8),
        (25, 1, 32, False, 8),
        (16, 100, 32, True, 16),
        (17, 100, 32, False, 17),
    ],
)
def test_exact_fragmentation_and_replay_headroom(
    rows: int, callback: int, ceiling: int, allowed: bool, reserve: int
) -> None:
    limits = replace(
        SyncLimits(),
        callback_rows=callback,
        max_requests=ceiling,
        retry_requests=ceiling // 4,
        max_rows=min(rows, (ceiling - ceiling // 4) * callback),
        timeout_seconds=600,
    )
    batches = [PublishedBatch(("id",), tuple((str(index),) for index in range(rows)))]
    if not allowed:
        with pytest.raises(SyncRefusedError, match=r"sync\.limit_exceeded"):
            format_batches(batches, {"id": "external_id"}, ("id",), DESCRIPTOR, limits)
    else:
        plan = format_batches(
            batches, {"id": "external_id"}, ("id",), DESCRIPTOR, limits
        )
        assert (plan.requests, plan.reserve) == (rows, reserve)


def test_duplicate_encoded_keys_and_oversized_last_record_refuse() -> None:
    for values in ((1, "1"), ("safe", "x" * 32768)):
        with pytest.raises(SyncRefusedError):
            format_batches(
                [PublishedBatch(("id",), tuple((value,) for value in values))],
                {"id": "external_id"},
                ("id",),
                DESCRIPTOR,
                SyncLimits(),
            )


def test_request_byte_boundary_with_a_short_valid_key() -> None:
    columns = {"id": "external_id", "value": "text"}
    envelope = b'{"external_id":"key","text":""}'
    for size in (32768, 32769):
        batch = PublishedBatch(
            tuple(columns), (("key", "x" * (size - len(envelope) - 3)),)
        )
        if size == 32768:
            plan = format_batches([batch], columns, ("id",), DESCRIPTOR, SyncLimits())
            assert plan.bytes == len(plan.records[0].body) + 3 == size
        else:
            with pytest.raises(SyncRefusedError, match=r"sync\.limit_exceeded"):
                format_batches([batch], columns, ("id",), DESCRIPTOR, SyncLimits())


def snapshot(value: Harness) -> dict[str, bytes]:
    live = value.root / value.definition.name
    return {
        str(p.relative_to(live)): p.read_bytes() for p in live.rglob("*") if p.is_file()
    }


def test_fresh_preview_is_exact_without_live_state_or_sends(harness: Harness) -> None:
    harness.invoke("preview")
    report = harness.session().preview(harness.warehouse, harness.facts())
    assert (report.rows, report.requests, report.callback_sizes) == (4, 4, (2, 2))
    assert report.local_rows == () and report.bytes > 0
    assert not (harness.root / harness.definition.name).exists()
    assert not harness.receiver.requests and not harness.results()


def test_preview_rows_require_caller_and_sync_grants(harness: Harness) -> None:
    with pytest.raises(SyncRefusedError):
        harness.session().preview(
            harness.warehouse, harness.facts(), local=True, preview_rows=1
        )
    harness.invoke("preview")
    with pytest.raises(SyncRefusedError, match=r"sync\.preview_local_only"):
        harness.session().preview(harness.warehouse, harness.facts(), preview_rows=1)
    report = harness.session().preview(
        harness.warehouse, harness.facts(), local=True, preview_rows=1
    )
    assert len(report.local_rows) == 1 and b"1.2345" in report.local_rows[0]
    assert "local_rows" not in asdict(report)
    assert "1.2345" not in repr(report)
    assert not harness.receiver.requests


def test_preview_history_does_not_replace_or_block_first_delivery(
    harness: Harness,
) -> None:
    for _ in range(2):
        harness.invoke("preview")
        harness.session().preview(harness.warehouse, harness.facts())
        invocation = harness.control.invocation_run_id
        harness.jobs.execute(
            "update run set status='passed',finished_at=now() where id=%s",
            (invocation,),
        )
    assert not (harness.root / harness.definition.name).exists()
    harness.invoke("run")
    result = harness.session().run(harness.warehouse, harness.facts())
    assert result.rows == len(harness.receiver.effects) == 4


def test_retained_preview_binds_failed_run_without_mutating_live_state(
    harness: Harness,
) -> None:
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    before = snapshot(harness)
    sent = len(harness.receiver.requests)
    warehouse = harness.warehouse
    newer = str(uuid4())
    if isinstance(warehouse, DuckdbWarehouse):
        target = warehouse.marts / newer
        target.mkdir()
        with duckdb.connect() as native:
            copy_to_parquet(
                native,
                "select order_id,9.9999::decimal(18,4) amount "
                "from read_parquet($source)",
                target / "fct_orders.parquet",
                {
                    "source": str(
                        warehouse.marts / harness.source.run_id / "fct_orders.parquet"
                    )
                },
            )
    else:
        with psycopg.connect(warehouse.url) as owner:
            owner.execute(SQL("create schema {}").format(Identifier(run_schema(newer))))
            owner.execute(
                SQL(
                    "create table {} as select "
                    "order_id,9.9999::decimal(18,4) amount from {}"
                ).format(Identifier(run_schema(newer), "fct_orders"), harness.orders)
            )
    warehouse.publish(
        newer,
        export_models=(harness.source.model_id,),
        manifest=json.loads(harness.source.evidence)["manifest"],
    )
    assert warehouse.current_run() == newer
    harness.invoke("preview", failed)
    report = harness.session().preview(
        harness.warehouse, harness.facts(), failed=failed, local=True, preview_rows=4
    )
    assert (report.rows, report.requests) == (4, 4)
    assert len(report.local_rows) == 4
    assert all(
        b"1.2345" in body and b"9.9999" not in body for body in report.local_rows
    )
    assert snapshot(harness) == before
    assert len(harness.receiver.requests) == sent


def test_normalized_file_splits_determine_actual_callback_counts(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NORMALIZE__DATA_WRITER__FILE_MAX_ITEMS", "1")
    harness.invoke("preview")
    report = harness.session().preview(harness.warehouse, harness.facts())
    assert report.callback_requests == 1 and report.callback_sizes == (1, 1, 1, 1)
    assert report.reserve == 4
    assert not harness.receiver.requests


def footprint(value: Harness) -> tuple[int, int]:
    paths = list(value.root.rglob("*"))
    return len(paths), sum(p.stat().st_size for p in paths if p.is_file())


def test_previews_remove_all_disposable_copies(harness: Harness) -> None:
    harness.invoke("preview")
    before = footprint(harness)
    for _ in range(3):
        harness.session().preview(harness.warehouse, harness.facts())
        assert footprint(harness) == before
    harness.invoke("run")
    harness.receiver.mode = "partial"
    with pytest.raises(SyncRefusedError):
        harness.session().run(harness.warehouse, harness.facts())
    failed = harness.fail()
    harness.invoke("preview", failed)
    before = footprint(harness)
    harness.session().preview(harness.warehouse, harness.facts(), failed=failed)
    assert footprint(harness) == before
    original = harness.definition
    harness.control.definition = replace(
        original, columns={"order_id": "external_id", "amount": "changed"}
    )
    with pytest.raises(SyncRefusedError, match=r"sync\.definition_changed"):
        harness.session().preview(harness.warehouse, harness.facts(), failed=failed)
    assert footprint(harness) == before
    harness.control.definition = original
    harness.control.definition_digest = "c" * 64
    with pytest.raises(SyncRefusedError):
        harness.session().preview(harness.warehouse, harness.facts(), failed=failed)
    assert footprint(harness) == before


def test_storage_checks_the_whole_root_but_scopes_caps_and_uses_fixed_identity(
    tmp_path: Path,
) -> None:
    import os

    from metrics_book_runner.sync_preview import storage_size

    root = tmp_path / "private"
    root.mkdir(mode=0o700)
    (root / "orders").mkdir(mode=0o700)
    sibling = root / "other_sync"
    sibling.mkdir(mode=0o700)
    path = sibling / "payload"
    path.write_bytes(b"synthetic")
    path.chmod(0o600)
    ownership = dict(owner_uid=os.getuid(), owner_gid=os.getgid())
    assert storage_size(root, name="orders", **ownership) == 0
    if os.getuid() == os.getgid() == 1003:
        assert storage_size(root, name="orders") == 0
    else:
        with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure"):
            storage_size(root, name="orders")
    path.chmod(0o644)
    with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure") as caught:
        storage_size(root, name="orders", **ownership)
    assert caught.value.field == "state.mode" and caught.value.value == "0o644"


@pytest.mark.parametrize("name", ["other_sync", "orders", "orders.preview.old"])
@pytest.mark.parametrize("phase", ["entry", "directory"])
def test_vanished_entries_refuse_only_inside_the_selected_scope(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, phase: str
) -> None:
    from metrics_book_runner.sync_preview import storage_size

    root = tmp_path / "private"
    root.mkdir(mode=0o700)
    directory = root / name
    directory.mkdir(mode=0o700)
    (directory / "gone").touch(mode=0o600)
    scan = os.scandir
    ownership = dict(owner_uid=os.getuid(), owner_gid=os.getgid())

    def racing_scan(path: Path) -> AbstractContextManager[Iterator[os.DirEntry[str]]]:
        if phase == "directory" and Path(path) == directory:
            (directory / "gone").unlink()
            directory.rmdir()
        with scan(path) as entries:
            snapshot = list(entries)
        if phase == "entry" and Path(path) == directory:
            (directory / "gone").unlink()
        return nullcontext(iter(snapshot))

    monkeypatch.setattr(os, "scandir", racing_scan)
    if name == "other_sync":
        assert storage_size(root, name="orders", **ownership) == 0
    else:
        with pytest.raises(SyncRefusedError, match=r"sync\.state_insecure") as caught:
            storage_size(root, name="orders", **ownership)
        assert caught.value.field == "state.errno" and caught.value.value == 2
