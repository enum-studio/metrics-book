"""Values dlt's simplejson path cannot write, made plain before dlt writes them.

dlt writes every extracted record as JSON. orjson, which the core leaves out
(docs/decisions/dependencies.md), wrote a UUID as text, NaN and the infinities
as null, a date, UUID or Enum key as text and a dataclass without its private
fields, and refused a whole number past 64 bits. simplejson fails on the first
three, loads the private fields and lets the number through for the warehouse
to round. orjson also refused some JSON text that simplejson reads and cannot
write, and wrote small floats its own way in the hash of a row. The load child
adds two steps to each resource it loads, one on either side of dlt's
incremental step, so a raw table holds what it always held.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import math
import operator
from collections.abc import Callable, Mapping
from dataclasses import fields, is_dataclass
from datetime import date, datetime, time
from decimal import Decimal
from enum import Enum
from typing import Any, ClassVar, Final, NamedTuple
from uuid import UUID

import simplejson  # type: ignore[import-untyped]  # dlt requires it
from dlt.common.json import json as dlt_json
from dlt.common.libs import is_pydantic_model
from dlt.common.normalizers.json.helpers import get_row_hash
from dlt.common.schema.typing import C_DLT_ID
from dlt.extract import DltResource, DltSource
from dlt.extract.extractors import (
    ImportFileMeta,
    MaterializedEmptyList,
    with_file_import,
)
from dlt.extract.hints import HintsMeta
from dlt.extract.items import TableNameMeta
from dlt.extract.items_transform import ItemTransform

from metrics_book_runner.pipeline_privacy import cursor_column, cursor_paths

MIN_INTEGER: Final = -(2**63)
MAX_INTEGER: Final = 2**64 - 1
# dlt's simplejson path writes these as orjson did, so most values stop here.
LEAVES: Final = frozenset({str, bool, type(None), datetime, date, time, Decimal, bytes})
TEXT: Final = frozenset({str})
# The formats dlt writes a table's rows to as text, with NaN left for JSON or
# SQL to refuse. Any other format keeps a table's NaN, and so does this step.
ROW_FORMATS: Final = frozenset({"jsonl", "insert_values"})
# orjson refused text with more arrays and objects inside each other than this.
MAX_LEVELS: Final = 1024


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
    if (record := as_record(value)) is not None:
        replaced = plain_mapping(record)
        return value if replaced is record and not hides_fields(value) else replaced
    if isinstance(value, list | tuple):
        items = [plain(item) for item in value]
        if all(new is old for new, old in zip(items, value, strict=True)):
            return value
        return tuple(items) if isinstance(value, tuple) else items
    return value


def as_record(value: Any) -> dict[Any, Any] | None:
    """The object dlt writes the value as; None when it writes no object."""
    if isinstance(value, dict):
        return value
    if hasattr(type(value), "_asdict"):  # a named tuple
        return dict(value._asdict())
    if is_dataclass(value) and not isinstance(value, type):
        names = [field.name for field in fields(value)]
        return {name: getattr(value, name) for name in names if name[0] != "_"}
    if is_pydantic_model(value):
        return dict(value.model_dump(by_alias=True))
    return None


def hides_fields(value: Any) -> bool:
    return is_dataclass(value) and any(field.name[0] == "_" for field in fields(value))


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


def plain_column(values: Any) -> Any:
    """An Arrow column without NaN and infinities; the same object when it
    holds none."""
    import pyarrow as pa
    import pyarrow.compute as pc  # type: ignore[import-untyped]

    if not holds_floats(values.type):
        return values
    if pa.types.is_float32(values.type) or pa.types.is_float64(values.type):
        finite = pc.is_finite(values)
        if pc.all(finite).as_py() is False:
            return pc.if_else(finite, values, pa.scalar(None, values.type))
        return values
    rows = values.to_pylist()
    replaced = plain(rows)
    return values if replaced is rows else pa.array(replaced, values.type)


def plain_table(table: Any) -> Any:
    """An Arrow table or record batch, or the same object, as plain_column."""
    for index, field in enumerate(table.schema):
        values = table.column(index)
        if (replaced := plain_column(values)) is not values:
            table = table.set_column(index, field, replaced)
    return table


def plain_frame(frame: Any) -> Any:
    """A pandas frame, checked as the Arrow table dlt makes of it: there NaN is
    a missing value already, and an infinity in a column of objects a float."""
    from dlt.common.libs.pandas import pandas_to_arrow

    replaced = frame
    for index, values in enumerate(pandas_to_arrow(frame).columns):
        if (cleared := plain_column(values)) is not values:
            if replaced is frame:
                replaced = frame.copy(deep=False)
            replaced.isetitem(index, cleared.to_numpy(zero_copy_only=False))
    return replaced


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


def each(item: Any, change: Callable[[Any], Any]) -> Any:
    """The item, or every item of a list, changed; the same list when none is."""
    if not isinstance(item, list):
        return change(item)
    items = [change(entry) for entry in item]
    unchanged = all(new is old for new, old in zip(items, item, strict=True))
    return item if unchanged else items


def orjson_floats(value: Any) -> Any:
    """The value with each float that orjson spelled unlike Python in orjson's
    spelling, 0.00001 for 1e-05 and 1e-7 for 1e-07; the same object without any."""
    if type(value) in LEAVES:
        return value
    if isinstance(value, float):
        # A subclass, such as an Enum of floats, may have a repr of its own.
        if "e-" not in (text := float.__repr__(value)):
            return value
        fixed = abs(value) >= 1e-5
        return simplejson.RawJSON(
            f"{Decimal(text):f}" if fixed else text.replace("e-0", "e-")
        )
    if (record := as_record(value)) is not None:
        entries = {key: orjson_floats(entry) for key, entry in record.items()}
        changed = any(entries[key] is not entry for key, entry in record.items())
        return entries if changed else value
    if isinstance(value, list | tuple):
        spelled = each(list(value), orjson_floats)
        return spelled if any(map(operator.is_not, spelled, value)) else value
    return value


class HashedRow(dict[Any, Any]):
    """A row for dlt's incremental step, which hashes the rows at the last cursor
    value to know them again in the next load: the floats are spelled as orjson
    spelled them. RowsAsBefore, behind that step, puts `row` back."""

    row: dict[Any, Any]


class PlainValues(ItemTransform[Any, dict[str, Any]]):
    """Runs after the source's own maps and validation, which can still make
    such values, and before dlt's incremental step, which hashes the row as JSON."""

    placement_affinity: ClassVar[float] = 0.95

    def __init__(self, resource: DltResource, loader_file_format: str | None) -> None:
        super().__init__(plain)
        self.resource = resource
        self.cursors: set[str] | None = None
        self.tables_become_rows = loader_file_format in ROW_FORMATS
        # Whether the resource handed over anything, an empty page included. The
        # incremental step behind this one leaves out rows already loaded.
        self.answered = False

    def __call__(self, item: Any, meta: Any = None) -> Any:
        self.answered = True
        if isinstance(meta, HintsMeta) and meta.hints:
            own_format = meta.hints.get("file_format")
            self.tables_become_rows &= own_format is None or own_format in ROW_FORMATS
        if isinstance(meta, ImportFileMeta):
            return self.imported(item, meta)
        if item is None:
            return None
        if self.cursors is None:  # dlt binds them when the resource starts
            self.cursors = set(map(cursor_column, cursor_paths(self.resource)))
        replaced = each(item, self.one)
        # dlt drops an item a step returns as None; in a list it stays a null row.
        return [None] if replaced is None else replaced

    def one(self, item: Any) -> Any:
        module = type(item).__module__.split(".")[0]
        if module not in ("pyarrow", "pandas"):
            return self.for_hash(plain(item)) if self.cursors else plain(item)
        if not self.tables_become_rows:
            return item
        return plain_table(item) if module == "pyarrow" else plain_frame(item)

    def for_hash(self, row: Any) -> Any:
        if not isinstance(row, dict) or (spelled := orjson_floats(row)) is row:
            return row
        # The cursor itself stays a float: dlt compares it.
        kept = {name: row[name] for name in self.cursors or () if name in row}
        hashed = HashedRow({**spelled, **kept})
        hashed.row = row
        return hashed

    def imported(self, item: Any, meta: ImportFileMeta) -> Any:
        # An imported file carries no data of its own, and dlt drops an item a
        # step returns as None: an empty list keeps it in the pipe.
        kept = [] if item is None else item
        if not self.tables_become_rows or meta.file_format != "parquet":
            return kept
        path = plain_file(meta.file_path)
        if path == meta.file_path:
            return kept
        marked = with_file_import(
            path, "parquet", meta.metrics.items_count, hints=meta.hints or item
        )
        marked.data = kept
        return marked


