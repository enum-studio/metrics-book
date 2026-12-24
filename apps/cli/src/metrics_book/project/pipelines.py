"""A pipeline package's own settings: `pipelines/<name>/pipeline.yml`.

The file is optional. Without it a package runs on the core's defaults. With
it, the package tunes the few dlt settings that depend on its source, and
names the columns the load leaves out or pseudonymizes before anything is
written (docs/standards/pipelines.md, Before the load). Everything else about
how dlt runs is the core's: docs/decisions/runner.md, dlt in production.

```yaml
timeout_minutes: 120
buffer_max_items: 1000
file_max_bytes: 67108864
extract_workers: 5
frozen: One-time copy of the shop system we left in 2024.
copied_on: 2024-06-30
resources:
  customers:
    drop: [notes]
    pseudonymize: [email]
```

Column names are as the raw table names them, after dlt's snake_case
normaliser, so a declaration reads the same as the warehouse.
"""

import contextlib
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.project import ProjectError, parse_yaml

FILE = "pipeline.yml"
FOLDER = "pipelines"
MAX_BYTES = 64 * 1024
# The core secret pseudonymize hashes under; core.yml declares it.
PSEUDONYMIZE_KEY = "PIPELINES_PSEUDONYMIZE_KEY"
IDENTIFIER = re.compile(r"[a-z_][a-z0-9_]{0,62}\Z")
DAY = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)
MIB = 1024 * 1024

# Each knob: its default and the range a package may set. A default of None
# leaves dlt's own default in place.
DEFAULT_TIMEOUT_MINUTES = 360
LIMITS: Mapping[str, tuple[int, int]] = {
    "timeout_minutes": (1, 1440),
    "buffer_max_items": (100, 100_000),
    "file_max_bytes": (MIB, 1024 * MIB),
    "extract_workers": (1, 20),
}
COLUMN_LISTS = ("drop", "pseudonymize")
MAX_FROZEN_REASON = 200
# Where a package's raw tables live on the duckdb warehouse: the build file, or
# a DuckLake beside it, which dbt reads as the database RAW_LAKE_DATABASE.
BUILD_STORE = "build"
LAKE_STORE = "lake"
RAW_LAKE_DATABASE = "raw_lake"


class PipelineSettingsError(ProjectError):
    def __init__(
        self,
        relative: str,
        field_name: str,
        value: object,
        rule: str,
        suggestion: str | None = None,
    ) -> None:
        shown = (
            value
            if isinstance(value, (str, int, float))
            and not isinstance(value, bool)
            and (not isinstance(value, float) or math.isfinite(value))
            else type(value).__name__
        )
        self.refusal = Refusal(
            codes.PIPELINES_SETTINGS_INVALID,
            f"{relative}:{field_name}",
            shown,
            rule,
            suggestion or f"Correct {relative}: {field_name}: {rule}",
        )
        super().__init__(
            f"{relative}: {field_name}: {rule}",
            field=f"{relative}:{field_name}",
            value=shown,
            suggestion=self.refusal.suggestion,
        )


@dataclass(frozen=True)
class ResourceColumns:
    drop: tuple[str, ...] = ()
    pseudonymize: tuple[str, ...] = ()


@dataclass(frozen=True)
class PipelineSettings:
    timeout_minutes: int = DEFAULT_TIMEOUT_MINUTES
    buffer_max_items: int | None = None
    file_max_bytes: int | None = None
    extract_workers: int | None = None
    store: str = BUILD_STORE
    # Why the source brings no new rows, such as a one-time copy. Its inputs are
    # then never behind on a page. None for a source that loads.
    frozen: str | None = None
    # The day a frozen source was copied, which the load's own date does not say.
    copied_on: date | None = None
    resources: Mapping[str, ResourceColumns] = field(default_factory=dict)

    @property
    def pseudonymizes(self) -> bool:
        return any(columns.pseudonymize for columns in self.resources.values())


def find_packages(pipelines: Path) -> list[str]:
    """The packages in name order; a folder without __init__.py is not one."""
    if not pipelines.is_dir():
        return []
    return sorted(
        path.name for path in pipelines.iterdir() if (path / "__init__.py").is_file()
    )


def settings_path(project_root: Path, package: str) -> Path:
    return project_root / FOLDER / package / FILE


def load_pipeline_settings(project_root: Path, package: str) -> PipelineSettings:
    """The package's settings, or the defaults when it has no pipeline.yml."""
    path = settings_path(project_root, package)
    relative = f"{FOLDER}/{package}/{FILE}"
    if path.is_symlink():
        raise PipelineSettingsError(relative, "file", "symlink", "is a regular file")
    if not path.exists():
        return PipelineSettings()
    if not path.is_file():
        raise PipelineSettingsError(relative, "file", "not_a_file", "is a regular file")
    data = path.read_bytes()
    if len(data) > MAX_BYTES:
        raise PipelineSettingsError(
            relative, "file", len(data), f"is at most {MAX_BYTES} bytes"
        )
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise PipelineSettingsError(relative, "file", "bytes", "is UTF-8") from error
    return parse_settings(relative, parse_yaml(relative, text))


