"""The columns a pipeline drops or pseudonymizes before anything is written.

A package names them in its pipeline.yml (metrics_book.project.pipelines).
The load child adds one map per named resource, first in the resource's pipe
(`add_map(..., insert_at=1)`), so dlt's incremental step, its extract files,
the load package, the warehouse, backups and every later step see only what
is left. Nothing here is business logic: docs/standards/pipelines.md, Before
the load, says what may be dropped or pseudonymized and why.

Pseudonymize writes `p_` and 32 hex characters: HMAC-SHA256 of the value as
text, under a key derived by HKDF-SHA256 from PIPELINES_PSEUDONYMIZE_KEY with
the label "metrics-book pipeline pseudonymize". The same value gives the same
pseudonym in every source of a deployment while the secret is unchanged, so
dbt can still join, count and deduplicate on it. It is a different key and
format from the sync masks (sync_masking.py), so a pseudonym never equals a
mask. 128 bits keep a pseudonymized primary key free of collisions at any
size a warehouse here holds.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import hashlib
import hmac
import inspect
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Final

from dlt.extract import DltResource, DltSource
from dlt.extract.exceptions import DataItemRequiredForDynamicTableHints
from dlt.extract.extractors import ImportFileMeta
from dlt.extract.incremental import Incremental, IncrementalResourceWrapper

from metrics_book.output import codes
from metrics_book.project.pipelines import PSEUDONYMIZE_KEY, PipelineSettings
from metrics_book_runner.refusals import StepRefusal

LABEL: Final = b"metrics-book pipeline pseudonymize"
MINIMUM_KEY_CHARACTERS: Final = 32
PREFIX: Final = "p_"
DIGEST_HEX: Final = 32
# A cursor path's first field: past a JSONPath's $, dots and bracket quote.
CURSOR_START: Final = re.compile(r"""^\$?\.*(?:\[\s*['"])?([^.\['"\]]+)""")

# What each resource drops, for a source that writes its own file; set by apply().
_DROPPED: dict[str, frozenset[str]] = {}


def columns_dropped_before_load(resource: str) -> tuple[str, ...]:
    """The columns pipeline.yml drops from `resource`, for a source that hands
    dlt a file of its own (`dlt.mark.with_file_import`): no row of that file
    passes through the load's map, so the source leaves these out where it
    writes the file, and the load refuses the file if one is still there.
    Empty outside a load or for a resource that drops nothing."""
    return tuple(sorted(_DROPPED.get(resource, ())))


def pseudonymize_key(secret: str | None) -> bytes:
    """HKDF-SHA256 (RFC 5869) over the secret, no salt, 32 bytes. A missing or
    short secret refuses before any row is read."""
    if secret is None or len(secret) < MINIMUM_KEY_CHARACTERS:
        raise StepRefusal(
            codes.PIPELINES_PSEUDONYMIZE_KEY,
            field=PSEUDONYMIZE_KEY,
            value="missing" if not secret else "short",
            rule="A pipeline that pseudonymizes needs the pseudonymize key, at "
            f"least {MINIMUM_KEY_CHARACTERS} characters",
            suggestion=f"Ask a person to run `mb secrets generate {PSEUDONYMIZE_KEY}` "
            "or `mb secrets provision`, then rerun the load.",
        )
    prk = hmac.new(b"", secret.encode("utf-8"), hashlib.sha256).digest()
    return hmac.new(prk, LABEL + b"\x01", hashlib.sha256).digest()


def pseudonym(key: bytes, value: object, where: str) -> str | None:
    """The value's pseudonym; None stays None, so a missing value stays missing."""
    if value is None:
        return None
    if isinstance(value, str):
        text = value
    elif isinstance(value, int) and not isinstance(value, bool):
        text = str(value)
    else:
        raise StepRefusal(
            codes.PIPELINES_PSEUDONYMIZE_VALUE,
            field=where,
            value=type(value).__name__,
            rule="A pseudonymized column holds text or whole numbers",
            suggestion="Drop the column instead, or pseudonymize a text or "
            "whole-number column that identifies the same thing.",
        )
    digest = hmac.new(key, text.encode("utf-8"), hashlib.sha256).hexdigest()
    return PREFIX + digest[:DIGEST_HEX]


@dataclass
class ColumnCounts:
    """How many records each named column was found in, this run."""

    drop: dict[str, int] = field(default_factory=dict)
    pseudonymize: dict[str, int] = field(default_factory=dict)

    def as_detail(self) -> dict[str, dict[str, int]]:
        return {"drop": dict(self.drop), "pseudonymize": dict(self.pseudonymize)}


class ColumnMap:
    """One resource's map: drops and pseudonymizes the named top-level columns
    of every record, Arrow table or pandas frame it yields."""

    def __init__(
        self,
        resource: str,
        drop: Iterable[str],
        pseudonymize: Iterable[str],
        key: bytes | None,
        normalize: Callable[[str], str],
        source_resource: DltResource | None = None,
    ) -> None:
        self.resource = resource
        self.source_resource = source_resource
        self.cursor_checked = source_resource is None
        self.drop = frozenset(drop)
        self.pseudonymize = frozenset(pseudonymize)
        self.key = key
        self.normalize = normalize
        self.names: dict[str, str] = {}
        self.counts = ColumnCounts(
            drop=dict.fromkeys(sorted(self.drop), 0),
            pseudonymize=dict.fromkeys(sorted(self.pseudonymize), 0),
        )

    def column(self, name: str) -> str:
        normalized = self.names.get(name)
        if normalized is None:
            normalized = self.names[name] = self.normalize(name)
        return normalized

    def hash(self, value: object, column: str) -> str | None:
        assert self.key is not None  # apply() refuses before a map without one
        return pseudonym(self.key, value, f"{self.resource}.{column}")

    def __call__(self, item: Any, meta: Any = None) -> Any:
        if not self.cursor_checked:
            self.cursor_checked = True
            self.refuse_bound_cursor()
        if isinstance(meta, ImportFileMeta):
            return self.imported(item, meta)
        if isinstance(item, dict):
            return self.record(item)
        module = type(item).__module__.split(".")[0]
        if module == "pyarrow":
            return self.arrow(item)
        if module == "pandas":
            return self.frame(item)
        raise StepRefusal(
            codes.PIPELINES_COLUMN_CONFLICT,
            field=f"resources.{self.resource}",
            value=type(item).__name__,
            rule="A resource with drop or pseudonymize yields records, Arrow "
            "tables or pandas frames",
            suggestion="Yield dicts from the resource, or remove it from pipeline.yml.",
        )

    def record(self, item: dict[str, Any]) -> dict[str, Any]:
        for name in list(item):
            column = self.column(name)
            if column in self.drop:
                del item[name]
                self.counts.drop[column] += 1
            elif column in self.pseudonymize:
                item[name] = self.hash(item[name], column)
                self.counts.pseudonymize[column] += 1
        return item

    def refuse_bound_cursor(self) -> None:
        """dlt binds a resource's incremental when its generator starts, so a
        cursor declared where the source calls the resource is known only
        once the first item arrives. A pseudonym there would compare as text
        and skip rows on the next run; a dropped one fails in dlt."""
        assert self.source_resource is not None
        for path in cursor_paths(self.source_resource):
            column = self.normalize(cursor_column(path))
            for kind, columns in (
                ("pseudonymize", self.pseudonymize),
                ("drop", self.drop),
            ):
                if column in columns:
                    raise conflict(
                        self.resource,
                        kind,
                        column,
                        "is the resource's incremental cursor",
                    )

    def imported(self, item: Any, meta: ImportFileMeta) -> Any:
        """A file dlt imports as it is. Only its schema is read, from the
        Parquet footer, to prove the source left the dropped columns out."""
        field = f"resources.{self.resource}"
        if self.pseudonymize:
            raise StepRefusal(
                codes.PIPELINES_COLUMN_CONFLICT,
                field=f"{field}.pseudonymize",
                value=", ".join(sorted(self.pseudonymize)),
                rule="A file dlt imports as it is cannot be pseudonymized before load",
                suggestion="Yield Arrow record batches or records for this "
                "resource, or drop the columns instead.",
            )
        if meta.file_format != "parquet":
            raise StepRefusal(
                codes.PIPELINES_COLUMN_CONFLICT,
                field=f"{field}.drop",
                value=str(meta.file_format),
                rule="A resource that drops columns imports Parquet files, whose "
                "schema the load reads before dlt copies them",
                suggestion="Write the file as Parquet, or yield Arrow record "
                "batches or records.",
            )
        import pyarrow.parquet as pq  # type: ignore[import-untyped]

        names = set(pq.read_schema(meta.file_path).names)
        names.update(hinted_columns(meta.hints))
        if item is not None:  # an Arrow table or frame given as the file's hints
            schema = getattr(item, "schema", None)
            labels = getattr(schema, "names", None)
            if labels is None:
                labels = list(getattr(item, "columns", ()))  # a pandas frame
            names.update(str(name) for name in labels)
        left = sorted(self.drop & {self.column(name) for name in names})
        if left:
            raise StepRefusal(
                codes.PIPELINES_COLUMN_CONFLICT,
                field=f"{field}.drop",
                value=", ".join(left),
                rule="An imported file and its hints hold none of the columns "
                "pipeline.yml drops",
                suggestion="Leave them out where the source writes the file, "
                "for example DuckDB's `select * exclude (...)` over "
                f"columns_dropped_before_load('{self.resource}').",
            )
        rows = meta.metrics.items_count
        for column in self.drop:
            self.counts.drop[column] += rows
        # dlt drops an item a step returns as None, and an imported file
        # carries no data of its own: an empty list keeps it in the pipe.
        return [] if item is None else item

    def arrow(self, item: Any) -> Any:
        import pyarrow as pa  # loaded with the item

        table = item
        if isinstance(item, pa.RecordBatch):
            table = pa.Table.from_batches([item])
        rows = table.num_rows
        for name in list(table.column_names):
            column = self.column(name)
            if column in self.drop:
                table = table.drop_columns([name])
                self.counts.drop[column] += rows
            elif column in self.pseudonymize:
                index = table.column_names.index(name)
                values = [self.hash(v, column) for v in table.column(name).to_pylist()]
                table = table.set_column(index, name, pa.array(values, pa.string()))
                self.counts.pseudonymize[column] += rows
        return table

    def frame(self, item: Any) -> Any:
        import pandas as pd  # type: ignore[import-untyped]  # loaded with the item

        frame = item.copy()
        rows = len(frame)
        for name in list(frame.columns):
            column = self.column(str(name))
            if column in self.drop:
                frame = frame.drop(columns=[name])
                self.counts.drop[column] += rows
            elif column in self.pseudonymize:
                # pandas marks a missing value NaN or NA; it stays missing.
                frame[name] = [
                    None if pd.isna(v) else self.hash(v, column)
                    for v in frame[name].astype(object).tolist()
                ]
                self.counts.pseudonymize[column] += rows
        return frame


def settings_key(settings: PipelineSettings, secret: str | None) -> bytes | None:
    """The derived key a package's pseudonyms use; None when it pseudonymizes
    nothing. The load child derives it before it imports project code."""
    return pseudonymize_key(secret) if settings.pseudonymizes else None


def apply(
    data: DltSource, settings: PipelineSettings, key: bytes | None
) -> dict[str, ColumnMap]:
    """Adds each named resource's map, after refusing what would leak or break:
    a resource the source does not have, a dropped key, hinted or cursor
    column, a pseudonymized cursor, or a pseudonymized column hinted as
    anything but text. Returns the maps by resource, for their counts."""
    _DROPPED.clear()
    if not settings.resources:
        return {}
    if settings.pseudonymizes and key is None:
        pseudonymize_key(None)  # refuses: the package pseudonymizes without a key
    normalize = data.schema.naming.normalize_identifier
    maps: dict[str, ColumnMap] = {}
    for name, columns in settings.resources.items():
        resource = data.resources.get(name)
        if resource is None:
            raise StepRefusal(
                codes.PIPELINES_RESOURCE_UNKNOWN,
                field=f"resources.{name}",
                value=name,
                rule="pipeline.yml names resources the source yields",
                suggestion="Use one of: " + ", ".join(sorted(data.resources)) + ".",
            )
        refuse_conflicts(resource, columns.drop, columns.pseudonymize, normalize)
        column_map = ColumnMap(
            name, columns.drop, columns.pseudonymize, key, normalize, resource
        )
        resource.add_map(column_map, insert_at=1)
        _DROPPED[name] = frozenset(columns.drop)
        maps[name] = column_map
    return maps


def hinted_columns(hints: Any) -> set[str]:
    columns = hints.get("columns") if isinstance(hints, Mapping) else None
    if isinstance(columns, Mapping):
        return {str(name) for name in columns}
    if isinstance(columns, list):
        return {str(column.get("name")) for column in columns if column}
    return set()


def refuse_conflicts(
    resource: DltResource,
    drop: Iterable[str],
    pseudonymize: Iterable[str],
    normalize: Callable[[str], str],
) -> None:
    hints = static_columns(resource, normalize)
    cursors = {normalize(cursor_column(path)) for path in cursor_paths(resource)}
    for column in drop:
        hint = hints.get(column, {})
        why = (
            "is the resource's incremental cursor"
            if column in cursors
            else "is part of the resource's primary or merge key"
            if hint.get("primary_key") or hint.get("merge_key")
            else "has a column hint"
            if hint
            else None
        )
        if why:
            raise conflict(resource.name, "drop", column, why)
    for column in pseudonymize:
        hint = hints.get(column, {})
        if column in cursors:
            raise conflict(
                resource.name,
                "pseudonymize",
                column,
                "is the resource's incremental cursor",
            )
        if hint.get("data_type") not in (None, "text"):
            raise conflict(
                resource.name,
                "pseudonymize",
                column,
                f"is hinted as {hint['data_type']}, and a pseudonym is text",
            )


def conflict(resource: str, kind: str, column: str, why: str) -> StepRefusal:
    return StepRefusal(
        codes.PIPELINES_COLUMN_CONFLICT,
        field=f"resources.{resource}.{kind}",
        value=column,
        rule=f"A column to {kind} before load {why}",
        suggestion=f"Remove {column} from {kind}, or change the resource's "
        "hints so the column is no key, cursor or typed column.",
    )


def static_columns(
    resource: DltResource, normalize: Callable[[str], str]
) -> dict[str, Mapping[str, Any]]:
    """The resource's column hints by normalized name; none when they are
    computed from each item, which dlt cannot show before it runs."""
    try:
        columns = resource.compute_table_schema().get("columns", {})
    except DataItemRequiredForDynamicTableHints:  # computed from each item
        return {}
    return {normalize(name): hint for name, hint in columns.items()}


def cursor_column(path: str) -> str:
    """The top-level field a cursor path starts at: dlt takes a field's name
    or a JSONPath such as $.updated_at or $['updated_at']."""
    found = CURSOR_START.match(path)
    return found.group(1) if found else path


def cursor_paths(resource: DltResource) -> set[str]:
    """The cursor of the resource's incremental, whether declared with
    `incremental=` or as the resource function's default argument."""
    # dlt types this as the wrapper, but the pipe can hold an Incremental itself.
    incremental: object = resource.incremental
    if isinstance(incremental, Incremental):
        return {incremental.cursor_path}
    if isinstance(incremental, IncrementalResourceWrapper):
        if incremental.incremental is not None:  # bound once the generator runs
            return {incremental.incremental.cursor_path}
        gen = resource._pipe.gen  # dlt keeps the resource function here
        if callable(gen):
            argument = IncrementalResourceWrapper.get_incremental_arg(
                inspect.signature(gen)
            )
            if argument is not None and isinstance(argument.default, Incremental):
                return {argument.default.cursor_path}
    return set()
