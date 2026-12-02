"""Committed single-use grants and insert-only results, never row payloads."""

import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal
from uuid import uuid4

import psycopg

from metrics_book.output import codes
from metrics_book.project.syncs import SyncDefinition
from metrics_book_runner.records import Connection
from metrics_book_runner.sync_masking import (
    KEYED,
    ColumnMask,
    masking_key,
    parse_masks,
)
from metrics_book_runner.sync_preview import SyncRefusedError
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.export import PublishedInput, ReadLease, busy_origin

Operation = Literal["read", "preview", "send", "discard"]
# The API's recorded refusals jobs reads back through sync_refusal (0093).
TAG_REFUSALS = frozenset(
    {
        codes.SYNC_UNMASK_REFUSED,
        codes.SYNC_FIELD_DENIED,
        codes.SYNC_KEY_MASKED,
        codes.POLICY_TAGS_LINEAGE_UNTAGGED,
        # A column the source run's lineage step did not record (0098).
        codes.SYNC_SNAPSHOT_UNAVAILABLE,
    }
)


# The rule and suggestion of a sync.snapshot_unavailable the API recorded for
# the source run's lineage record (0098, round 6 general L3): its field names
# an unrecorded column, or `source_run_id` when the run has no record.
UNRECORDED_COLUMN = (
    "The source run's policy_tag_lineage step did not record this column, so "
    "the tags it declares are unknown and it is never sent.",
    "Run the chain (mb run chain) so the next run's policy tag lineage record "
    "lists the column, then sync from that run.",
)
UNRECORDED_RUN = (
    "The source run has no policy tag lineage record, so the tags and flags of "
    "its columns are unknown in a project that declares a policy tag.",
    "Run the chain (mb run chain) so the next run's policy_tag_lineage step "
    "records it before publish, then sync from that run.",
)


def _snapshot_refusal(code: object, field: object) -> tuple[str | None, str | None]:
    if code != codes.SYNC_SNAPSHOT_UNAVAILABLE or not isinstance(field, str):
        return None, None
    if field == "source_run_id":
        return UNRECORDED_RUN
    if field.startswith("syncs.") and ".columns." in field:
        return UNRECORDED_COLUMN
    return None, None


@dataclass(frozen=True)
class RunFact:
    run_id: str
    status: str
    load_ids: tuple[str, ...] = ()
    result_failed: bool = False
    mode: str = "run"
    failed_run_id: str | None = None
    attempted_requests: int | None = None
    started_at: float = 0
    outcome: str | None = None


def delivery_facts(facts: Sequence[RunFact]) -> list[RunFact]:
    ordered = sorted(facts, key=lambda fact: fact.started_at)
    passed = [
        i
        for i, fact in enumerate(ordered)
        if fact.status == "passed" and fact.mode in {"run", "resume"}
    ]
    if not passed:
        return ordered
    latest = ordered[passed[-1]]
    return [
        fact
        for i, fact in enumerate(ordered)
        if i >= passed[-1] or fact.run_id == latest.run_id
    ]


def possible_ambiguity(facts: Sequence[RunFact], pending: bool) -> bool:
    relevant = delivery_facts(facts)
    unresolved = [
        fact
        for fact in relevant
        if fact.status in {"failed", "running"} and fact.mode in {"run", "resume"}
    ]
    overriding = {
        fact.run_id
        for fact in unresolved
        if fact.attempted_requests != 0
        and (
            fact.outcome in {"ambiguous", "failed"}
            or fact.result_failed
            or (
                fact.outcome is None
                and fact.attempted_requests is not None
                and fact.attempted_requests > 0
            )
        )
    }
    zero_sends = (
        {fact.run_id for fact in unresolved if fact.attempted_requests == 0}
        - {
            fact.run_id
            for fact in unresolved
            if fact.attempted_requests is not None and fact.attempted_requests > 0
        }
        - overriding
    )
    refused = {f.run_id for f in unresolved if f.outcome == "refused"} - overriding
    return any(
        fact.run_id not in zero_sends | refused and (pending or fact.result_failed)
        for fact in unresolved
    ) or (pending and not relevant)


def require_packages(facts: Sequence[RunFact], ids: set[str]) -> set[str]:
    discarded = {
        f.failed_run_id for f in facts if f.status == "passed" and f.mode == "discard"
    }
    resolved = {i for f in facts if f.run_id in discarded for i in f.load_ids}
    missing = {
        load_id
        for fact in delivery_facts(facts)
        if fact.status in {"failed", "running", "passed"}
        and fact.mode in {"run", "resume"}
        for load_id in set(fact.load_ids) - ids - resolved
    }
    if missing:
        raise SyncRefusedError("sync.state_lost", value=len(missing))
    return resolved


def _refusal(error: psycopg.Error) -> SyncRefusedError:
    constraint = error.diag.constraint_name
    code = "sync.unavailable"
    if error.sqlstate == "55P03":
        code = "sync.busy"
    elif constraint in {
        "sync_selection_bounds_check",
        "sync_quota_reservation_check",
        "sync_quota_consumption_check",
    }:
        code = "sync.quota_exceeded"
    elif (
        error.sqlstate == "23502"
        or (error.sqlstate is not None and error.sqlstate.startswith("22"))
        or constraint
        in {
            "sync_request_metadata_check",
            "sync_grant_scope_check",
            "sync_grant_limits_check",
            "sync_grant_expiry_check",
            "sync_verification_binding_check",
            "sync_verification_expiry_check",
            "sync_result_bounds_check",
        }
    ):
        code = "sync.invalid"
    elif error.sqlstate is None or error.sqlstate.startswith("08"):
        code = "sync.uncertain"
    return SyncRefusedError(
        code,
        value=error.sqlstate,
        field="authorization." + busy_origin(error)
        if error.sqlstate == "55P03"
        else None,
    )