def parse_settings(relative: str, document: object) -> PipelineSettings:
    if document is None:
        return PipelineSettings()
    if not isinstance(document, Mapping):
        raise PipelineSettingsError(
            relative, "file", document, "is a mapping of settings"
        )
    known = {*LIMITS, "copied_on", "frozen", "resources", "store"}
    for key in document:
        if key not in known:
            raise PipelineSettingsError(
                relative,
                str(key),
                str(key),
                "is one of " + ", ".join(sorted(known)),
                suggestion=f"Remove {key} from {relative}; dlt's other settings "
                "are the core's (docs/decisions/runner.md).",
            )
    numbers: dict[str, int] = {}
    for key, (low, high) in LIMITS.items():
        if key not in document:
            continue
        value = document[key]
        if type(value) is not int or not low <= value <= high:
            raise PipelineSettingsError(
                relative,
                key,
                value,
                f"is a whole number from {low} to {high}",
                suggestion=f"Set {key} to a whole number from {low} to {high}.",
            )
        numbers[key] = value
    store = document.get("store", BUILD_STORE)
    if store not in (BUILD_STORE, LAKE_STORE):
        raise PipelineSettingsError(
            relative,
            "store",
            store,
            f"is {BUILD_STORE} or {LAKE_STORE}",
            suggestion=f"Set store to {LAKE_STORE}, or remove it to load into the "
            "build file.",
        )
    frozen = document.get("frozen")
    if "frozen" in document and (
        not isinstance(frozen, str) or not 0 < len(frozen.strip()) <= MAX_FROZEN_REASON
    ):
        raise PipelineSettingsError(
            relative,
            "frozen",
            frozen,
            "is the reason the source brings no new rows, in at most "
            f"{MAX_FROZEN_REASON} characters",
            suggestion="Write why it is frozen, such as frozen: One-time copy of "
            "the old shop system. Remove frozen from a source that still loads.",
        )
    copied_on = None
    if "copied_on" in document:
        # The strict loader leaves a day as the text it is.
        day = document["copied_on"]
        if isinstance(day, str) and DAY.fullmatch(day):
            with contextlib.suppress(ValueError):  # 2024-02-31 is no day
                copied_on = date.fromisoformat(day)
        if copied_on is None:
            raise PipelineSettingsError(
                relative,
                "copied_on",
                day,
                "is the day the copy was made, as YYYY-MM-DD",
                suggestion="Write the day, such as copied_on: 2024-06-30.",
            )
    if copied_on is not None and frozen is None:
        raise PipelineSettingsError(
            relative,
            "copied_on",
            str(copied_on),
            "goes with frozen, which says the source is a copy",
            suggestion="Add frozen with the reason, or remove copied_on from a "
            "source that still loads.",
        )
    resources = parse_resources(relative, document.get("resources", {}))
    return PipelineSettings(
        timeout_minutes=numbers.get("timeout_minutes", DEFAULT_TIMEOUT_MINUTES),
        buffer_max_items=numbers.get("buffer_max_items"),
        file_max_bytes=numbers.get("file_max_bytes"),
        extract_workers=numbers.get("extract_workers"),
        store=store,
        frozen=frozen.strip() if isinstance(frozen, str) else None,
        copied_on=copied_on,
        resources=resources,
    )


def parse_resources(relative: str, value: object) -> dict[str, ResourceColumns]:
    if not isinstance(value, Mapping):
        raise PipelineSettingsError(
            relative, "resources", value, "maps resource names to their columns"
        )
    resources: dict[str, ResourceColumns] = {}
    for name, entry in value.items():
        where = f"resources.{name}"
        if not isinstance(name, str) or not IDENTIFIER.fullmatch(name):
            raise PipelineSettingsError(
                relative,
                where,
                name,
                "names a resource in snake_case, as dlt names its table",
            )
        if not isinstance(entry, Mapping) or not entry:
            raise PipelineSettingsError(
                relative, where, entry, "has drop, pseudonymize or both"
            )
        lists: dict[str, tuple[str, ...]] = {}
        for key, columns in entry.items():
            if key not in COLUMN_LISTS:
                raise PipelineSettingsError(
                    relative, f"{where}.{key}", key, "is drop or pseudonymize"
                )
            lists[key] = parse_columns(relative, f"{where}.{key}", columns)
        both = sorted(set(lists.get("drop", ())) & set(lists.get("pseudonymize", ())))
        if both:
            raise PipelineSettingsError(
                relative,
                where,
                both[0],
                "lists a column under drop or pseudonymize, not both",
                suggestion=f"Keep {both[0]} under one of drop and pseudonymize.",
            )
        resources[name] = ResourceColumns(
            drop=lists.get("drop", ()), pseudonymize=lists.get("pseudonymize", ())
        )
    return resources


def parse_columns(relative: str, where: str, value: object) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise PipelineSettingsError(
            relative, where, value, "is a list of one or more column names"
        )
    seen: list[str] = []
    for column in value:
        if not isinstance(column, str) or not IDENTIFIER.fullmatch(column):
            raise PipelineSettingsError(
                relative,
                where,
                column,
                "names a column as the raw table names it, in snake_case",
            )
        if "__" in column:
            raise PipelineSettingsError(
                relative,
                where,
                column,
                "names a top-level column; dlt joins a nested field's name with "
                "__, and the load sees only top-level fields",
                suggestion=f"Name the top-level column, "
                f"{column.split('__')[0] or column.strip('_')}: a field inside it "
                "is dropped or kept with the whole column.",
            )
        if column.startswith("_dlt"):
            raise PipelineSettingsError(
                relative, where, column, "names a source column, not one of dlt's own"
            )
        if column in seen:
            raise PipelineSettingsError(relative, where, column, "names a column once")
        seen.append(column)
    return tuple(seen)


def package_settings(project_root: Path) -> dict[str, PipelineSettings]:
    """Every package's settings, by package name, for the packages that have a
    pipeline.yml. A package is a folder of pipelines/ with an __init__.py."""
    folder = project_root / FOLDER
    if not folder.is_dir():
        return {}
    return {
        path.parent.name: load_pipeline_settings(project_root, path.parent.name)
        for path in sorted(folder.glob(f"*/{FILE}"))
        if (path.parent / "__init__.py").is_file()
    }
