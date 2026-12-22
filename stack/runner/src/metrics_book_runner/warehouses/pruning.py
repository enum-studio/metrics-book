"""Quoted, restrictive drops authorized only by the project's reviewed list."""

import base64
import json
import re
import zlib
from abc import ABC, abstractmethod
from collections.abc import Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from graphlib import CycleError, TopologicalSorter
from pathlib import Path
from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Literal

import duckdb
import psycopg
from psycopg.sql import SQL, Identifier

from metrics_book.output.codes import (
    PARTIAL_BUILD_UNSUPPORTED,
    PIPELINES_SETTINGS_INVALID,
)
from metrics_book.project.warehouse_drops import DropEntry, validate_names
from metrics_book_runner import records
from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.warehouses import (
    EngineLimit,
    PrunePlan,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.model_preview import (
    ModelPreviewRelation,
    PreviewRows,
)
from metrics_book_runner.warehouses.model_profile import ModelProfile

if TYPE_CHECKING:
    from metrics_book_runner.context import JobContext

Relation = tuple[str, str]


@dataclass(frozen=True)
class Catalog:
    relations: Mapping[Relation, str]
    dependencies: Mapping[Relation, frozenset[Relation]]
    schemas: frozenset[str] = frozenset()
    definitions: Mapping[Relation, str] = field(default_factory=dict)
    created_at: Mapping[Relation, datetime | None] = field(default_factory=dict)


def metadata_last_key(relation: Relation, catalog: Catalog) -> bool:
    return (
        catalog.relations[relation] == "table"
        and relation[1].casefold() == "_dlt_version"
    )


@dataclass(frozen=True)
class PruneAttempt:
    first_attempt_at: datetime
    remaining_statements: tuple[str, ...]


class PruneBlockerError(WarehouseError):
    def __init__(self, reason: str, object: str) -> None:
        super().__init__(reason)
        self.object = object


class PruneMetadataError(PruneBlockerError):
    def __init__(self, schema: str) -> None:
        super().__init__("prune_metadata", schema + "._dlt_version")


class PruneApplyError(WarehouseError):
    """Completed calls returned successfully; the failed call may have landed."""

    def __init__(self, error: Exception) -> None:
        reason = (
            error.code
            if isinstance(error, WarehouseRefusal)
            else str(error)
            if isinstance(error, WarehouseError)
            else "prune_apply_uncertain"
        )
        super().__init__(reason)


def prune_exclusion(error: WarehouseError, entry_id: str) -> tuple[str, str]:
    if isinstance(error, WarehouseRefusal):
        return error.code, str(error.value)
    return str(error), error.object if isinstance(
        error, PruneBlockerError
    ) else entry_id


def freeze(value: Any) -> Any:
    if isinstance(value, Mapping):
        return MappingProxyType({key: freeze(item) for key, item in value.items()})
    if isinstance(value, (list, tuple)):
        return tuple(freeze(item) for item in value)
    return value


def reference_text(value: object) -> str:
    # dbt field labels are structure; nested project keys remain part of the text.
    payload = tuple(value.values()) if isinstance(value, Mapping) else value
    encoded = json.dumps(payload, ensure_ascii=False, default=dict)
    return "\n".join(
        json.loads(text) for text in re.findall(r'"(?:[^"\\]|\\.)*"', encoded)
    ).casefold()


def mentions(name: str, text: str) -> bool:
    # Preserve identifiers across quotes and physical line continuations.
    text = text.casefold()
    joined = text.replace("\\\n", "").replace('"', "").replace("`", "")
    separated = re.sub(r'\$(?:[^\W\d]\w*)?\$|\\[a-z]|["`]', " ", text)
    pieces: list[str] = []
    start = 0
    while (opening := separated.find("{#", start)) >= 0:
        closing = separated.find("#}", opening + 2)
        if closing < 0:
            break
        pieces.append(separated[start:opening])
        start = closing + 2
    pieces.append(separated[start:])
    uncommented = "".join(pieces)
    pattern = r"(?<![a-z0-9_$])" + re.escape(name.casefold()) + r"(?![a-z0-9_$])"
    return any(
        re.search(pattern, value) is not None
        for value in (joined, separated, uncommented)
    )


def manifest_nodes(manifest: Mapping[str, object]) -> list[Mapping[str, object]]:
    result: list[Mapping[str, object]] = []
    for section in ("nodes", "sources", "disabled"):
        entries = manifest.get(section, {} if section == "disabled" else None)
        if not isinstance(entries, Mapping):
            raise WarehouseError("prune_manifest")
        for value in entries.values():
            for node in value if isinstance(value, (list, tuple)) else [value]:
                if not isinstance(node, Mapping):
                    raise WarehouseError("prune_manifest")
                result.append(node)
    return result


class PruningWarehouse(ABC):
    _run_connection: records.Connection | None = None
    _run_id = ""
    prune_driver_errors: tuple[type[Exception], ...] = (duckdb.Error, psycopg.Error)
    prune_transactional = True
    prune_keep_schemas = False

    if TYPE_CHECKING:

        def dbt_target(self) -> dict[str, object]: ...

    def dbt_catalog_target(self, scratch: Path) -> dict[str, object]:
        """The target of a compile that builds nothing; scratch is its own
        folder, for a warehouse that has to attach something empty."""
        return self.dbt_target()

    def read_model_previews(
        self,
        relations: Mapping[str, ModelPreviewRelation],
        milliseconds: dict[str, int] | None = None,
    ) -> dict[str, PreviewRows]:
        return {}

    def defined_functions(self) -> frozenset[str] | None:
        """The names of the functions and macros defined in the warehouse, which
        are not its built-in ones. None when the adapter cannot say, and then no
        model is proved for a preview."""
        return None

    def profile_model(self, relation: ModelPreviewRelation) -> ModelProfile | None:
        """Cloud adapters require a priced policy before they can scan a model."""
        return None

    def monitor_child(self, kind: str) -> WarehouseChildMonitor | None:
        """Local warehouse children do not use the cloud allowance."""
        return None

    def engine_limit_mib(self, kind: str) -> EngineLimit | None:
        """Only a warehouse that runs inside the jobs container has a limit."""
        return None

    def create_unpublished_views(self, manifest_path: Path) -> None:
        """Cloud adapters leave unpublished views absent until their first publish."""
        return None

    def serving_catalog_missing(self) -> bool:
        """Cloud adapters have no local serving catalog to recover."""
        return False

    def refuse_unbuilt_marts(self, manifest: Mapping[str, object]) -> None:
        return None

    def build_disks(self) -> tuple[Path, ...]:
        """The local disks a build writes, which the floor watches while dbt runs
        (docs/specs/2026-12-09-ducklake-marts.md, D14); a database has none."""
        return ()

    def clear_stale_build(self) -> None:
        """Before the load's and the build's floor checks: a warehouse whose steps
        work beside its lake removes what a killed one left there."""
        return None

    def prepare_lake(self, context: "JobContext") -> None:
        """Before the build: a warehouse that builds in a lake restores it."""
        return None

    def maintain_lake(self, context: "JobContext") -> None:
        """After the build: a warehouse that builds in a lake compacts it."""
        return None

    def dlt_lake_destination(self, held_bytes: int = 0) -> Any:
        self.refuse_unsafe_raw_lake()

    def refuse_unsafe_raw_lake(self) -> None:
        raise WarehouseRefusal(
            PIPELINES_SETTINGS_INVALID,
            field="store",
            value="lake",
            rule="Only the duckdb warehouse keeps raw tables in a lake.",
            suggestion="Remove store from the pipeline's pipeline.yml.",
        )

    def refuse_moved_raw(self, schema: str, *, in_lake: bool) -> None:
        return None

    def refuse_unreadable_served_generation(self) -> None:
        """Before a chain loads: a warehouse that builds in a lake refuses when the
        served generation it would start from cannot be read."""
        return None

    def refuse_partial_build(self) -> None:
        """A build of part of the project needs the marts dbt skips carried into
        the run's generation; a warehouse that cannot do that refuses one."""
        raise WarehouseRefusal(
            PARTIAL_BUILD_UNSUPPORTED,
            field="args.select",
            value=getattr(self, "type", None),
            rule="This warehouse serves only marts the run itself built, so a "
            "run builds the whole project.",
            suggestion="Run the chain without select or exclude.",
        )

    @abstractmethod
    def dlt_read_destination(self) -> Any: ...

    def source_tables(self, packages: list[str]) -> object:
        from metrics_book_runner.catalog.sources import destination_tables

        return destination_tables(self.dlt_read_destination(), packages)

    def bind_run(self, connection: records.Connection, run_id: str) -> None:
        self._run_connection, self._run_id = connection, run_id

    def confirm_prune_locks(self) -> records.Connection:
        connection = self._run_connection
        if connection is None:
            raise WarehouseError("prune_locks")
        try:
            locked = holds_run_locks(connection, self._run_id, build_only=True)
        except psycopg.Error as error:
            raise WarehouseError("prune_locks") from error
        if not locked:
            raise WarehouseError("prune_locks")
        return connection

    @contextmanager
    def generation_prune(self, run_id: str | tuple[str, ...]) -> Iterator[bool]:
        connection = self.confirm_prune_locks()
        yielded = False
        try:
            # Keep the application's exclusion lock until physical deletion ends.
            with connection.transaction():
                run_ids = (run_id,) if isinstance(run_id, str) else run_id
                values: list[str | None] = list(run_ids) or [None]
                row = connection.execute(
                    "select bool_or(public.sync_generation_leased(id)) "
                    "from unnest(%s::uuid[]) as generations(id)",
                    (values,),
                ).fetchone()
                yielded = True
                yield row == (False,)
        except psycopg.errors.LockNotAvailable:
            if yielded:
                raise
            yield False

    @abstractmethod
    def prune_session(self, *, write: bool) -> AbstractContextManager[Any]: ...

    @abstractmethod
    def prune_schema_exists(self, connection: Any, schema: str) -> bool: ...

    @abstractmethod
    def prune_catalog(
        self, connection: Any, *, resolve_dependencies: bool = True
    ) -> Catalog: ...

    def prune_drop(self, connection: Any, statement: str) -> None:
        connection.execute(statement)

    def prune_lock(self, connection: Any, plan: PrunePlan) -> None:
        self.confirm_prune_locks()

    def prune_order(
        self, ordered: tuple[Relation, ...], catalog: Catalog
    ) -> tuple[Relation, ...]:
        if self.prune_transactional:
            return ordered
        # Keep dlt's authorization metadata until every other table is gone.
        return tuple(
            sorted(ordered, key=lambda relation: metadata_last_key(relation, catalog))
        )

    def prune_mentions(self, name: str, definition: str) -> bool:
        return mentions(name, definition)

    def prune_clock(self, connection: Any) -> datetime:
        raise WarehouseError("prune_time_unreadable")

    def prune_created_at(self, connection: Any, relation: Relation) -> datetime | None:
        raise WarehouseError("prune_time_unreadable")

    def prune_retry(self, connection: Any, entry_id: str) -> PruneAttempt | None:
        """Read the immutable cutoff and latest progress, never replay old SQL."""
        records_connection = self.confirm_prune_locks()
        try:
            rows = records_connection.execute(
                "SELECT s.detail FROM run_step s JOIN run r ON r.id=s.run_id "
                "WHERE s.kind='prune' AND s.detail->>'id'=%s AND r.trigger <> 'bench' "
                "AND s.name='prune outcome' AND s.detail ? 'state' "
                "ORDER BY s.id",
                (entry_id,),
            ).fetchall()
            if not rows:
                return None
            detail = rows[-1][0]
            cutoff = datetime.fromisoformat(rows[0][0]["first_attempt_at"])
            if (
                cutoff.tzinfo is None
                or detail.get("state") != "ready"
                or detail.get("first_attempt_at") != cutoff.isoformat()
                or detail.get("outcome") != "waiting"
            ):
                raise ValueError("uncertain progress")
            remaining = detail["remaining_statements"]
            if not isinstance(remaining, list) or not all(
                isinstance(statement, str) for statement in remaining
            ):
                raise ValueError("invalid progress")
            if cutoff > self.prune_clock(connection):
                raise WarehouseRefusal(
                    "prune_future_cutoff",
                    field="run_step.detail.first_attempt_at",
                    value=cutoff.isoformat(),
                    rule="The cutoff must not exceed the warehouse clock.",
                    suggestion="Correct the warehouse clock or restore the original "
                    "checkpoint after inspection.",
                )
            return PruneAttempt(cutoff, tuple(remaining))
        except self.prune_driver_errors as error:
            raise WarehouseError("prune_time_unreadable") from error
        except (
            psycopg.Error,
            ValueError,
            KeyError,
            TypeError,
            AttributeError,
        ) as error:
            raise PruneBlockerError("prune_retry_record", entry_id) from error

    def prune_checkpoint(
        self,
        plan: PrunePlan,
        attempt: PruneAttempt,
        completed: int,
        *,
        state: str,
        error: WarehouseError | None = None,
    ) -> None:
        connection = self._run_connection
        if connection is None:
            raise WarehouseError("prune_locks")
        if error is None:
            self.confirm_prune_locks()
        # Failed bookkeeping grants no permission. Preserve it even after lock loss.
        records.insert_step(
            connection,
            run_id=self._run_id,
            name="prune outcome",
            kind="prune",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="failed" if error else "passed",
            detail={
                "id": plan.entry.id,
                "outcome": "waiting",
                "state": state,
                "first_attempt_at": attempt.first_attempt_at.isoformat(),
                "completed_statements": plan.statements[:completed],
                "remaining_statements": plan.statements[completed:],
                "failed_statement": (
                    plan.statements[completed]
                    if completed < len(plan.statements)
                    and (error or state == "in_flight")
                    else None
                ),
                "exclusions": (
                    [{"reason": str(error), "object": plan.entry.id}] if error else []
                ),
            },
        )

    def prune_check_created(
        self, created: datetime | None, cutoff: datetime, relation: Relation
    ) -> None:
        if created is None or created.tzinfo is None or created > cutoff:
            raise PruneBlockerError("prune_created_after_attempt", ".".join(relation))

    def prune_drop_statement(
        self, kind: Literal["view", "table", "schema"], relation: tuple[str, ...]
    ) -> str:
        template = {
            "view": SQL("DROP VIEW IF EXISTS {} RESTRICT"),
            "table": SQL("DROP TABLE IF EXISTS {} RESTRICT"),
            "schema": SQL("DROP SCHEMA IF EXISTS {} RESTRICT"),
        }[kind]
        return template.format(Identifier(*relation)).as_string()

    def dlt_version_query(self, schema: str) -> str:
        return (
            SQL('SELECT "schema" FROM {} ORDER BY version DESC LIMIT 1')
            .format(Identifier(schema, "_dlt_version"))
            .as_string()
        )

    def dlt_tables(self, connection: Any, schema: str, catalog: Catalog) -> set[str]:
        if catalog.relations.get((schema, "_dlt_version")) != "table":
            return set()
        return self.stored_dlt_tables(connection, schema)

    def stored_dlt_tables(
        self, connection: Any, schema: str, *, query: str | None = None
    ) -> set[str]:
        try:
            rows = connection.execute(
                self.dlt_version_query(schema) if query is None else query
            ).fetchall()
        except self.prune_driver_errors as error:
            raise PruneMetadataError(schema) from error
        if not rows:
            return set()
        try:
            text = rows[0][0]
            document = json.loads(
                text
                if text.lstrip().startswith("{")
                else zlib.decompress(base64.b64decode(text, validate=True))
            )
            tables = document["tables"]
            if not isinstance(tables, dict) or not all(
                isinstance(name, str) for name in tables
            ):
                return set()
            return set(tables)
        except (ValueError, TypeError, AttributeError, KeyError, zlib.error):
            # Invalid metadata grants nothing. Every unnamed actual table blocks.
            return set()

    def plan_prune(
        self,
        entry: DropEntry,
        current: Mapping[str, object],
        active_pipelines: frozenset[str],
    ) -> PrunePlan:
        current = freeze(current)
        try:
            with self.prune_session(write=False) as connection:
                return self.make_prune_plan(
                    connection, entry, current, active_pipelines
                )
        except WarehouseError as error:
            if str(error) == "prune_locks":
                raise
            return PrunePlan(
                entry,
                (),
                (),
                (prune_exclusion(error, entry.id),),
                current,
                active_pipelines,
            )

    def make_prune_plan(
        self,
        connection: Any,
        entry: DropEntry,
        current: Mapping[str, object],
        active_pipelines: frozenset[str],
    ) -> PrunePlan:
        self.confirm_prune_locks()
        validate_names(entry)
        unreadable = current.get("unreadable_files", ())
        if not isinstance(unreadable, (list, tuple)):
            raise WarehouseError("prune_manifest")
        exclusions: set[tuple[str, str]] = {
            ("prune_project_file", str(path)) for path in unreadable
        }
        schemas = set(entry.schemas)
        requested = set(entry.relations)
        for schema in schemas | {s for s, _ in requested if s.startswith("raw_")}:
            if schema == "raw_records" and schema not in schemas:
                published = current.get("published_record_types")
                if not isinstance(published, (list, tuple)):
                    exclusions.add(("prune_manifest", schema))
                elif any(name in published for s, name in requested if s == schema):
                    exclusions.add(("prune_installed", schema))
                continue
            if schema[4:].casefold() in {p.casefold() for p in active_pipelines}:
                exclusions.add(("prune_installed", schema))
        nodes = manifest_nodes(current)
        macros = current.get("macros")
        if not isinstance(macros, Mapping):
            raise WarehouseError("prune_manifest")
        texts = [
            (
                str(node.get("unique_id", node.get("name", "unknown node"))),
                reference_text(node),
            )
            for node in nodes
        ]
        metadata = current.get("metadata")
        adapter_type = (
            metadata.get("adapter_type") if isinstance(metadata, Mapping) else None
        )
        ignored_packages = {"dbt"}
        if isinstance(adapter_type, str):
            ignored_packages.add("dbt_" + adapter_type)
        for key, macro in macros.items():
            if not isinstance(macro, Mapping):
                raise WarehouseError("prune_manifest")
            package = macro.get("package_name")
            if isinstance(package, str) and package in ignored_packages:
                continue
            texts.append((str(key), reference_text(macro)))
        project_files = current.get("project_files", {})
        if not isinstance(project_files, Mapping):
            raise WarehouseError("prune_manifest")
        texts.extend(
            (str(path), reference_text(text)) for path, text in project_files.items()
        )
        for owner, text in texts:
            unicode_identifier = re.search(
                r"""(?<![\w$'"%-])u&["']""", text
            ) is not None or (
                re.search(r"""(?<![\w$'"%-])e'""", text) is not None and "\\" in text
            )
            for target_schema, target_name in requested:
                if unicode_identifier or mentions(target_name, text):
                    exclusions.add(
                        (
                            "prune_unicode_identifier"
                            if unicode_identifier
                            else "prune_current_sql",
                            target_schema + "." + target_name + " <- " + owner,
                        )
                    )
            for target_schema in schemas:
                if unicode_identifier or mentions(target_schema, text):
                    exclusions.add(
                        (
                            "prune_unicode_identifier"
                            if unicode_identifier
                            else "prune_current_sql",
                            target_schema + " <- " + owner,
                        )
                    )
        if connection is None:
            return PrunePlan(
                entry, (), (), tuple(sorted(exclusions)), current, active_pipelines
            )
        try:
            catalog = self.prune_catalog(connection)
        except WarehouseError as error:
            if str(error) == "prune_locks":
                raise
            return PrunePlan(
                entry,
                (),
                (),
                (prune_exclusion(error, entry.id),),
                current,
                active_pipelines,
            )
        for dependent, definition in catalog.definitions.items():
            if dependent in requested or dependent[0] in schemas:
                continue
            if any(
                self.prune_mentions(name, definition) for _, name in requested
            ) or any(self.prune_mentions(schema, definition) for schema in schemas):
                exclusions.add(("prune_dependent", ".".join(dependent)))
        for actual_schema in catalog.schemas:
            if any(
                actual_schema != schema
                and actual_schema.casefold() == schema.casefold()
                for schema in schemas
            ):
                exclusions.add(("prune_case_mismatch", actual_schema))
        for actual in catalog.relations:
            if any(
                actual != relation
                and tuple(p.casefold() for p in actual)
                == tuple(p.casefold() for p in relation)
                for relation in requested
            ):
                exclusions.add(("prune_case_mismatch", ".".join(actual)))
        targets = requested & catalog.relations.keys()
        for schema in schemas:
            allowed = self.dlt_tables(connection, schema, catalog)
            for relation, kind in catalog.relations.items():
                if relation[0] != schema:
                    continue
                if kind != "table" or (
                    relation not in requested and relation[1] not in allowed
                ):
                    exclusions.add(("prune_unlisted_object", ".".join(relation)))
                targets.add(relation)
        for dependent, dependencies in catalog.dependencies.items():
            if dependencies & targets and dependent not in targets:
                exclusions.add(("prune_dependent", ".".join(dependent)))
        graph = {
            r: catalog.dependencies.get(r, frozenset()) & targets
            for r in sorted(targets)
        }
        try:
            ordered = tuple(reversed(tuple(TopologicalSorter(graph).static_order())))
        except CycleError:
            exclusions.add(("prune_dependent", entry.id))
            ordered = ()
        ordered = self.prune_order(ordered, catalog)
        statements: list[str] = []
        if not exclusions:
            for relation in ordered:
                kind = catalog.relations[relation]
                if kind not in ("view", "table"):
                    exclusions.add(("prune_unlisted_object", ".".join(relation)))
                    break
                statements.append(
                    self.prune_drop_statement(
                        "view" if kind == "view" else "table", relation
                    )
                )
            statements.extend(
                self.prune_drop_statement("schema", (s,))
                for s in sorted(schemas)
                if not self.prune_keep_schemas
                and self.prune_schema_exists(connection, s)
            )
        if not exclusions and not self.prune_transactional:
            attempt = self.prune_retry(connection, entry.id)
            if attempt is not None:
                if set(statements) - set(attempt.remaining_statements):
                    exclusions.add(("prune_retry_widened", entry.id))
                else:
                    for relation in ordered:
                        self.prune_check_created(
                            catalog.created_at.get(relation),
                            attempt.first_attempt_at,
                            relation,
                        )
        return PrunePlan(
            entry,
            ordered,
            () if exclusions else tuple(statements),
            tuple(sorted(exclusions)),
            current,
            active_pipelines,
        )

    def apply_prune(self, plan: PrunePlan) -> None:
        driver_errors: tuple[type[Exception], ...] = (
            WarehouseError,
            *self.prune_driver_errors,
            OSError,
        )
        with self.prune_session(write=True) as connection:
            self.prune_lock(connection, plan)
            refreshed = self.make_prune_plan(
                connection, plan.entry, plan.current, plan.active_pipelines
            )
            if refreshed.exclusions or refreshed.statements != plan.statements:
                raise WarehouseError("prune_changed")
            attempt = None
            completed = 0
            try:
                if not self.prune_transactional:
                    attempt = self.prune_retry(connection, plan.entry.id)
                    if attempt is None:
                        cutoff = self.prune_clock(connection)
                        if not isinstance(cutoff, datetime) or cutoff.tzinfo is None:
                            raise WarehouseError("prune_time_unreadable")
                        attempt = PruneAttempt(cutoff, plan.statements)
                        self.prune_checkpoint(plan, attempt, 0, state="ready")
                for index, statement in enumerate(refreshed.statements):
                    self.confirm_prune_locks()
                    if attempt is not None:
                        relation = refreshed.relations[index]
                        self.prune_check_created(
                            self.prune_created_at(connection, relation),
                            attempt.first_attempt_at,
                            relation,
                        )
                        self.prune_checkpoint(
                            plan, attempt, completed, state="in_flight"
                        )
                    self.prune_drop(connection, statement)
                    completed = index + 1
                    if attempt is not None:
                        self.prune_checkpoint(plan, attempt, completed, state="ready")
            except driver_errors as error:
                if self.prune_transactional:
                    raise
                if attempt is None:
                    if isinstance(error, WarehouseError):
                        raise
                    raise WarehouseError("prune_time_unreadable") from error
                failure = PruneApplyError(error)
                if self._run_connection is not None and not (
                    self._run_connection.closed or self._run_connection.broken
                ):
                    self.prune_checkpoint(
                        plan, attempt, completed, state="ready", error=failure
                    )
                raise failure from error
