"""Values dlt's simplejson path cannot write, made plain before dlt writes them.

dlt writes every extracted record as JSON. orjson, which the core leaves out
(docs/decisions/dependencies.md), wrote a UUID as text, NaN and the infinities
as null, a date, UUID or Enum key as text and a dataclass without its private
fields, and refused a whole number past 64 bits. simplejson fails on the first
three, loads the private fields and lets the number through for the warehouse
to round. The load child adds this step to each resource it loads, so a raw
table holds what it always held.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import math
from collections.abc import Mapping
from dataclasses import fields, is_dataclass
from datetime import date, datetime, time
from decimal import Decimal
from enum import Enum
from typing import Any, ClassVar, Final
from uuid import UUID

from dlt.common.libs import is_pydantic_model
from dlt.extract import DltSource
from dlt.extract.extractors import ImportFileMeta, with_file_import
from dlt.extract.hints import HintsMeta
from dlt.extract.items_transform import ItemTransform

MIN_INTEGER: Final = -(2**63)
MAX_INTEGER: Final = 2**64 - 1
# dlt's simplejson path writes these as orjson did, so most values stop here.
LEAVES: Final = frozenset({str, bool, type(None), datetime, date, time, Decimal, bytes})
TEXT: Final = frozenset({str})


def plain(value: Any) -> Any:
    """The value with everything in it that JSON cannot hold replaced. The same
    object when there is nothing to replace: a source may keep and reuse its rows."""
    if type(value) in LEAVES:
        return value
    if isinstance(value, int):
        if MIN_INTEGER <= value <= MAX_INTEGER:
            return value
        raise ValueError(
            "a whole number outside 64 bits, which the warehouse would round; "
            "yield it as text or as a Decimal"
        )
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, dict):
        return plain_mapping(value)
    if hasattr(type(value), "_asdict"):  # a named tuple, which dlt writes as an object
        return plain_object(value, value._asdict())
    if isinstance(value, list | tuple):
        items = [plain(item) for item in value]
        if all(new is old for new, old in zip(items, value, strict=True)):
            return value
        return tuple(items) if isinstance(value, tuple) else items
    if is_dataclass(value) and not isinstance(value, type):
        names = [field.name for field in fields(value)]
        public = {name: getattr(value, name) for name in names if name[0] != "_"}
        record = plain_mapping(public)
        return value if record is public and len(public) == len(names) else record
    if is_pydantic_model(value):
        return plain_object(value, value.model_dump(by_alias=True))
    return value


def plain_object(value: Any, record: dict[str, Any]) -> Any:
    """The object itself, or its record where a value in it was replaced."""
    replaced = plain_mapping(record)
    return value if replaced is record else replaced


def plain_mapping(record: dict[Any, Any]) -> Mapping[Any, Any]:
    changes = {
        key: new
        for key, old in record.items()
        if type(old) not in LEAVES and (new := plain(old)) is not old
    }
    if changes:
        record = {**record, **changes}
    if not TEXT.issuperset(map(type, record)):
        keys = [plain_key(key) for key in record]
        if any(new is not old for new, old in zip(keys, record, strict=True)):
            record = dict(zip(keys, record.values(), strict=True))
    return record


def plain_key(key: Any) -> Any:
    if isinstance(key, Enum):
        key = key.value
    if isinstance(key, date | time):
        return key.isoformat()
    if isinstance(key, UUID):
        return str(key)
    if isinstance(key, float) and not math.isfinite(key):
        return None  # JSON's null, as a key
    return key


def holds_floats(kind: Any) -> bool:
    import pyarrow as pa  # type: ignore[import-untyped]

    return pa.types.is_floating(kind) or any(
        holds_floats(kind.field(index).type) for index in range(kind.num_fields)
    )


def plain_table(table: Any) -> Any:
    """An Arrow table or record batch without NaN and infinities; the same
    object when it holds none."""
    import pyarrow as pa
    import pyarrow.compute as pc  # type: ignore[import-untyped]

    for index, field in enumerate(table.schema):
        if not holds_floats(field.type):
            continue
        values = table.column(index)
        if pa.types.is_float32(field.type) or pa.types.is_float64(field.type):
            finite = pc.is_finite(values)
            if pc.all(finite).as_py() is False:
                cleared = pc.if_else(finite, values, pa.scalar(None, field.type))
                table = table.set_column(index, field, cleared)
            continue
        rows = values.to_pylist()
        if (replaced := plain(rows)) is not rows:
            table = table.set_column(index, field, pa.array(replaced, field.type))
    return table


def plain_frame(frame: Any) -> Any:
    """A pandas frame. dlt reads its NaN as missing already, an infinity not."""
    infinities = [math.inf, -math.inf]
    floats = frame.select_dtypes("floating")
    if not floats.isin(infinities).to_numpy().any():
        return frame
    return frame.replace(infinities, math.nan)


def plain_file(path: str) -> str:
    """The path of a Parquet file without NaN and infinities: the file itself, or
    a copy beside it, written batch by batch, when it holds any."""
    import pyarrow.parquet as pq  # type: ignore[import-untyped]

    with pq.ParquetFile(path) as source:
        names = [f.name for f in source.schema_arrow if holds_floats(f.type)]
        batches = source.iter_batches(columns=names) if names else ()
        if all(plain_table(batch) is batch for batch in batches):
            return path
        copy = f"{path}.plain"
        with pq.ParquetWriter(copy, source.schema_arrow) as target:
            for batch in source.iter_batches():
                target.write_batch(plain_table(batch))
    return copy


class PlainValues(ItemTransform[Any, dict[str, Any]]):
    """Runs after the source's own maps and validation, which can still make
    such values, and before dlt's incremental step, which hashes the row as JSON."""

    placement_affinity: ClassVar[float] = 0.95

    def __init__(self, loader_file_format: str | None) -> None:
        super().__init__(plain)
        # dlt writes Arrow, pandas and Parquet as JSON rows only when it loads the
        # table from jsonl. Any other format keeps their NaN, and so does this step.
        self.tables_become_json = loader_file_format == "jsonl"

    def __call__(self, item: Any, meta: Any = None) -> Any:
        if isinstance(meta, HintsMeta) and meta.hints:
            own_format = meta.hints.get("file_format")
            self.tables_become_json &= own_format in (None, "jsonl")
        if isinstance(meta, ImportFileMeta):
            return self.imported(item, meta)
        if item is None:
            return None
        if isinstance(item, list):
            items = [self.one(entry) for entry in item]
            unchanged = all(new is old for new, old in zip(items, item, strict=True))
            return item if unchanged else items
        replaced = self.one(item)
        # dlt drops an item a step returns as None; in a list it stays a null row.
        return [None] if replaced is None else replaced

    def one(self, item: Any) -> Any:
        module = type(item).__module__.split(".")[0]
        if module not in ("pyarrow", "pandas"):
            return plain(item)
        if not self.tables_become_json:
            return item
        return plain_table(item) if module == "pyarrow" else plain_frame(item)

    def imported(self, item: Any, meta: ImportFileMeta) -> Any:
        # An imported file carries no data of its own, and dlt drops an item a
        # step returns as None: an empty list keeps it in the pipe.
        kept = [] if item is None else item
        if not self.tables_become_json or meta.file_format != "parquet":
            return kept
        path = plain_file(meta.file_path)
        if path == meta.file_path:
            return kept
        marked = with_file_import(
            path, "parquet", meta.metrics.items_count, hints=meta.hints or item
        )
        marked.data = kept
        return marked


def apply(data: DltSource, loader_file_format: str | None) -> None:
    for resource in data.selected_resources.values():
        resource.add_step(PlainValues(loader_file_format))
