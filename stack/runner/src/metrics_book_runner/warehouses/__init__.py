"""The warehouse a project builds in: one module per type, each a Warehouse.

The module named after `warehouse.type` in stack.yml defines
`warehouse(config: WarehouseConfig) -> Warehouse`. No code outside this
package knows which warehouse is in use.
"""

import importlib
import json
import os
import pkgutil
import re
import stat
from collections.abc import Collection, Mapping, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import TYPE_CHECKING, Any, Literal, Protocol
from urllib.parse import unquote, urlparse
from uuid import uuid4

import yaml

from metrics_book.output.codes import (
    DATA_SOURCE_ENVIRONMENT_REFERENCE,
    IMAGE_BUILD_HOLDS_CREDENTIAL,
    LOCAL_URI_INVALID,
    SERVING_DIRECTORY_UNSAFE,
    SYNC_DELIVERY_REFUSALS,
    SYNC_UNAVAILABLE,
    SYNC_WAREHOUSE_UNSUPPORTED,
)
from metrics_book.output.publish_contract import PUBLISH_MATERIALIZATIONS
from metrics_book.project import FORMAT, ProjectError, WarehouseConfig, parse_stack
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.records import Connection

if TYPE_CHECKING:
    from dlt.common.destination import Destination, TLoaderFileFormat

    from metrics_book_runner.context import JobContext
    from metrics_book_runner.warehouses.export import (
        PublishedInput,
        PublishedReader,
        ReadLease,
    )
    from metrics_book_runner.warehouses.model_preview import (
        ModelPreviewRelation,
        PreviewRows,
    )
    from metrics_book_runner.warehouses.model_profile import ModelProfile
    from metrics_book_runner.warehouses.pipeline_receipts import Submission

# Modules of this package that are not a warehouse type.
SUPPORT_MODULES = frozenset(
    {
        "bigquery_pipeline",
        "dbt_identifiers",
        "anfra_limits",
        "ddl",
        "diagnostics",
        "duckdb_pipeline",
        "pruning",
        "export",
        "run_schemas",
        "cloud_sql",
        "native",
        "native_child",
        "raw_lake",
        "raw_lake_step",
        "lake",
        "lake_catalog",
        "lake_catalog_child",
        "lake_generation",
        "lake_step",
        "lake_steps",
        "model_preview",
        "model_profile",
        "pipeline_child",
        "pipeline_receipts",
        "publish_copy",
        "serve_tables",
        "serve_tables_child",
        "resource_policy",
        "snowflake_pipeline",
    }
)
# Every warehouse serves its marts as views in this schema, and nothing else,
# so a semantic model's table is "marts"."<model>" on any of them.
SERVED_SCHEMA = "marts"
# A run id is the run table's uuid as Postgres writes it, so it names no other
# directory or schema: not current, a staged link or a parent folder.
RUN_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# The name anfra's semantic models give their data source (data_source_name),
# as the probe's project does (docs/decisions/anfra.md).
DATA_SOURCE_NAME = "serve"
DATA_SOURCES_FILE = "data_sources.yml"
# Serving state is the worker's to write and its group's to read: anfra reads as
# gid 1000, and the sync uid 1003, outside that group, cannot even list it.
SERVING_DIRECTORY_MODE = 0o750
SERVING_FILE_MODE = 0o640
# A run keeps its marts while it is one of this many most recently published.
KEPT_RUNS = 3


class WarehouseError(Exception):
    def __init__(
        self,
        message: str,
        *,
        field: str | None = None,
        value: object = None,
        suggestion: str | None = None,
        rule: str | None = None,
    ) -> None:
        super().__init__(message)
        self.field, self.value, self.suggestion = field, value, suggestion
        self.rule = rule