def refused_by_orjson(text: str) -> bool:
    """Whether the text is JSON to simplejson and was not to orjson: a number
    too large for a float, half of a surrogate pair, a byte order mark or very
    deep nesting."""
    if text.startswith("\ufeff"):
        return True
    try:
        value = json.loads(text, parse_int=float)
        json.dumps(value, allow_nan=False, ensure_ascii=False).encode()
    except json.JSONDecodeError:
        return False  # simplejson refuses it too, and dlt keeps the text
    except (ValueError, RecursionError):
        return True
    return text.count("[") + text.count("{") > MAX_LEVELS < levels(value)


def levels(value: Any) -> int:
    """How many arrays and objects are inside each other."""
    count, layer = 0, [value]
    while nested := [entry for entry in layer if isinstance(entry, dict | list)]:
        count += 1
        layer = [
            child
            for entry in nested
            for child in (entry.values() if isinstance(entry, dict) else entry)
        ]
    return count


class Table(NamedTuple):
    """What RowsAsBefore knows of a table: its columns' types, whether each of
    the source's names for them holds json, and whether dlt's hash of a row is
    the row's version (scd2)."""

    name: str
    types: dict[str, str]
    holds_json: dict[Any, bool]
    versioned: bool


class RowsAsBefore(ItemTransform[Any, dict[str, Any]]):
    """Runs after dlt's incremental step, so that step hashes the source's row.

    Text in a json column that orjson refused goes to the column's `__v_text`,
    where dlt puts text it cannot parse. An scd2 row that holds such text or a
    small float brings the `_dlt_id` dlt gave it with orjson: with another one
    the merge would retire the unchanged row and insert it again."""

    placement_affinity: ClassVar[float] = 1.05

    def __init__(self, source: DltSource, resource: DltResource) -> None:
        super().__init__(plain)
        self.source = source
        self.resource = resource
        self.tables: dict[str, Table] = {}
        self.inferred: dict[str, dict[str, str]] = {}

    def __call__(self, item: Any, meta: Any = None) -> Any:
        if item is None or isinstance(meta, ImportFileMeta):
            return item
        return each(item, lambda entry: self.one(entry, meta))

    def one(self, item: Any, meta: Any) -> Any:
        if isinstance(item, HashedRow):
            item = item.row
        if (row := as_record(item)) is None:
            return item
        table = self.table(item, meta)
        moved = {}
        for key, value in row.items():
            if value is None:
                continue
            if (holds_json := table.holds_json.get(key)) is None:
                holds_json = self.learn(table, key, value)
            if holds_json and isinstance(value, str) and refused_by_orjson(value):
                moved[key] = self.text_column(key)
        version = self.version(row, bool(moved)) if table.versioned else None
        if not moved and version is None:
            return item
        stored = {moved.get(key, key): value for key, value in row.items()}
        return stored if version is None else {**stored, C_DLT_ID: version}

    def version(self, row: dict[Any, Any], moved: bool) -> str | None:
        """The hash orjson gave the row where dlt would now give it another."""
        if C_DLT_ID in row:
            return None
        # dlt hashes the row as it reads it back from its extract file.
        read = dlt_json.loadb(dlt_json.typed_dumpb(row))
        spelled = orjson_floats(read)
        return get_row_hash(spelled) if moved or spelled is not read else None

    def text_column(self, key: str) -> str:
        naming = self.source.schema.naming
        return naming.shorten_fragments(naming.normalize_path(key), "v_text")

    def learn(self, table: Table, key: Any, value: Any) -> bool:
        """Whether the column is json. The first value decides where no hint and
        no earlier load does, as in dlt."""
        column = self.source.schema.naming.normalize_path(str(key))
        if column not in table.types:
            nested = isinstance(value, list | tuple) or as_record(value) is not None
            kind = "json" if nested else "scalar"
            table.types[column] = kind
            self.inferred.setdefault(table.name, {})[column] = kind
        table.holds_json[key] = table.types[column] == "json"
        return table.holds_json[key]

    def table(self, item: Any, meta: Any) -> Table:
        resource = self.resource
        own_hints = isinstance(meta, HintsMeta) and meta.hints
        own_columns = own_hints.get("columns") if own_hints else None
        if own_hints:
            self.tables.clear()  # dlt merges them into the resource's after this item
        name = resource.table_name
        if callable(name):
            name = name(item)
        elif isinstance(meta, TableNameMeta):
            name = meta.table_name
        keep = not own_hints and not resource.has_other_dynamic_hints
        if keep and (known := self.tables.get(str(name))):
            return known
        schema = self.source.schema
        hints = resource.compute_table_schema(item, meta)
        path = schema.naming.normalize_tables_path(str(hints["name"]))
        loaded = schema.tables.get(path)
        types = dict(self.inferred.get(str(name), {}))
        for columns in (
            loaded["columns"] if loaded else {},
            hints["columns"],
            own_columns if isinstance(own_columns, dict) else {},
        ):
            types |= {
                schema.naming.normalize_path(column): str(hint["data_type"])
                for column, hint in columns.items()
                if hint.get("data_type")
            }
        versioned = hints.get("x-merge-strategy") == "scd2" and bool(
            hints["columns"].get(C_DLT_ID, {}).get("x-row-version")
        )
        table = Table(str(name), types, {}, versioned)
        if keep:
            self.tables[table.name] = table
        return table


