"""One warehouse made of two: a cloud warehouse builds, and DuckDB serves (D2 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

dlt loads and dbt builds in the build half, and the run's finished marts are then
copied into the DuckLake on this server, which the serve half seals, publishes and
rolls back as it does for a project that builds on DuckDB. Every method says which
half answers. Neither half is made before something asks it: a load has no path of
the marts, and a sync has no cloud credential.
"""

import json
import time
from collections.abc import Callable, Collection, Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import cached_property
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import UUID

from metrics_book.output.codes import (
    BUILD_SERVED_MART_MISSING,
    COPY_TYPE_REFUSED,
    PROJECT_UNUSABLE,
)
from metrics_book.project import WarehouseConfig, parse_yaml
from metrics_book.project.bigquery_types import lake_type
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.artifacts import ArtifactError, read_bundle, read_json
from metrics_book_runner.context import JobContext, end_step_processes
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import (
    EngineLimit,
    OrphanAnswer,
    PrunedGenerations,
    PrunePlan,
    QueryPlan,
    StorageReport,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    cloud_sql,
    manifest_mart_nodes,
    manifest_marts,
    plain_setting,
)
from metrics_book_runner.warehouses.cloud_source import Partition
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse, MartsOrigin
from metrics_book_runner.warehouses.duckdb import warehouse as duckdb_warehouse
from metrics_book_runner.warehouses.run_schemas import (
    replay_publications,
    run_schema,
)

if TYPE_CHECKING:
    from dlt.common.destination import Destination, TLoaderFileFormat

    from metrics_book_runner.warehouses.bigquery import BigQueryWarehouse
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

# The step that says what a build started from, or why it could not start.
PREPARE_STEP = "start from served marts"
NO_RUN = str(UUID(int=0))
# The newest build of a commit that kept its manifest, whatever became of the run.
SAME_COMMIT = """
select s.run_id::text from run_step s join run r on r.id = s.run_id
where r.git_sha = %s and r.trigger <> 'bench' and s.kind = 'dbt_build'
  and s.name = 'dbt build' and s.detail ? 'artifact_sha256'
order by s.id desc limit 1
"""


@dataclass(frozen=True)
class Start:
    """The served run whose marts a run's build was started from, and the build
    half's partitions of each one it copied, and the table's own time, as they were
    before dbt."""

    run_id: str
    served_run: str | None
    partitions: Mapping[str, Mapping[str, Partition]]
    modified: Mapping[str, datetime | None]


def contract_type(declared: str) -> str:
    """DuckDB's name for a type of a mart contract, which is BigQuery's."""
    found = lake_type(declared)
    if found is None:
        raise WarehouseRefusal(
            COPY_TYPE_REFUSED,
            field="data_type",
            value=declared,
            rule="A mart's contract names only types the marts lake can hold.",
            suggestion="Run mb check: it names the column and the cast to use.",
        )
    return found.lower()


def serve_half(config: WarehouseConfig) -> DuckdbWarehouse:
    """DuckDB with its own defaults: a cloud project has no setting for it."""
    project = plain_setting(config, "project")
    return duckdb_warehouse(
        WarehouseConfig("duckdb", {}),
        MartsOrigin(lambda run_id: (project, run_schema(run_id)), contract_type),
    )


def dbt_datasets(
    manifest: Mapping[str, Any],
    building: Collection[str],
    project: str,
    *,
    store_failures: bool,
) -> set[str]:
    """Every dataset dbt makes sure of before it builds these nodes: that of each
    one it makes a relation for (dbt's GraphRunnableTask.get_model_schemas). A test
    is one when it keeps its failing rows, by its own setting or the project's."""
    datasets = set()
    for unique_id in building:
        node = manifest["nodes"].get(unique_id) or (
            manifest.get("functions") or {}
        ).get(unique_id)
        if node is None:
            # A unit test, which builds in the dataset of the model it tests.
            continue
        config = node.get("config") or {}
        if config.get("materialized") == "ephemeral" or (
            node["resource_type"] == "test"
            and not (config.get("store_failures") or store_failures)
        ):
            continue
        if node.get("database") != project:
            raise WarehouseRefusal(
                "publish_foreign_marts",
                field=f"nodes.{unique_id}.database",
                value=node.get("database"),
                rule=f"dbt builds only in the Google Cloud project {project}, in "
                "datasets the core makes for the owner alone.",
                suggestion=f"Remove the database or project setting of {unique_id}.",
            )
        datasets.add(str(node.get("schema")))
    return datasets


