"""The sync's masks equal the API's, value for value, on one shared vector file."""

import json
import time
from collections.abc import Iterator
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book_runner.sync_control import SyncControl
from metrics_book_runner.sync_masking import (
    ColumnMask,
    mask_batches,
    mask_value,
    masking_key,
    parse_masks,
)
from metrics_book_runner.sync_preview import SyncRefusedError, _scalar
from metrics_book_runner.warehouses.export import PublishedBatch

ADAPTER = AdapterDescriptor(
    name="test_contacts",
    revision="a" * 40,
    method="PUT",
    path="/contacts/{key}",
    auth_header="Authorization",
    scalar_encodings=(
        ("text", "utf8"),
        ("integer", "decimal_string"),
        ("decimal", "decimal_string"),
        ("boolean", "json_boolean"),
        ("date", "iso_date"),
        ("timestamp", "rfc3339_offset"),
    ),
    replay="idempotent",
    acknowledgement="all_rows_or_raise",
)

VECTORS = json.loads(
    (Path(__file__).parents[2] / "tests/fixtures/sync_masking_vectors.json").read_text(
        encoding="utf-8"
    )
)


def typed(cell: Any, kind: str) -> object:
    """The scalar the warehouse reader yields for the API's written cell."""
    if cell is None or kind in ("text", "boolean"):
        return cell
    if kind == "number":
        return Decimal(cell) if "." in cell else int(cell)
    if kind == "date":
        return date.fromisoformat(cell)
    return datetime.fromisoformat(cell)


def test_key_is_hkdf_of_the_sync_secret_with_the_sync_label() -> None:
    assert VECTORS["label"] == "metrics-book sync masking"
    assert masking_key(VECTORS["secret"]).hex() == VECTORS["key_hex"]


