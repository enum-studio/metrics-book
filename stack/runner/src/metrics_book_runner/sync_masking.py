"""Column masks a sync applies to every row before it is formatted or sent.

Spec decision 5 of docs/specs/2026-11-28-column-policy-tags-and-masking.md:
a sync sends a tagged field in the clear only when it declares the tag under
`unmask` and Cerbos lets its account unmask it. Every other tagged column is
masked here, by the mask the API recorded on the single-use grant. Jobs never
chooses a mask; it reads the grant the API committed.

Each mask gives what `maskCell` in apps/api/src/services/masking.ts gives for
the same value, in type and format. One vector file,
`stack/tests/fixtures/sync_masking_vectors.json`, proves it for both sides.

The keyed masks (`sha256`, `sha256_number`) use the sync's own secret,
`SYNC_MASKING_KEY`, through HKDF-SHA256 with the label
`"metrics-book sync masking"`. Jobs never holds AUTH_SECRET. A sync's hashes
are stable across the syncs of one deployment while that secret is, and differ
from the hashes the API's query answers show.
"""

import hashlib
import hmac
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Final

import regex  # type: ignore[import-untyped]  # regex ships no type stubs

from metrics_book_runner.context import MASKING_KEY_VARIABLE as KEY_VARIABLE
from metrics_book_runner.sync_preview import SyncRefusedError
from metrics_book_runner.warehouses.export import PublishedBatch, Scalar

LABEL: Final = b"metrics-book sync masking"
# Shorter than this is a typed word, not a key nobody can guess.
MINIMUM_KEY_CHARACTERS: Final = 32
SHA256_NUMBER_MAX: Final = 999_999_999_999_999
KEYED: Final = frozenset({"sha256", "sha256_number"})
MASKS: Final = frozenset(
    {"sha256", "sha256_number", "round", "null", "constant", "last4", "year"}
)

Encoded = str | bool | None


@dataclass(frozen=True)
class ColumnMask:
    """What the grant says to send for one column: a mask, never `deny`."""

    mask: str
    round_step: int | None = None

    def __post_init__(self) -> None:
        if self.mask not in MASKS or (
            (self.mask == "round")
            != (type(self.round_step) is int and self.round_step > 0)
        ):
            raise SyncRefusedError("sync.invalid", field="grant.masks", value=self.mask)


def parse_masks(
    value: object, columns: Sequence[str], primary_key: Sequence[str] = ()
) -> dict[str, ColumnMask]:
    """The grant's `masks` as the API wrote it: column to mask. A column it
    does not name is sent in the clear. Anything else refuses, and so does a
    masked primary key column: the destination upserts on it, so a masked key
    would merge the wrong rows (the API and mb check refuse it first)."""
    if not isinstance(value, Mapping) or not set(value) <= set(columns):
        raise SyncRefusedError("sync.invalid", field="grant.masks", value="shape")
    for column in primary_key:
        if column in value:
            raise SyncRefusedError("sync.key_masked", field="grant.masks", value=column)
    masks: dict[str, ColumnMask] = {}
    for column, spec in value.items():
        if not isinstance(spec, Mapping) or not set(spec) <= {"mask", "round_step"}:
            raise SyncRefusedError("sync.invalid", field="grant.masks", value=column)
        masks[column] = ColumnMask(str(spec.get("mask")), spec.get("round_step"))
    return masks


def masking_key(secret: str | None) -> bytes:
    """HKDF-SHA256 (RFC 5869) over the sync's secret, no salt, 32 bytes.

    A missing or short secret refuses before any row is read.
    """
    if secret is None or len(secret) < MINIMUM_KEY_CHARACTERS:
        raise SyncRefusedError(
            "sync.masking_key_missing",
            field=KEY_VARIABLE,
            value="missing" if not secret else "short",
            rule="A keyed mask in a sync needs its own masking key of at least "
            f"{MINIMUM_KEY_CHARACTERS} characters",
            suggestion=f"Ask a person to run `mb secrets set {KEY_VARIABLE}` "
            "or `mb secrets provision`, then rerun the sync.",
        )
    # An empty salt is HashLen zero bytes, which HMAC pads to the same key.
    prk = hmac.new(b"", secret.encode("utf-8"), hashlib.sha256).digest()
    return hmac.new(prk, LABEL + b"\x01", hashlib.sha256).digest()


def _canonical_decimal(text: str) -> str:
    """As canonicalValue reads a number: no sign for zero, no leading zeros,
    no trailing fractional zeros."""
    whole, _, fraction = text.lstrip("+-").partition(".")
    whole = whole.lstrip("0") or "0"
    fraction = fraction.rstrip("0")
    digits = f"{whole}.{fraction}" if fraction else whole
    negative = text.startswith("-") and any(c in "123456789" for c in digits)
    return f"-{digits}" if negative else digits