class Pages(ItemTransform[Any, dict[str, Any]]):
    """Sees what a resource hands over before any filter of the source or of dlt,
    to tell a source with nothing new from rows that were left out: an unchanged
    file that is read again each night has rows, and none of them is new."""

    def __init__(self) -> None:
        super().__init__(plain)
        self.empty = False
        self.rows = False
        # The table names its items brought with them, and whether one was a function.
        self.named: set[str] = set()
        self.named_by_function = False

    def __call__(self, item: Any, meta: Any = None) -> Any:
        if isinstance(meta, TableNameMeta):
            self.name(meta.table_name)
        elif isinstance(meta, HintsMeta) and meta.hints:
            self.name(meta.hints.get("table_name"))
        if isinstance(meta, ImportFileMeta):
            self.rows = True
            # dlt drops an item a step returns as None, and the file with it.
            return [] if item is None else item
        module = type(item).__module__.split(".")[0]
        if isinstance(item, MaterializedEmptyList):
            pass  # It makes the table, and says nothing of the source.
        elif isinstance(item, list) or module in ("pyarrow", "pandas"):
            if len(item):
                self.rows = True
            else:
                self.empty = True
        elif item is not None:
            self.rows = True
        return item

    def name(self, table: Any) -> None:
        # A function is not kept: it may have no hash.
        if callable(table):
            self.named_by_function = True
        elif table:
            # As it is: `str` of a member of a (str, Enum) is not the name dlt reads.
            self.named.add(table)

    @property
    def nothing_new(self) -> bool:
        return self.empty and not self.rows