class WarehouseRefusal(WarehouseError):  # noqa: N818 - fixed public interface
    def __init__(
        self, code: str, *, field: str, value: object, rule: str, suggestion: str
    ) -> None:
        measured = repr(value)
        if len(measured) > 256:
            measured = measured[:253] + "..."
        super().__init__(f"{code}: {rule} Measured: {measured}. {suggestion}")
        self.code, self.field, self.value = code, field, value
        self.rule, self.suggestion = rule, suggestion


class SwitchOutcomeUnknownError(WarehouseError):
    """A switch that failed after its first statement reached the warehouse.
    The warehouse may serve the new run, the old one or a mix of both, and the
    run it reports serving can still be the old one, so the publish intent
    stays pending (jobs/publish.abandon_unless_switched)."""

    @classmethod
    def after(cls, error: Exception) -> "SwitchOutcomeUnknownError":
        """Keeps a warehouse error's own text; any other error is named by its
        class only, as it was never written for a record."""
        if isinstance(error, WarehouseError):
            return cls(
                str(error),
                field=error.field,
                value=error.value,
                suggestion=error.suggestion,
                rule=error.rule,
            )
        return cls(f"switch_outcome_unknown: {type(error).__name__}")


class ServingRefusalError(WarehouseError):
    pass


class ServingRetirementError(ServingRefusalError):
    pass


class ServingDirectoryError(ServingRefusalError):
    pass


@dataclass(frozen=True)
class ChildEnvironment:
    inherited: frozenset[str] = frozenset()
    supplied: frozenset[str] = frozenset()


@dataclass(frozen=True)
class OrphanAnswer:
    count: int
    keys: tuple[str, ...]


ORPHAN_QUERY = """
with orphan as (
    select distinct r._entity_key as record_key from {} r
    where r._entity_key is not null and not exists (
        select 1 from {} e where cast(e.{} as varchar) = r._entity_key
    )
)
select count(*), array(select record_key from orphan order by record_key limit {})
from orphan
"""


@dataclass(frozen=True)
class QueryPlan:
    sql: str
    format: Literal["text", "json"]
    plan: str  # Estimates only; planning never executes the query.


@dataclass(frozen=True)
class StoragePart:
    kind: Literal["build", "lake", "raw_lake", "run", "serve", "schema", "staging"]
    name: str
    bytes: int


@dataclass(frozen=True)
class StorageReport:
    parts: tuple[StoragePart, ...]


@dataclass(frozen=True)
class PrunePlan:
    entry: DropEntry
    relations: tuple[tuple[str, str], ...]
    statements: tuple[str, ...]
    exclusions: tuple[tuple[str, str], ...]
    current: Mapping[str, object]  # Blockers only; never logged.
    active_pipelines: frozenset[str]
    retained_schemas: tuple[str, ...] = ()


@dataclass(frozen=True)
class PrunedGenerations:
    """Run ids and schema names are kept apart: orphans have no run row.

    waiting names runs kept for the reader grace; Postgres has no grace and
    leaves it empty."""

    removed: tuple[str, ...] = ()
    leased: tuple[str, ...] = ()
    waiting: tuple[str, ...] = ()
    orphans: tuple[str, ...] = ()
    leased_orphans: tuple[str, ...] = ()


@dataclass(frozen=True)
class EngineLimit:
    """A warehouse engine's own memory limit in a step: label names it, such
    as "the engine's own limit", and at_most says the step's limit may be
    lower, as for a load whose headroom grows with what its process held."""

    label: str
    mib: int
    at_most: bool = False


class WarehouseChildMonitor(Protocol):
    @property
    def environment(self) -> Mapping[str, str]: ...

    def poll(self) -> None: ...
    def finish(self) -> None: ...
    def cancel(self) -> None: ...
    def record_submission(self, item: "Submission") -> bool: ...