def _utc(value: datetime) -> datetime:
    """A timestamp's UTC instant. One without an offset is read as UTC, as
    the API's canonicalValue reads it, never as the container's local time."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _instant(value: datetime) -> str:
    """A timestamp as its UTC instant, no trailing fractional zeros."""
    at = _utc(value)
    fraction = f"{at.microsecond:06d}".rstrip("0")
    return at.strftime("%Y-%m-%dT%H:%M:%S") + (f".{fraction}" if fraction else "") + "Z"


def _number(value: object) -> str | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return str(value)
    if isinstance(value, Decimal) and value.is_finite():
        return format(value, "f")
    return None


def canonical(value: object) -> str:
    """The string the HMAC reads, as canonicalValue writes it in the API."""
    if isinstance(value, bool):
        return "true" if value else "false"
    number = _number(value)
    if number is not None:
        return _canonical_decimal(number)
    if isinstance(value, datetime):
        return _instant(value)
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, str):
        return value
    raise SyncRefusedError(
        "sync.contract", field="selection.scalar_type", value=type(value).__name__
    )


def _written(value: object) -> str:
    """The value as the sync would send it, which `last4` reads."""
    if isinstance(value, bool):
        return "true" if value else "false"
    number = _number(value)
    if number is not None:
        return number
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


def floor_to_step(text: str, step: int) -> str:
    """Floors a plain decimal to a whole step, keeping its scale (floorToStep)."""
    negative = text.startswith("-")
    whole, dot, fraction = text.lstrip("+-").partition(".")
    scale = 10 ** len(fraction)
    magnitude = int(f"{whole or '0'}{fraction}")
    scaled = -magnitude if negative else magnitude
    unit = step * scale
    floored = (scaled // unit) * unit
    digits = str(abs(floored)).rjust(len(fraction) + 1, "0")
    kept = digits[: len(digits) - len(fraction)]
    written = f"{kept}.{digits[len(digits) - len(fraction) :]}" if dot else kept
    return f"-{written}" if floored < 0 else written


def mask_value(value: object, column: ColumnMask, key: bytes | None) -> Encoded:
    """The masked, encoded value of one cell. Null stays null under every mask;
    a value a mask cannot read becomes null, never the value itself."""
    if value is None:
        return None
    mask = column.mask
    if mask in KEYED:
        if key is None or len(key) < 32:
            raise SyncRefusedError("sync.masking_key_missing", field=KEY_VARIABLE)
        message = canonical(value).encode("utf-8")
        digest = hmac.new(key, message, hashlib.sha256).digest()
        if mask == "sha256":
            return "h_" + digest[:8].hex()
        return str(int.from_bytes(digest[:8], "big") % SHA256_NUMBER_MAX + 1)
    if mask == "round":
        number = _number(value)
        if number is None or column.round_step is None:
            return None
        return floor_to_step(number, column.round_step)
    if mask == "null":
        return None
    if mask == "constant":
        return "(masked)"
    if mask == "last4":
        characters = regex.findall(r"\X", _written(value))
        return "…" + "".join(characters[-4:]) if len(characters) > 4 else "…"
    if mask == "year":
        if isinstance(value, datetime):
            return str(_utc(value).year)
        if isinstance(value, date):
            return str(value.year)
        return None
    raise SyncRefusedError("sync.invalid", field="grant.masks", value=mask)


def masked_scalar(value: object, column: ColumnMask, key: bytes | None) -> Scalar:
    """The masked value as the scalar the formatter encodes: `sha256_number`
    and `year` an integer, `round` the column's number type with its scale,
    and the others text or null. Encoded, it is exactly `mask_value`."""
    masked = mask_value(value, column, key)
    if masked is None or isinstance(masked, bool):
        return masked
    if column.mask in ("sha256_number", "year"):
        return int(masked)
    if column.mask == "round":
        return int(masked) if isinstance(value, int) else Decimal(masked)
    return masked


def mask_batches(
    batches: Iterable[PublishedBatch],
    masks: Mapping[str, ColumnMask],
    key: bytes | None,
) -> Iterator[PublishedBatch]:
    """Every batch with each masked column's values replaced, before any row
    is formatted, stored by dlt or sent. A column without a mask is unchanged."""
    for batch in batches:
        if not masks:
            yield batch
            continue
        plan = [masks.get(column) for column in batch.columns]
        yield PublishedBatch(
            batch.columns,
            tuple(
                tuple(
                    value if mask is None else masked_scalar(value, mask, key)
                    for value, mask in zip(row, plan, strict=False)
                )
                for row in batch.rows
            ),
        )