def watch_pages(data: DltSource) -> dict[str, Pages]:
    """Adds the step right behind each resource's generator. Call it before the
    column maps are added, which then go in front: they check an imported file, and
    dlt shows a map no empty page. A transformer gets none, since its empty page may
    come from rows that a filter on its parent left out."""
    steps = {}
    for name, resource in data.selected_resources.items():
        if not resource.is_transformer:
            steps[name] = Pages()
            resource.add_step(steps[name], insert_at=1)
    return steps


def tables_declared(data: DltSource) -> dict[str, Any]:
    """The table name of each resource, a text or a function. Read it before the
    extract, where the hints of an item can take its place."""
    return {name: resource.table_name for name, resource in data.resources.items()}


def tables_named(
    data: DltSource, declared: Mapping[str, Any], pages: Mapping[str, Pages]
) -> dict[str, set[str] | None]:
    """The tables each resource of the source names, one this load leaves out too;
    None where a function names them row by row. Read it after the extract."""
    naming = data.schema.naming
    tables: dict[str, set[str] | None] = {}
    for name, resource in data.resources.items():
        named: list[Any] = [declared.get(name), resource.table_name]
        by_function = any(callable(table) for table in named)
        if name in pages:
            named += pages[name].named
            by_function = by_function or pages[name].named_by_function
        tables[name] = (
            None
            if by_function
            else {naming.normalize_tables_path(table) for table in named if table}
        )
    return tables


def apply(data: DltSource, loader_file_format: str | None) -> dict[str, PlainValues]:
    """Adds both steps to each resource, and returns the first of them by the
    resource's name, for whether its source answered."""
    steps = {}
    for name, resource in data.selected_resources.items():
        steps[name] = PlainValues(resource, loader_file_format)
        resource.add_step(steps[name])
        resource.add_step(RowsAsBefore(data, resource))
    return steps