class Warehouse(Protocol):
    """The warehouse a job builds in, as docs/build/README.md fixes it."""

    type: str
    sql_dialect: str
    dlt_loader_file_format: "TLoaderFileFormat"

    def bind_run(self, connection: "Connection", run_id: str) -> None: ...
    def monitor_child(self, kind: str) -> WarehouseChildMonitor | None: ...

    def engine_limit_mib(self, kind: str) -> EngineLimit | None:
        """The memory this warehouse gives its own engine inside a step of
        kind, or None when the engine runs outside the jobs container or the
        container's limit leaves it no budget. A step the kernel kills for
        memory names it; it is computed only then."""
        ...

    def dlt_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        """dlt's destination. A load passes held_bytes, the peak memory its
        process reached before the load step opens the warehouse, which a
        warehouse running inside that process leaves outside its own budget."""
        ...

    def dlt_lake_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        """dlt's destination for a pipeline with `store: lake`. A warehouse
        without a raw lake refuses."""
        ...

    def refuse_unsafe_raw_lake(self) -> None:
        """Asked before anything loads, when a pipeline has `store: lake`. Refuses
        when the raw lake cannot take a load."""
        ...

    def refuse_moved_raw(self, schema: str, *, in_lake: bool) -> None:
        """Refuses a load whose tables are already in the warehouse's other
        store, so one raw schema is never in two places."""
        ...

    def dlt_read_destination(self) -> "Destination[Any, Any] | None": ...
    def source_tables(self, packages: list[str]) -> object: ...
    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer: ...
    def refuse_unsafe_build_file(self) -> None: ...
    def dbt_target(self) -> dict[str, object]: ...
    def dbt_environment(self, run_id: str) -> dict[str, str]: ...
    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]: ...
    def dbt_catalog_target(self, scratch: Path) -> dict[str, object]: ...
    def create_unpublished_views(self, manifest_path: Path) -> None: ...
    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None: ...
    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
        tables_later: bool = False,
        replace_served: bool = False,
    ) -> None: ...
    def read_published(
        self,
        source: "PublishedInput",
        lease: "ReadLease",
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> AbstractContextManager["PublishedReader"]: ...
    def read_model_previews(
        self,
        relations: Mapping[str, "ModelPreviewRelation"],
        milliseconds: dict[str, int] | None = None,
    ) -> dict[str, "PreviewRows"]:
        """The rows of each relation that gave a sample. milliseconds receives
        the time of each one that was read, sample or not, as this process
        measured it."""
        ...

    def defined_functions(self) -> frozenset[str] | None: ...
    def profile_model(
        self, relation: "ModelPreviewRelation"
    ) -> "ModelProfile | None": ...
    def prune_published(self, *, dry_run: bool = False) -> PrunedGenerations: ...
    def remove_stale_staging(self) -> int: ...
    def current_run(self) -> str | None: ...
    def serving_catalog_missing(self) -> bool: ...
    def refuse_partial_build(self) -> None: ...
    def refuse_unreadable_served_generation(self) -> None: ...
    def build_disks(self) -> tuple[Path, ...]: ...
    def clear_stale_build(self) -> None: ...
    def prepare_lake(self, context: "JobContext") -> None: ...

    def refuse_unbuilt_marts(self, manifest: Mapping[str, object]) -> None: ...
    def maintain_lake(self, context: "JobContext") -> None: ...
    def rollback_target(self) -> tuple[str, str]: ...
    def rollback(self, *, expected: tuple[str, str] | None = None) -> str: ...
    def explain(self, sql: str) -> QueryPlan: ...
    def storage(self) -> StorageReport: ...
    def explain_model(self, sql: str) -> QueryPlan: ...
    def benchmark_environment(
        self, run_id: str
    ) -> AbstractContextManager[Mapping[str, str]]: ...
    def benchmark_size_bytes(self) -> int: ...
    def plan_prune(
        self,
        entry: DropEntry,
        current: Mapping[str, object],
        active_pipelines: frozenset[str],
    ) -> PrunePlan: ...
    def apply_prune(self, plan: PrunePlan) -> None: ...


def require_export_models(models: Collection[str]) -> None:
    if isinstance(models, str):
        raise TypeError("export_models must be a collection of model ids, not a string")


def publish_contract(
    required: str | None = None, *, code: str = SYNC_UNAVAILABLE
) -> Mapping[str, str | None]:
    name = "publish_materialization.json"
    try:
        materializations = json.loads(Path(__file__).with_name(name).read_text())
        if (
            not isinstance(materializations, dict)
            or any(
                value not in PUBLISH_MATERIALIZATIONS
                for value in materializations.values()
            )
            or (required is not None and required not in materializations)
        ):
            raise ValueError("invalid publish contract")
    except (OSError, ValueError, RecursionError) as error:
        raise WarehouseRefusal(
            code,
            field=name,
            value=type(error).__name__,
            rule="The publish contract must be an object with known materializations.",
            suggestion="Reinstall the pinned core with its shipped publish contract.",
        ) from None
    return materializations


def require_sync_supported(warehouse: Warehouse) -> None:
    if publish_contract().get(warehouse.type, "unsupported") == "unsupported":
        field, rule, suggestion = SYNC_DELIVERY_REFUSALS[SYNC_WAREHOUSE_UNSUPPORTED]
        raise WarehouseRefusal(
            SYNC_WAREHOUSE_UNSUPPORTED,
            field=field,
            value=warehouse.type,
            rule=rule,
            suggestion=suggestion,
        )


def dbt_target_database(target: Mapping[str, object]) -> str | None:
    """The database dbt builds in for a dbt profile target, as dbt names it
    in each node's `database`: `database` where set (Snowflake, DuckDB),
    else BigQuery's `project` or Postgres's `dbname`, else, on DuckDB, the
    stem of the database path, or `memory` in memory (dbt-duckdb's
    credentials). None when the target names none."""
    for key in ("database", "project", "dbname"):
        value = target.get(key)
        if isinstance(value, str) and value:
            return value
    path = target.get("path")
    if target.get("type") == "duckdb" and isinstance(path, str):
        if path == ":memory:":
            return "memory"
        stem = os.path.splitext(os.path.basename(urlparse(path).path))[0]
        return stem or None
    return None


def load_warehouse(config: WarehouseConfig) -> Warehouse:
    config = settings_override(config)
    warehouse: Warehouse = warehouse_module(config).warehouse(config)
    return warehouse


def child_environment(
    config: WarehouseConfig, kind: str, declared: set[str]
) -> ChildEnvironment:
    config = settings_override(config)
    module = warehouse_module(config)
    policy: ChildEnvironment = module.child_environment(kind, declared)
    if "benchmark_run_id" in config.settings:
        inherited = {"MARTS_URI", "BUILD_ARTIFACTS_URI"}
        inherited.add("MB_BENCHMARK_WAREHOUSE_CONFIG")
        if kind == "dlt_pipeline":
            inherited.update(module.BENCHMARK_ENVIRONMENT)
        return ChildEnvironment(frozenset(inherited), policy.supplied)
    return policy


def settings_override(config: WarehouseConfig) -> WarehouseConfig:
    override = os.environ.get("MB_BENCHMARK_WAREHOUSE_CONFIG")
    if override is None:
        if "benchmark_run_id" in config.settings:
            raise WarehouseError("benchmark_config")
        return config
    try:
        document = {
            "format": FORMAT,
            "name": "benchmark",
            "core": "0.1.0",
            "warehouse": json.loads(override),
            "secrets": {"provider": "env"},
            "schedules": [],
            "search": {"provider": "openai", "model": "unused"},
            "checks": {"off": []},
        }
        parsed = parse_stack(json.dumps(document)).warehouse
    except (ValueError, ProjectError):
        raise WarehouseError("benchmark_config") from None
    run_id = parsed.settings.get("benchmark_run_id")
    if parsed.type != config.type or not isinstance(run_id, str):
        raise WarehouseError("benchmark_config")
    refuse_unless_run_id(run_id)
    return parsed


def warehouse_module(config: WarehouseConfig) -> ModuleType:
    types = sorted(
        module.name
        for module in pkgutil.iter_modules(__path__)
        if module.name not in SUPPORT_MODULES
    )
    if config.type not in types:
        found = ", ".join(types) if types else "none"
        raise WarehouseError(
            f"stack.yml's warehouse type {config.type!r} has no module in "
            f"{__name__}; the types it has are: {found}"
        )
    return importlib.import_module(f"{__name__}.{config.type}")


def refuse_unknown_settings(config: WarehouseConfig, known: frozenset[str]) -> None:
    """Refuses a setting the warehouse type does not read, so a typo is not lost."""
    unknown = sorted(set(config.settings) - known)
    if unknown:
        raise WarehouseError(
            f"stack.yml's warehouse settings {', '.join(unknown)} mean nothing to "
            f"the {config.type} warehouse; it reads: {', '.join(sorted(known))}"
        )


def plain_setting(
    config: WarehouseConfig,
    name: str,
    pattern: str | None = None,
    *,
    allow_at: bool = False,
    code: str = "warehouse_setting_not_plain",
) -> str:
    value = config.settings.get(name)
    if pattern is None:
        pattern = r"[A-Za-z0-9_.:@-]+" if allow_at else r"[A-Za-z0-9_.:-]+"
    if not isinstance(value, str) or re.fullmatch(pattern, value) is None:
        raise WarehouseRefusal(
            code,
            field=f"warehouse.settings.{name}",
            value=value,
            rule=f"The setting must fully match {pattern} as a plain value.",
            suggestion="Use a literal warehouse identifier without template syntax.",
        )
    return value


def refuse_unless_run_id(run_id: str) -> None:
    if not RUN_ID.fullmatch(run_id):
        raise WarehouseError(
            f"{run_id!r} is not a run id; a run id is the run table's uuid, such "
            "as 0f8fad5b-d9cb-469f-a165-70867728950e"
        )


def threads(config: WarehouseConfig) -> int:
    value = config.settings.get("threads", 4)
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise WarehouseError(
            f"stack.yml's warehouse.settings.threads is {value!r}; it must be a "
            "whole number of at least 1"
        )
    return value


def environment(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise WarehouseError(
            f"{name} is not set; the warehouse reads it from the container's "
            "environment"
        )
    return value


def sync_directory(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def replace_file(path: Path, text: str, *, mode: int | None = None) -> None:
    """Commit a complete, durable copy without following a planted staging link."""
    staged = path.with_name(f".{path.name}.{uuid4()}.new")
    descriptor = os.open(
        staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
    )
    try:
        with os.fdopen(descriptor, "w") as output:
            output.write(text)
            output.flush()
            os.fchmod(output.fileno(), 0o644 if mode is None else mode)
            os.fsync(output.fileno())
        sync_directory(path.parent)
        os.replace(staged, path)
        sync_directory(path.parent)
    finally:
        staged.unlink(missing_ok=True)


def refuse_unsafe_serving_directory(path: Path, *, marts: Path | None = None) -> None:
    """Refuses a config directory a step could write: anfra trusts what it holds.

    Only a worker-owned directory in the old mode 0755, or one this call
    created, is repaired to 0750 and the worker's group. Any other mode, a
    config path that is itself a link, or a directory inside marts is refused
    before anything about it changes."""
    if not path.is_absolute() or ".." in path.parts:
        raise ServingDirectoryError(serving_directory_refusal({"path": str(path)}))
    try:
        resolved = path.resolve()
        if marts is not None and resolved.is_relative_to(marts.resolve()):
            try:
                measured: object = _measured(os.stat(resolved))
            except FileNotFoundError:
                measured = {"path": str(resolved)}
            raise ServingDirectoryError(serving_directory_refusal(measured))
    except (OSError, ValueError) as error:
        raise ServingDirectoryError(
            serving_directory_refusal(type(error).__name__)
        ) from error
    try:
        path.mkdir(parents=True, mode=0o700)
        created = True
    except FileExistsError:
        created = False
    except (OSError, ValueError) as error:
        raise ServingDirectoryError(
            serving_directory_refusal(type(error).__name__)
        ) from error
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except (OSError, ValueError) as error:
        raise ServingDirectoryError(
            serving_directory_refusal(type(error).__name__)
        ) from error
    try:
        info = os.fstat(descriptor)
        named = os.stat(resolved)
        # The folder held open must be the one the marts check resolved.
        if (info.st_dev, info.st_ino) != (named.st_dev, named.st_ino):
            raise ServingDirectoryError(serving_directory_refusal(_measured(info)))
        if info.st_uid == os.geteuid() and (
            created or stat.S_IMODE(info.st_mode) & ~stat.S_ISGID == 0o755
        ):
            if info.st_gid != os.getegid():
                os.fchown(descriptor, -1, os.getegid())
            os.fchmod(descriptor, SERVING_DIRECTORY_MODE)
            info = os.fstat(descriptor)
    except (OSError, ValueError) as error:
        raise ServingDirectoryError(
            serving_directory_refusal(type(error).__name__)
        ) from error
    finally:
        os.close(descriptor)
    if (
        info.st_uid != os.geteuid()
        or info.st_gid != os.getegid()
        or stat.S_IMODE(info.st_mode) != SERVING_DIRECTORY_MODE
    ):
        raise ServingDirectoryError(serving_directory_refusal(_measured(info)))


def _measured(info: os.stat_result) -> dict[str, object]:
    return {"owner": info.st_uid, "mode": f"{stat.S_IMODE(info.st_mode):04o}"}


def local_file_uri(name: str) -> Path:
    uri = os.environ.get(name, "")
    rule = "unset"
    try:
        if not uri:
            raise ValueError("unset")
        if any(ord(character) < 0x20 or ord(character) == 0x7F for character in uri):
            rule = "control"
            raise ValueError("control")
        rule = "host"
        parsed = urlparse(uri)
        if parsed.scheme != "file":
            rule = "scheme"
            raise ValueError("scheme")
        if parsed.netloc:
            raise ValueError("host")
        if "?" in uri:
            rule = "query"
            raise ValueError("query")
        if "#" in uri:
            rule = "fragment"
            raise ValueError("fragment")
        decoded = unquote(parsed.path)
        if "\0" in decoded:
            rule = "nul"
            raise ValueError("nul")
        path = Path(decoded)
        if not path.is_absolute():
            rule = "relative"
            raise ValueError("relative")
        if ".." in path.parts:
            rule = "parent"
            raise ValueError("parent")
        if not uri.startswith("file://"):
            rule = "scheme"
            raise ValueError("scheme")
        return path
    except (OSError, ValueError) as error:
        raise ServingDirectoryError(
            json.dumps(
                {
                    "code": LOCAL_URI_INVALID,
                    "field": name,
                    "value": rule,
                    "rule": (
                        "Use a file:// URI with an absolute path, no parent "
                        "traversal, host, query or fragment."
                    ),
                    "suggestion": "Set a file:// URI naming an absolute local folder.",
                }
            )
        ) from error


def refuse_unsafe_configured_serving_directory() -> None:
    """Check the worker's config volume before starting any warehouse's steps."""
    if "ANFRA_CONFIG_URI" in os.environ:
        refuse_unsafe_serving_directory(
            local_file_uri("ANFRA_CONFIG_URI"),
            marts=local_file_uri("MARTS_URI") if "MARTS_URI" in os.environ else None,
        )


def serving_directory_refusal(measured: object) -> str:
    return json.dumps(
        {
            "code": SERVING_DIRECTORY_UNSAFE,
            "field": "ANFRA_CONFIG_URI",
            "value": measured,
            "rule": (
                "Serving state must be outside marts, owned by the worker's uid "
                f"{os.geteuid()} and gid {os.getegid()} with mode 0750, so no "
                "step can write what anfra reads and no uid outside that group "
                "can read it."
            ),
            "suggestion": (
                "Use a fresh worker-owned config volume with mode 0750. "
                "Do not reuse untrusted serving files. "
                "See docs/operations/serving-state.md."
            ),
        }
    )


def environment_references(value: object, path: str) -> list[str]:
    """Where a value holds `${`, which anfra 0.25.0 expands from its environment."""
    if isinstance(value, str):
        return [path] if "${" in value else []
    if isinstance(value, dict):
        # yaml writes a key as it is, so a key is checked like a value.
        return [
            found
            for key, each in value.items()
            for found in [
                *environment_references(key, f"{path}.{key}"),
                *environment_references(each, f"{path}.{key}"),
            ]
        ]
    if isinstance(value, list | tuple):
        return [
            found
            for index, each in enumerate(value)
            for found in environment_references(each, f"{path}[{index}]")
        ]
    return []


def refuse_environment_references(data_source: dict[str, object]) -> None:
    """anfra reads ${NAME} in any value from its own environment and $${ as ${,
    so a value holding either would reach the warehouse as something else.
    Only the field is named: the value may come from a connection URL."""
    found = environment_references(data_source, f"data_sources.{DATA_SOURCE_NAME}")
    if found:
        raise WarehouseRefusal(
            DATA_SOURCE_ENVIRONMENT_REFERENCE,
            field=found[0],
            value=None,
            rule="A data source value never holds ${: anfra expands it.",
            suggestion=(
                f"Remove ${{ from the value behind {found[0]}, such as the "
                "warehouse's database name or user."
            ),
        )


def write_data_sources(out_dir: Path, data_source: dict[str, object]) -> None:
    """anfra's data-source file; it reads the file again on every request."""
    refuse_environment_references(data_source)
    out_dir.mkdir(parents=True, exist_ok=True)
    for name in ("data_sources.credential", "data_sources.template.yml"):
        (out_dir / name).unlink(missing_ok=True)
    document = {"data_sources": {DATA_SOURCE_NAME: data_source}}
    # The worker shares its gid with steps, but only its uid may write config.
    replace_file(
        out_dir / DATA_SOURCES_FILE,
        yaml.safe_dump(document, sort_keys=False),
        mode=SERVING_FILE_MODE,
    )


def write_image_data_sources(out_dir: Path, config: WarehouseConfig) -> None:
    """Package a credential-free source and its runtime reader marker."""
    module = warehouse_module(config)
    if not hasattr(module, "write_image_data_source") or not callable(
        module.write_image_data_source
    ):
        raise WarehouseError(
            f"the {config.type} warehouse cannot bake a data source into an image"
        )
    module.write_image_data_source(config, out_dir)


def image_data_source(config: WarehouseConfig) -> dict[str, object]:
    """Build a password-free image data source for the configured warehouse."""
    module = warehouse_module(config)
    if not hasattr(module, "image_data_source") or not callable(
        module.image_data_source
    ):
        raise WarehouseError(
            f"the {config.type} warehouse cannot bake a data source into an image"
        )
    result = module.image_data_source(config)
    if not isinstance(result, dict):
        raise WarehouseError(
            f"the {config.type} warehouse returned an invalid image data source"
        )
    data_source: dict[str, object] = {}
    for key, value in result.items():
        if not isinstance(key, str):
            raise WarehouseError(
                f"the {config.type} warehouse returned an invalid image data source"
            )
        data_source[key] = value
    return data_source


def refuse_credential_in_image_build(variables: Sequence[str]) -> None:
    """An image build holds no warehouse credential."""
    for name in variables:
        if name in os.environ:
            raise WarehouseRefusal(
                IMAGE_BUILD_HOLDS_CREDENTIAL,
                field=name,
                value=None,
                rule=f"{name} is set while an image data source is built.",
                suggestion=(
                    f"Unset {name}; an image build needs no warehouse credential."
                ),
            )


def model_layer(fqn: Sequence[str]) -> str | None:
    return next(
        (part for part in fqn[1:-1] if part in ("staging", "intermediate", "marts")),
        None,
    )


def manifest_mart_nodes(
    manifest: Mapping[str, object] | None, *, materialized: str | None = None
) -> dict[str, str]:
    """The root project's marts in manifest, alias by unique_id."""
    if manifest is None:
        raise WarehouseError(
            "publish_manifest_required: supply the successful run manifest"
        )
    nodes, metadata = manifest.get("nodes"), manifest.get("metadata")
    if not isinstance(nodes, Mapping) or not isinstance(metadata, Mapping):
        raise WarehouseError("publish_manifest_invalid")
    marts = {}
    for unique_id, node in nodes.items():
        if not isinstance(node, Mapping):
            raise WarehouseError("publish_manifest_invalid")
        fqn, config = node.get("fqn"), node.get("config")
        if (
            node.get("resource_type") == "model"
            and node.get("package_name") == metadata.get("project_name")
            and isinstance(fqn, (list, tuple))
            and model_layer(fqn) == "marts"
            and isinstance(config, Mapping)
            and config.get("materialized") != "ephemeral"
            and (materialized is None or config.get("materialized") == materialized)
        ):
            name = node.get("alias")
            if (
                not isinstance(name, str)
                or not name
                or any(part in name for part in ("/", "\\", "\x00"))
            ):
                raise WarehouseError("publish_manifest_invalid")
            marts[str(unique_id)] = name
    return marts


def manifest_marts(
    manifest: Mapping[str, object] | None, *, materialized: str | None = None
) -> tuple[str, ...]:
    return tuple(
        sorted(set(manifest_mart_nodes(manifest, materialized=materialized).values()))
    )


def prepare_sync_inputs(config: WarehouseConfig) -> None:
    """Install the reviewed file reader's ACL before any build or sync claim."""
    if config.type == "postgres":
        return
    if config.type != "duckdb":
        raise WarehouseError("export_permissions")
    import sys

    from metrics_book_runner.identity import run_child
    from metrics_book_runner.warehouses.duckdb import (
        close_unpublished_inputs,
        input_permissions,
        warehouse,
    )

    store = warehouse(config)
    with store.serving_lock():
        from metrics_book_runner.warehouses.duckdb import install_published_input_acl

        install_published_input_acl(store.marts, default_only=True)
        preserved = {
            run
            for run in (
                *store._served(),
                *store._retired(),
                store._manifest_current(),
            )
            if run is not None
        }
        entry_count = close_unpublished_inputs(store.marts, served=preserved)
        result = run_child(
            [
                sys.executable,
                "-I",
                "-c",
                "import json,sys; from pathlib import Path; "
                "from metrics_book_runner.warehouses.duckdb import "
                "close_unpublished_inputs; "
                "from metrics_book_runner.warehouses import WarehouseError\n"
                "try:\n close_unpublished_inputs(Path(sys.argv[1]),verify=True)\n"
                "except WarehouseError as error:\n"
                " print(json.dumps(vars(error))); sys.exit(1)",
                str(store.marts),
            ],
            environment={"PATH": os.defpath},
            timeout=60 + entry_count,
        )
        if result.returncode != 0:
            details = json.loads(result.stdout) if result.stdout else {}
            if details.get("field") is not None:
                raise WarehouseError("export_permissions", **details)
            raise input_permissions(store.marts, store.marts.stat().st_uid)
        install_published_input_acl(store.marts)