def keeps_rows(
    manifest: Mapping[str, object], *, full_refresh: bool
) -> tuple[str, ...]:
    """The incremental marts dbt adds to. It builds the others from nothing: a
    mart's own `full_refresh` decides, and the run's where it has none (dbt's
    should_full_refresh)."""
    nodes: Any = manifest["nodes"]
    kept = []
    for unique_id, name in manifest_mart_nodes(
        manifest, materialized="incremental"
    ).items():
        own = (nodes[unique_id].get("config") or {}).get("full_refresh")
        if not (full_refresh if own is None else own):
            kept.append(name)
    return tuple(kept)


def sort_keys(manifest: Mapping[str, Any]) -> dict[str, tuple[str, ...]]:
    """Each mart's `sorted_by`, which is a column, several with commas or a list."""
    keys = {}
    for unique_id, name in manifest_mart_nodes(manifest).items():
        value = (manifest["nodes"][unique_id].get("config") or {}).get("sorted_by")
        parts = value if isinstance(value, list) else [value or ""]
        keys[name] = tuple(
            column.strip()
            for part in parts
            for column in str(part).split(",")
            if column.strip()
        )
    return keys


class CloudBuildWarehouse:
    def __init__(self, config: WarehouseConfig) -> None:
        self.type = config.type
        self.config = config
        self._run: tuple[Connection, str] | None = None
        self._start: Start | None = None

    @cached_property
    def build(self) -> "BigQueryWarehouse":
        from metrics_book_runner.warehouses.bigquery import warehouse

        half = warehouse(self.config)
        if self._run is not None:
            half.bind_run(*self._run)
        return half

    @cached_property
    def serve(self) -> DuckdbWarehouse:
        half = serve_half(self.config)
        if self._run is not None:
            half.bind_run(*self._run)
        return half

    def bind_run(self, connection: Connection, run_id: str) -> None:
        self._run = connection, run_id
        for name in ("build", "serve"):
            if name in self.__dict__:
                getattr(self, name).bind_run(connection, run_id)

    @contextmanager
    def _asking_the_cloud(self) -> Iterator[None]:
        """A failed request of the build half, as an error the jobs know."""
        try:
            yield
        except self.build.provider_errors as error:
            raise WarehouseError(f"{type(error).__name__}: {error}") from error

    # What a run starts from, and how its marts get to this server.

    def prepare_load(self, schemas: Collection[str]) -> None:
        if schemas:
            with self._asking_the_cloud():
                self.build.prepare_datasets(self.build._run_id, (), schemas)

    def refuse_unreadable_served_generation(self, context: JobContext) -> None:
        """The serve half's check, then whether what a build adds to is still there.
        No project is parsed yet, so it asks only about a commit that a run built
        before. prepare_lake asks again, always, with the parsed project."""
        self.serve.refuse_unreadable_served_generation(context)
        manifest = self._recorded_manifest(context)
        if manifest is None:
            return
        served = self.serve.current_run()
        models = self._to_copy(context, served, manifest)
        if served is not None:
            with self._asking_the_cloud():
                self.build.refuse_missing_served_marts(served, models)

    def _recorded_manifest(self, context: JobContext) -> Mapping[str, object] | None:
        """The project as the newest build of this commit recorded it. Another
        commit's says nothing: this one may be the change that a refusal asked for."""
        same = context.connection.execute(SAME_COMMIT, (context.git_sha,)).fetchone()
        if same is None:
            return None
        try:
            manifest = read_bundle(context, str(same[0])).get("manifest")
        except (ArtifactError, OSError):
            return None
        return manifest if isinstance(manifest, Mapping) else None

    def _to_copy(
        self,
        context: JobContext,
        served: str | None,
        manifest: Mapping[str, object],
    ) -> list[str]:
        """The marts this build adds to: those that keep their rows, and are in the
        served generation. Refuses where runs were published and none is served: the
        rows are then in no generation, and maybe only in a run's dataset."""
        keeping = keeps_rows(
            manifest, full_refresh=context.args.get("full_refresh") is True
        )
        if served is not None:
            return sorted(set(keeping) & set(self.serve.served_marts(served)))
        published = [
            run for run in replay_publications(context.connection) if not run.empty
        ]
        if keeping and published:
            raise WarehouseRefusal(
                BUILD_SERVED_MART_MISSING,
                field="MARTS_URI",
                value=", ".join(sorted(keeping)),
                rule="A run adds to the served run's incremental marts. The server "
                f"serves nothing, though run {published[0].run_id} was published, so "
                "a volume of the marts or of anfra's config is new or not mounted.",
                suggestion="Mount or restore both volumes. Any BigQuery dataset of a "
                "published run stays until another run is published. If a volume is "
                f"gone for good, first copy {', '.join(sorted(keeping))} from "
                f"{run_schema(published[0].run_id)}, if BigQuery has it, into a "
                f"dataset of your own. {cloud_sql.REBUILD}",
            )
        return []

    def prepare_lake(
        self,
        context: JobContext,
        manifest: Mapping[str, object] | None = None,
        building: Collection[str] | None = None,
    ) -> None:
        """Before dbt builds: drops the datasets of old runs, makes the ones dbt will
        build in, and copies the served run's incremental marts into this run's.

        The step is recorded, a refusal too: a run without a failed step counts as
        one whose build could not be saved (policy_tag_lineage.KEPT_BUILDS)."""
        self.serve.clear_stale_build()
        started_at, start = datetime.now(UTC), time.monotonic()
        detail: dict[str, object] = {}
        status = "failed"
        try:
            with self._asking_the_cloud():
                self._start_build(context, manifest, building, detail)
            status = "passed"
        except Exception as error:
            detail["error"] = getattr(error, "code", type(error).__name__)
            raise
        finally:
            context.record_step(
                PREPARE_STEP,
                "ops",
                started_at=started_at,
                wall_ms=round((time.monotonic() - start) * 1000),
                status=status,
                detail=detail,
            )

    def _start_build(
        self,
        context: JobContext,
        manifest: Mapping[str, object] | None,
        building: Collection[str] | None,
        detail: dict[str, object],
    ) -> None:
        if manifest is None or building is None:
            raise WarehouseRefusal(
                PROJECT_UNUSABLE,
                field="transform",
                value=None,
                rule="dbt says what it will build before it builds, so that the core "
                "makes each dataset first.",
                suggestion="Fix the error dbt gave in the `dbt select` step.",
            )
        settings = parse_yaml(
            "transform/dbt_project.yml",
            (context.project.root / "transform/dbt_project.yml").read_text(),
        )
        datasets = dbt_datasets(
            manifest,
            building,
            self.build.project,
            store_failures=bool((settings.get("flags") or {}).get("store_failures")),
        )
        run_id = self.build._run_id
        served = self.serve.current_run()
        # It may refuse, and a run that does drops nothing.
        models = self._to_copy(context, served, manifest)
        detail["dropped_runs"] = self.build.drop_run_datasets(self._kept_runs())
        self.build.prepare_datasets(run_id, datasets, ())
        detail.update(served_run=served, marts=models)
        if served is not None:
            self.build.copy_served_marts(served, models)
        # After the copies: a copied partition has a time of its own.
        self._start = Start(
            run_id,
            served,
            self.build.partitions(models),
            self.build.modified(models),
        )

    def _kept_runs(self) -> set[str]:
        """The runs whose datasets stay: the served one and each one a rollback can
        go to. Where the server does not serve the run that was published last, its
        volume is new, not mounted or from an older backup. A dataset may then hold
        the only copy of rows, so each published run's stays until the next publish."""
        current, kept = self.serve.served_generations()
        published = [
            run.run_id for run in replay_publications(self.build.confirm_prune_locks())
        ]
        runs = {*kept, *([] if current is None else [current])}
        return runs if published[:1] == [current] else {*runs, *published}

    def fill_lake(self, context: JobContext, manifest_path: Path) -> None:
        """After dbt's tests: the lake restored from the served generation, what
        changed of this run's marts copied into it, and compacted. No process that ran
        the project's code is left when the manifest is read, or when the copy gets
        the owner's credential."""
        from metrics_book_runner.warehouses.bigquery import (
            OWNER_VARIABLE,
            credential_info,
        )
        from metrics_book_runner.warehouses.marts_copy import (
            BigQuerySource,
            copy_marts,
        )

        build, serve = self.build, self.serve
        if self._start is None or self._start.run_id != build._run_id:
            raise WarehouseError("fill_lake_unprepared: prepare_lake runs first")
        with self._asking_the_cloud():
            end_step_processes()
            manifest = read_json(manifest_path)
            serve.restore_lake(context, self._start.served_run)
            tables = build.source_marts(manifest_marts(manifest))
            before = self._start.partitions
            copy_marts(
                context,
                settings=serve.lake,
                tables=tables,
                sorted_by=sort_keys(manifest),
                before=before,
                started=self._start.modified,
                after=build.partitions(
                    [
                        table.name
                        for table in tables
                        if table.name in before and table.partition_column is not None
                    ]
                ),
                count=lambda wanted: serve.count_lake(context, wanted),
                source=BigQuerySource(
                    build.project,
                    build.location,
                    run_schema(build._run_id),
                    build.maximum_bytes_billed,
                    build.job_timeout_seconds,
                ),
                credential=json.dumps(credential_info(OWNER_VARIABLE)),
                reserve=build.reserve_copy,
                max_copy_bytes=build.max_copy_bytes,
                memory_limit=serve.dbt_memory_limit(),
                threads=serve.threads,
            )
            serve.maintain_lake(context)

    def prune_published(self, *, dry_run: bool = False) -> PrunedGenerations:
        """The sealed generations, then the run datasets no kept one came from, whose
        names stand with the orphans."""
        pruned = self.serve.prune_published(dry_run=dry_run)
        with self._asking_the_cloud():
            dropped = self.build.drop_run_datasets(self._kept_runs(), dry_run=dry_run)
        return PrunedGenerations(
            pruned.removed,
            pruned.leased,
            pruned.waiting,
            (*pruned.orphans, *map(run_schema, dropped)),
            pruned.leased_orphans,
        )

    def storage(self) -> StorageReport:
        return StorageReport((*self.serve.storage().parts, *self.build.storage().parts))

    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]:
        """The marts of run_id, or of the served run, which only DuckDB knows."""
        return self.build.dbt_catalog_environment(
            run_id or self.serve.current_run() or NO_RUN
        )

    # The build half answers.

    @property
    def sql_dialect(self) -> str:
        return self.build.sql_dialect

    @property
    def dlt_loader_file_format(self) -> "TLoaderFileFormat":
        return self.build.dlt_loader_file_format

    def monitor_child(self, kind: str) -> WarehouseChildMonitor | None:
        return self.build.monitor_child(kind)

    def dlt_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        return self.build.dlt_destination(held_bytes)

    def dlt_read_destination(self) -> "Destination[Any, Any]":
        return self.build.dlt_read_destination()

    def source_tables(self, packages: list[str]) -> object:
        return self.build.source_tables(packages)

    def dbt_target(self) -> dict[str, object]:
        return self.build.dbt_target()

    def dbt_catalog_target(self, scratch: Path) -> dict[str, object]:
        return self.build.dbt_catalog_target(scratch)

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        with self._asking_the_cloud():
            return self.build.dbt_environment(run_id)

    def explain_model(self, sql: str) -> QueryPlan:
        return self.build.explain_model(sql)

    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        return self.build.orphaned_keys(record_table, model, column, limit)

    def plan_prune(
        self,
        entry: DropEntry,
        current: Mapping[str, object],
        active_pipelines: frozenset[str],
    ) -> PrunePlan:
        return self.build.plan_prune(entry, current, active_pipelines)

    def apply_prune(self, plan: PrunePlan) -> None:
        self.build.apply_prune(plan)

    # The build half refuses, or has no answer.

    def dlt_lake_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        destination: Destination[Any, Any] = self.build.dlt_lake_destination(held_bytes)
        return destination

    def refuse_unsafe_raw_lake(self) -> None:
        self.build.refuse_unsafe_raw_lake()

    def refuse_moved_raw(self, schema: str, *, in_lake: bool) -> None:
        self.build.refuse_moved_raw(schema, in_lake=in_lake)

    def refuse_unsafe_build_file(self) -> None:
        self.build.refuse_unsafe_build_file()

    def refuse_partial_build(self) -> None:
        self.build.refuse_partial_build()

    def read_model_previews(
        self,
        relations: Mapping[str, "ModelPreviewRelation"],
        milliseconds: dict[str, int] | None = None,
    ) -> dict[str, "PreviewRows"]:
        return self.build.read_model_previews(relations, milliseconds)

    def defined_functions(self) -> frozenset[str] | None:
        return self.build.defined_functions()

    def profile_model(self, relation: "ModelPreviewRelation") -> "ModelProfile | None":
        return self.build.profile_model(relation)

    def benchmark_environment(
        self, run_id: str
    ) -> AbstractContextManager[Mapping[str, str]]:
        return self.build.benchmark_environment(run_id)

    def benchmark_size_bytes(self) -> int:
        return self.build.benchmark_size_bytes()

    # The serve half answers.

    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
        tables_later: bool = False,
        replace_served: bool = False,
    ) -> None:
        self.serve.publish(
            run_id,
            empty=empty,
            manifest=manifest,
            export_models=export_models,
            tables_later=tables_later,
            replace_served=replace_served,
        )

    def rollback(self, *, expected: tuple[str, str] | None = None) -> str:
        return self.serve.rollback(expected=expected)

    def rollback_target(self) -> tuple[str, str]:
        return self.serve.rollback_target()

    def current_run(self) -> str | None:
        return self.serve.current_run()

    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None:
        self.serve.prepare_serving(manifest_path, out_dir)

    def create_unpublished_views(self, manifest_path: Path) -> None:
        self.serve.create_unpublished_views(manifest_path)

    def serving_catalog_missing(self) -> bool:
        return self.serve.serving_catalog_missing()

    def read_published(
        self,
        source: "PublishedInput",
        lease: "ReadLease",
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> AbstractContextManager["PublishedReader"]:
        return self.serve.read_published(
            source, lease, preflight_seconds=preflight_seconds, batch_rows=batch_rows
        )

    def explain(self, sql: str) -> QueryPlan:
        return self.serve.explain(sql)

    def build_disks(self) -> tuple[Path, ...]:
        return self.serve.build_disks()

    def clear_stale_build(self) -> None:
        self.serve.clear_stale_build()

    def remove_stale_staging(self) -> int:
        return self.serve.remove_stale_staging()

    def engine_limit_mib(self, kind: str) -> EngineLimit | None:
        return self.serve.engine_limit_mib(kind)

    def refuse_unbuilt_marts(self, manifest: Mapping[str, object]) -> None:
        self.serve.refuse_unbuilt_marts(manifest)

    def tables_wanted(self) -> str | None:
        return self.serve.tables_wanted()

    def write_tables(self, run: str, watch: Callable[[], None]) -> bool:
        return self.serve.write_tables(run, watch)