@pytest.fixture
def ahead_of_utc(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """A local zone ahead of UTC: a naive timestamp read in local time would
    land on another calendar day, so a vector catches it on any host,
    a UTC container included."""
    monkeypatch.setenv("TZ", "Pacific/Kiritimati")
    time.tzset()
    yield
    monkeypatch.undo()
    time.tzset()


@pytest.mark.usefixtures("ahead_of_utc")
@pytest.mark.parametrize(
    "vector",
    VECTORS["vectors"],
    ids=lambda v: f"{v['mask']}-{v['round_step']}-{v['type']}-{v['cell']!r}",
)
def test_every_mask_matches_the_api(vector: dict[str, Any]) -> None:
    key = bytes.fromhex(VECTORS["key_hex"])
    column = ColumnMask(vector["mask"], vector["round_step"])
    value = typed(vector["cell"], vector["type"])
    assert mask_value(value, column, key) == vector["expected"]
    # What the formatter sends: the masked scalar, encoded as every scalar is.
    batch = PublishedBatch(("c",), ((value,),))
    (masked,) = mask_batches([batch], {"c": column}, key)
    assert _scalar(masked.rows[0][0], ADAPTER) == vector["expected"]


def test_every_mask_and_type_is_covered() -> None:
    covered = {(v["mask"], v["type"]) for v in VECTORS["vectors"]}
    masks = {"sha256", "sha256_number", "round", "null", "constant", "last4", "year"}
    kinds = {"text", "number", "date", "datetime", "boolean"}
    assert covered == {(mask, kind) for mask in masks for kind in kinds}


@pytest.mark.parametrize("secret", [None, "", "short"])
def test_keyed_mask_without_a_key_refuses(secret: str | None) -> None:
    with pytest.raises(SyncRefusedError) as error:
        masking_key(secret)
    assert error.value.code == "sync.masking_key_missing"
    assert "mb secrets set SYNC_MASKING_KEY" in str(error.value.suggestion)
    with pytest.raises(SyncRefusedError):
        mask_value("alice@example.com", ColumnMask("sha256"), None)


@pytest.mark.parametrize(
    "masks",
    [
        [],
        {"other": {"mask": "null"}},
        {"email": {"mask": "deny"}},
        {"email": {"mask": "round"}},
        {"email": {"mask": "round", "round_step": 0}},
        {"email": {"mask": "null", "round_step": 5}},
        {"email": {"mask": "null", "extra": 1}},
    ],
)
def test_a_grant_mask_the_sender_cannot_apply_refuses(masks: object) -> None:
    with pytest.raises(SyncRefusedError) as error:
        parse_masks(masks, ("email",))
    assert error.value.code == "sync.invalid"


@pytest.mark.parametrize("mask", ["sha256", "null", "constant", "last4"])
def test_a_grant_masking_the_primary_key_refuses_before_any_row(mask: str) -> None:
    """The destination upserts on the key: a masked key merges the wrong rows."""
    columns, key = ("customer_id", "email"), ("customer_id",)
    with pytest.raises(SyncRefusedError) as error:
        parse_masks({"customer_id": {"mask": mask}}, columns, key)
    assert (error.value.code, error.value.field, error.value.value) == (
        "sync.key_masked",
        "grant.masks",
        "customer_id",
    )
    # The same mask on another column is sent masked, the key in the clear.
    assert set(parse_masks({"email": {"mask": mask}}, columns, key)) == {"email"}


class _Consumer:
    """The consumer connection, answering sync_refusal for one request."""

    def __init__(self, refusal: object) -> None:
        self.refusal = refusal
        self.asked: list[tuple[str, tuple[object, ...]]] = []

    def execute(self, sql: str, arguments: tuple[object, ...]) -> "_Consumer":
        self.asked.append((sql, arguments))
        return self

    def fetchone(self) -> tuple[object]:
        return (self.refusal,)


@pytest.mark.parametrize(
    "refusal",
    [
        {"code": "sync.unmask_refused", "field": "syncs.c.unmask", "value": "pii"},
        {"code": "sync.field_denied", "field": "syncs.c.columns.e", "value": "x"},
        {"code": "sync.key_masked", "field": "syncs.c.primary_key.id", "value": "y"},
    ],
)
def test_the_apis_tag_refusal_reaches_the_run_with_a_suggestion(
    refusal: dict[str, str],
) -> None:
    control = object.__new__(SyncControl)
    control.consumer = _Consumer(refusal)  # type: ignore[assignment]
    with pytest.raises(SyncRefusedError) as error:
        control._raise_refusal("request-id")
    assert (error.value.code, error.value.field, error.value.value) == (
        refusal["code"],
        refusal["field"],
        refusal["value"],
    )
    assert error.value.suggestion
    assert control.consumer.asked == [  # type: ignore[attr-defined]
        ("select public.sync_refusal(%s)", ("request-id",))
    ]


@pytest.mark.parametrize("refusal", [None, {"code": "sync.unavailable"}, "text"])
def test_no_tag_refusal_leaves_the_poll_running(refusal: object) -> None:
    control = object.__new__(SyncControl)
    control.consumer = _Consumer(refusal)  # type: ignore[assignment]
    control._raise_refusal("request-id")


@pytest.mark.parametrize(
    ("field", "rule"),
    [
        ("syncs.c.columns.phone", "did not record this column"),
        ("source_run_id", "has no policy tag lineage record"),
    ],
)
def test_an_unrecorded_source_refusal_names_the_lineage_record_and_the_chain(
    field: str, rule: str
) -> None:
    """Round 6 general L3: a sync.snapshot_unavailable the API recorded for
    the source run's lineage record gets its own rule, and a suggestion that
    names the lineage record and the next chain run."""
    refusal = {"code": "sync.snapshot_unavailable", "field": field, "value": "r1"}
    control = object.__new__(SyncControl)
    control.consumer = _Consumer(refusal)  # type: ignore[assignment]
    with pytest.raises(SyncRefusedError) as error:
        control._raise_refusal("request-id")
    assert (error.value.field, error.value.value) == (field, "r1")
    assert rule in str(error.value.rule)
    assert "lineage" in str(error.value.suggestion)
    assert "mb run chain" in str(error.value.suggestion)