@dataclass
class SyncControl:
    consumer: Connection = field(repr=False)
    writer: Connection = field(repr=False)
    definition: SyncDefinition
    source: PublishedInput
    invocation_run_id: str
    definition_digest: str
    fields: tuple[str, ...]
    # SYNC_MASKING_KEY, taken from the environment; used only for keyed masks.
    masking_secret: str | None = field(default=None, repr=False)
    _ordinal: int = 0
    _next_admission: float = 0
    # The masks of the latest read or preview grant, and their HMAC key.
    masks: dict[str, ColumnMask] = field(default_factory=dict, init=False)
    masking_key: bytes | None = field(default=None, init=False, repr=False)

    def __post_init__(self) -> None:
        if (
            self.source.model_id != self.definition.model
            or self.source.columns != tuple(self.definition.columns)
            or self.source.primary_key != self.definition.primary_key
            or self.fields != self.source.columns
        ):
            raise SyncRefusedError(
                "sync.definition_changed", value="source binding mismatch"
            )
        if not self.consumer.autocommit or not self.writer.autocommit:
            raise SyncRefusedError(
                "sync.transaction",
                value=(
                    f"consumer={self.consumer.autocommit}; "
                    f"writer={self.writer.autocommit}"
                ),
            )
        # Neither database operation is allowed to outlive its handoff budget.
        self.consumer.execute("set statement_timeout='1500ms'")
        self.writer.execute("set statement_timeout='1000ms'")
        self._next_admission = time.monotonic() + 0.25

    def authorize(
        self,
        operation: Operation,
        rows: int = 0,
        size: int = 0,
        requests: int = 0,
        callback_requests: int = 0,
    ) -> ReadLease:
        time.sleep(max(0, self._next_admission - time.monotonic()))
        request = str(uuid4())
        started = time.monotonic()
        try:
            self.consumer.execute(
                "select public.sync_admit(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (
                    self.definition.name,
                    self.source.run_id,
                    self.invocation_run_id,
                    self.definition_digest,
                    self._ordinal,
                    operation,
                    rows,
                    size,
                    requests,
                    callback_requests,
                    request,
                ),
            )
            self._ordinal += 1
            self._next_admission = time.monotonic() + 0.25
            while time.monotonic() < started + 2:
                try:
                    lease = ReadLease.poll(
                        self.consumer,
                        request,
                        self.source,
                        self.fields,
                        principal=self.definition.principal,
                        origin=self.definition.destination.origin,
                        database_error=_refusal,
                        admission_deadline=started + 2,
                        binding_error=SyncRefusedError(
                            "sync.definition_changed", value="grant binding mismatch"
                        ),
                    )
                    if time.monotonic() < started + 2:
                        if operation in ("read", "preview"):
                            self._take_masks(lease)
                        return lease
                    break
                except WarehouseError:
                    # No usable decision yet; the admission's original deadline stands.
                    self._raise_refusal(request)
                    time.sleep(0.025)
        except psycopg.Error as error:
            raise _refusal(error) from None
        raise SyncRefusedError(
            "sync.unavailable",
            field="authorization.poll_seconds",
            value=round(time.monotonic() - started, 3),
        )

    def _raise_refusal(self, request: str) -> None:
        """Report the API's policy tag refusal of this request with its code,
        the field and tag it names, and the code's suggestion, instead of a
        bare sync.unavailable after the poll window."""
        row = self.consumer.execute(
            "select public.sync_refusal(%s)", (request,)
        ).fetchone()
        refusal = row[0] if row else None
        if not isinstance(refusal, dict) or refusal.get("code") not in TAG_REFUSALS:
            return
        field, value = refusal.get("field"), refusal.get("value")
        rule, suggestion = _snapshot_refusal(refusal["code"], field)
        raise SyncRefusedError(
            str(refusal["code"]),
            field=field if isinstance(field, str) else None,
            value=value if isinstance(value, str) else None,
            rule=rule,
            suggestion=suggestion,
        )

    def _take_masks(self, lease: ReadLease) -> None:
        """Keep the grant's masks; a keyed mask without its key refuses here,
        before the lease is consumed or any row is read."""
        masks = parse_masks(lease.masks, self.fields, self.definition.primary_key)
        key = None
        if any(mask.mask in KEYED for mask in masks.values()):
            key = masking_key(self.masking_secret)
        self.masks, self.masking_key = masks, key

    def lease(self, operation: Literal["read", "preview"]) -> ReadLease:
        limits = self.definition.limits
        return self.authorize(
            operation,
            limits.max_rows,
            limits.max_bytes,
            limits.max_requests - limits.retry_requests,
            0,
        )

    def consume(self, grant: ReadLease) -> None:
        try:
            grant.start(self.source, self.definition.limits.preflight_seconds)
        except WarehouseError:
            raise SyncRefusedError(
                "sync.unavailable", value="read lease refused"
            ) from None

    def result(
        self,
        grant: ReadLease,
        outcome: str,
        rows: int,
        size: int,
        elapsed_ms: int,
    ) -> None:
        try:
            self.writer.execute(
                "select public.sync_result(%s,%s,%s,%s,%s)",
                (grant.grant_id, outcome, rows, size, elapsed_ms),
            )
        except psycopg.Error as error:
            raise SyncRefusedError(
                "sync.result_failed", field="result.sqlstate", value=error.sqlstate
            ) from None
