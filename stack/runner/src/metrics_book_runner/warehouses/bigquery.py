"""Build in BigQuery: dlt loads into it, and dbt builds each run's marts in a
dataset of its own, which carries the run's labels and only the owner's login.

A dataset is deleted only when its name, its labels and its owner all say that
this core made it, and only while the run still holds its locks.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import re
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from datetime import datetime
from threading import Lock
from typing import Any, Literal, Protocol
from uuid import uuid4

import dlt
from dlt.common.destination import Destination, TLoaderFileFormat
from google.api_core.client_options import ClientOptions
from google.api_core.exceptions import (
    BadRequest,
    Conflict,
    Forbidden,
    GoogleAPIError,
    NotFound,
)
from google.api_core.retry import Retry
from google.auth.exceptions import GoogleAuthError
from google.cloud import bigquery
from google.cloud.bigquery.retry import DEFAULT_RETRY
from google.oauth2.service_account import Credentials

from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import (
    ChildEnvironment,
    OrphanAnswer,
    QueryPlan,
    StoragePart,
    StorageReport,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    cloud_sql,
    diagnostics,
    environment,
    plain_setting,
    refuse_unknown_settings,
    refuse_unless_run_id,
    threads,
)
from metrics_book_runner.warehouses.pruning import (
    Catalog,
    PruneBlockerError,
    PruningWarehouse,
    Relation,
    mentions,
)
from metrics_book_runner.warehouses.resource_policy import (
    MAX_RESOURCE_UNITS,
    overall_limit,
    reserve,
)
from metrics_book_runner.warehouses.run_schemas import (
    RUN_SCHEMA,
    replay_publications,
    run_schema,
)

OWNER_VARIABLE = "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"
DBT_KEYS = ("private_key", "private_key_id", "client_email")
# google-auth's service account factory has no type annotations.
service_account_info: Callable[[Mapping[str, str]], Credentials] = (
    Credentials.from_service_account_info
)
MAX_QUERY_BYTES = 2**63 - 1
# The same deadline bounds dbt's model builds, so it allows a slow model.
DEFAULT_JOB_TIMEOUT_SECONDS = 600
SETTINGS = frozenset(
    {
        "project",
        "location",
        "max_bytes_billed_per_query",
        "max_chain_runs_per_day",
        "job_timeout_seconds",
        "threads",
    }
)


def child_environment(kind: str, declared: set[str]) -> ChildEnvironment:
    if kind == "dlt_pipeline":
        return ChildEnvironment(inherited=frozenset({OWNER_VARIABLE}))
    return ChildEnvironment(
        supplied=frozenset(f"DBT_ENV_SECRET_BIGQUERY_{key.upper()}" for key in DBT_KEYS)
    )


@dataclass(frozen=True)
class TableInfo:
    name: str
    kind: str
    num_bytes: int
    view_query: str | None = None
    created_at: datetime | None = None


class BigQueryDriver(Protocol):
    def dataset_exists(self, dataset: str) -> bool: ...
    def create_dataset(
        self, dataset: str, location: str, labels: Mapping[str, str]
    ) -> None: ...
    def dataset_labels(self, dataset: str) -> dict[str, str]: ...
    def dataset_owned(self, dataset: str) -> bool: ...
    def delete_dataset(self, dataset: str) -> None: ...
    def list_datasets(self, *, include_all: bool = False) -> tuple[str, ...]: ...
    def list_tables(self, dataset: str) -> tuple[TableInfo, ...]: ...
    def table_created_at(self, dataset: str, name: str) -> datetime | None: ...
    def query(
        self,
        sql: str,
        parameters: Sequence[
            bigquery.ScalarQueryParameter | bigquery.ArrayQueryParameter
        ] = (),
    ) -> list[tuple[Any, ...]]: ...
    def dry_run(self, sql: str) -> tuple[int, tuple[str, ...]]: ...
    def list_routines(self, dataset: str) -> tuple[str, ...]: ...
    def routine_body(self, dataset: str, name: str) -> str | None: ...
    def list_models(self, dataset: str) -> tuple[str, ...]: ...


class GoogleBigQueryDriver:
    def __init__(
        self,
        client: bigquery.Client,
        *,
        maximum_bytes_billed: int,
        owner_email: str,
        job_timeout_seconds: int = DEFAULT_JOB_TIMEOUT_SECONDS,
    ) -> None:
        self.maximum_bytes_billed = byte_cap(maximum_bytes_billed)
        self.job_timeout_seconds = query_deadline(job_timeout_seconds)
        self.client = client
        self.owner_access = bigquery.AccessEntry("OWNER", "userByEmail", owner_email)
        self.retry = DEFAULT_RETRY.with_deadline(self.job_timeout_seconds)
        self.admit_query: Callable[[int], int] | None = None

    def dataset_exists(self, dataset: str) -> bool:
        cloud_sql.refuse_name(dataset)
        try:
            self.client.get_dataset(
                dataset, timeout=self.job_timeout_seconds, retry=self.retry
            )
        except NotFound:
            return False
        return True

    def create_dataset(
        self, dataset: str, location: str, labels: Mapping[str, str]
    ) -> None:
        cloud_sql.refuse_name(dataset)
        target = bigquery.Dataset(
            bigquery.DatasetReference(self.client.project, dataset)
        )
        target.location, target.labels = location, dict(labels)
        target.access_entries = [self.owner_access]
        self.client.create_dataset(
            target, timeout=self.job_timeout_seconds, retry=self.retry
        )

    def dataset_labels(self, dataset: str) -> dict[str, str]:
        cloud_sql.refuse_name(dataset)
        return dict(
            self.client.get_dataset(
                dataset, timeout=self.job_timeout_seconds, retry=self.retry
            ).labels
        )

    def dataset_owned(self, dataset: str) -> bool:
        target = self.client.get_dataset(
            cloud_sql.refuse_name(dataset),
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        )
        return [entry for entry in target.access_entries if entry.role == "OWNER"] == [
            self.owner_access
        ]

    def delete_dataset(self, dataset: str) -> None:
        cloud_sql.refuse_name(dataset)
        self.client.delete_dataset(
            dataset,
            delete_contents=True,
            not_found_ok=True,
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        )

    def list_datasets(self, *, include_all: bool = False) -> tuple[str, ...]:
        return tuple(
            dataset.dataset_id
            for dataset in self.client.list_datasets(
                include_all=include_all,
                timeout=self.job_timeout_seconds,
                retry=self.retry,
            )
        )

    def list_tables(self, dataset: str) -> tuple[TableInfo, ...]:
        cloud_sql.refuse_name(dataset)
        tables = (
            self.client.get_table(
                table.reference, timeout=self.job_timeout_seconds, retry=self.retry
            )
            for table in self.client.list_tables(
                dataset, timeout=self.job_timeout_seconds, retry=self.retry
            )
        )
        return tuple(
            TableInfo(
                table.table_id,
                table.table_type.lower(),
                table.num_bytes or 0,
                table.view_query if table.table_type.lower() == "view" else None,
                table.created,
            )
            for table in tables
        )

    def table_created_at(self, dataset: str, name: str) -> datetime | None:
        table = cloud_sql.bigquery_relation(dataset, name).replace("`", "")
        created: datetime | None = self.client.get_table(
            table, timeout=self.job_timeout_seconds, retry=self.retry
        ).created
        return created

    def query(
        self,
        sql: str,
        parameters: Sequence[
            bigquery.ScalarQueryParameter | bigquery.ArrayQueryParameter
        ] = (),
    ) -> list[tuple[Any, ...]]:
        cap = self.maximum_bytes_billed
        if self.admit_query is not None:
            cap = self.admit_query(cap)
        config = bigquery.QueryJobConfig(
            maximum_bytes_billed=cap,
            job_timeout_ms=self.job_timeout_seconds * 1000,
            query_parameters=list(parameters),
        )
        try:
            # Past wait_timeout the client cancels the job. A failed job must
            # never be resubmitted: it could repeat a landed state write.
            return [
                tuple(row)
                for row in self.client.query_and_wait(
                    sql,
                    job_config=config,
                    retry=self.retry,
                    job_retry=Retry(predicate=lambda error: False),
                    api_timeout=self.job_timeout_seconds,
                    wait_timeout=self.job_timeout_seconds,
                )
            ]
        except TimeoutError:
            raise WarehouseRefusal(
                "warehouse_query_timeout",
                field="warehouse.settings.job_timeout_seconds",
                value=self.job_timeout_seconds,
                rule="The warehouse query exceeded its deadline.",
                suggestion="Narrow the query or raise job_timeout_seconds.",
            ) from None

    def dry_run(self, sql: str) -> tuple[int, tuple[str, ...]]:
        config = bigquery.QueryJobConfig(
            dry_run=True,
            job_timeout_ms=self.job_timeout_seconds * 1000,
            use_query_cache=False,
            maximum_bytes_billed=self.maximum_bytes_billed,
        )
        # The SDK otherwise adds an insertion retry and an unbounded conflict
        # lookup outside the request retry deadline.
        job = self.client.query(
            sql,
            job_config=config,
            job_id=f"mb_dry_{uuid4().hex}",
            job_retry=None,
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        )
        return job.total_bytes_processed or 0, tuple(
            f"{table.project}.{table.dataset_id}.{table.table_id}"
            for table in job.referenced_tables
        )

    def list_routines(self, dataset: str) -> tuple[str, ...]:
        cloud_sql.refuse_name(dataset)
        return tuple(
            routine.routine_id
            for routine in self.client.list_routines(
                dataset, timeout=self.job_timeout_seconds, retry=self.retry
            )
        )

    def list_models(self, dataset: str) -> tuple[str, ...]:
        cloud_sql.refuse_name(dataset)
        return tuple(
            model.model_id
            for model in self.client.list_models(
                dataset, timeout=self.job_timeout_seconds, retry=self.retry
            )
        )

    def routine_body(self, dataset: str, name: str) -> str | None:
        dataset, name = cloud_sql.refuse_name(dataset), cloud_sql.refuse_name(name)
        reference = bigquery.RoutineReference.from_string(
            f"{self.client.project}.{dataset}.{name}"
        )
        body: str | None = self.client.get_routine(
            reference, timeout=self.job_timeout_seconds, retry=self.retry
        ).body
        return body


@dataclass(frozen=True)
class PruneResult:
    rows: Iterator[tuple[Any, ...]]

    def fetchone(self) -> tuple[Any, ...] | None:
        return next(self.rows, None)

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self.rows)


@dataclass(frozen=True)
class PruneSession:
    driver: BigQueryDriver

    def execute(self, statement: str) -> PruneResult:
        return PruneResult(iter(self.driver.query(statement)))


def credential_info(variable: str) -> dict[str, str]:
    text = environment(variable)
    try:
        info = json.loads(text)
        if not isinstance(info, dict) or not all(
            isinstance(info.get(key), str)
            for key in (*DBT_KEYS, "project_id", "token_uri")
        ):
            raise ValueError
        service_account_info(info)
        return {
            key: info[key] for key in (*DBT_KEYS, "project_id", "token_uri", "type")
        }
    except (ValueError, TypeError, KeyError):
        raise WarehouseError(
            f"{variable} must contain valid service account JSON"
        ) from None


def driver_from_env(
    variable: str,
    project: str,
    *,
    maximum_bytes_billed: int,
    job_timeout_seconds: int = DEFAULT_JOB_TIMEOUT_SECONDS,
) -> GoogleBigQueryDriver:
    info = credential_info(variable)
    credentials = service_account_info(info)
    return GoogleBigQueryDriver(
        bigquery.Client(
            project=project,
            credentials=credentials,
            client_options=ClientOptions(
                api_endpoint="https://bigquery.googleapis.com"
            ),
        ),
        maximum_bytes_billed=maximum_bytes_billed,
        owner_email=info["client_email"],
        job_timeout_seconds=job_timeout_seconds,
    )


class BigQueryWarehouse(PruningWarehouse):
    type = sql_dialect = "bigquery"
    dlt_loader_file_format: TLoaderFileFormat = "jsonl"
    prune_driver_errors = (GoogleAPIError,)
    prune_transactional = False
    prune_keep_schemas = True

    def __init__(self, config: WarehouseConfig) -> None:
        self.project = plain_setting(config, "project")
        self.location = plain_setting(config, "location")
        self.maximum_bytes_billed = byte_cap(
            config.settings.get("max_bytes_billed_per_query")
        )
        self.job_timeout_seconds = query_deadline(
            config.settings.get("job_timeout_seconds", DEFAULT_JOB_TIMEOUT_SECONDS)
        )
        self.threads = threads(config)

    def _driver(self) -> BigQueryDriver:
        connection = self._run_connection
        driver = driver_from_env(
            OWNER_VARIABLE,
            self.project,
            maximum_bytes_billed=self.maximum_bytes_billed,
            job_timeout_seconds=self.job_timeout_seconds,
        )
        if connection is not None:
            admission_lock = Lock()

            def admit_query(amount: int) -> int:
                with admission_lock:
                    limit = overall_limit(connection, self.type)
                    # Zero is unset at the provider. Reserve a positive amount
                    # so the policy refuses a zero-limit operation locally.
                    cap = min(amount, MAX_RESOURCE_UNITS)
                    if limit is not None:
                        cap = min(cap, max(1, limit))
                    reserve(connection, self.type, cap)
                    return cap

            driver.admit_query = admit_query
        return driver

    def monitor_child(self, kind: str) -> WarehouseChildMonitor | None:
        from metrics_book_runner.warehouses.bigquery_pipeline import (
            monitor_bigquery_child,
        )

        return monitor_bigquery_child(self, kind)

    def dlt_destination(self, held_bytes: int = 0) -> Destination[Any, Any]:
        info = credential_info(OWNER_VARIABLE)
        # dlt's own queries are not byte-capped by this wrapper.
        credentials: Any = {
            "project_id": self.project,
            **{key: info[key] for key in ("private_key", "client_email")},
        }
        return dlt.destinations.bigquery(
            credentials=credentials,
            location=self.location,
        )

    def dlt_read_destination(self) -> Destination[Any, Any]:
        return self.dlt_destination()

    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        self.confirm_prune_locks()
        (row,) = self._driver().query(
            cloud_sql.bigquery_orphan_keys(
                record_table, run_schema(self._run_id), model, column
            ),
            (bigquery.ScalarQueryParameter("limit", "INT64", limit),),
        )
        return OrphanAnswer(int(row[0]), tuple(row[1]))

    def dbt_target(self) -> dict[str, object]:
        return {
            "type": self.type,
            "method": "service-account-json",
            "project": self.project,
            "dataset": "public",
            "location": self.location,
            "threads": self.threads,
            "maximum_bytes_billed": self.maximum_bytes_billed,
            "job_retries": 1,
            "job_execution_timeout_seconds": self.job_timeout_seconds,
            "keyfile_json": {
                "type": "service_account",
                "project_id": self.project,
                "token_uri": "https://oauth2.googleapis.com/token",
                **{
                    key: "{{ env_var('DBT_ENV_SECRET_BIGQUERY_" + key.upper() + "') }}"
                    for key in DBT_KEYS
                },
            },
        }

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        info = credential_info(OWNER_VARIABLE)
        if self._run_connection is not None and run_id == self._run_id:
            self.create_run_dataset(run_id)
        return {f"DBT_ENV_SECRET_BIGQUERY_{key.upper()}": info[key] for key in DBT_KEYS}

    def dbt_catalog_environment(self, run_id: str) -> dict[str, str]:
        """The environment for a catalog of run_id's marts, which the caller names:
        no record of the served run is kept in BigQuery."""
        return {"MB_RUN_ID": run_id, **self.dbt_environment(run_id)}

    def refuse_unsafe_build_file(self) -> None:
        # The build is on the warehouse's servers, not a file a step can plant at.
        pass

    def explain_model(self, sql: str) -> QueryPlan:
        diagnostics.validate_sql(sql, self.sql_dialect)
        try:
            total, tables = self._driver().dry_run(sql)
        except (GoogleAPIError, GoogleAuthError):
            raise WarehouseError("diagnostics_failed") from None
        return QueryPlan(
            sql,
            "json",
            diagnostics.bounded_plan(
                json.dumps(
                    {"total_bytes_processed": total, "referenced_tables": tables}
                )
            ),
        )

    def storage(self) -> StorageReport:
        driver = self._driver()
        return StorageReport(
            tuple(
                StoragePart(
                    "schema",
                    dataset,
                    sum(table.num_bytes for table in driver.list_tables(dataset)),
                )
                for dataset in driver.list_datasets()
            )
        )

    def benchmark_environment(
        self, run_id: str
    ) -> AbstractContextManager[Mapping[str, str]]:
        raise benchmark_refusal()

    def benchmark_size_bytes(self) -> int:
        raise benchmark_refusal()

    def _foreign(self, dataset: str) -> WarehouseRefusal:
        return WarehouseRefusal(
            "publish_foreign_marts",
            field="warehouse.settings.project",
            value=self.project,
            rule=f"The {dataset} dataset needs Metrics Book labels "
            "and the configured owner.",
            suggestion="Rename the foreign dataset before building.",
        )

    def _run_owned(
        self, driver: BigQueryDriver, dataset: str, expected: str | None = None
    ) -> bool:
        labels = driver.dataset_labels(dataset)
        run_id = labels.get("mb_run_id", "")
        try:
            refuse_unless_run_id(run_id)
        except WarehouseError:
            return False
        return (
            labels.get("mb_run") == "true"
            and (expected is None or run_id == expected)
            and run_schema(run_id) == dataset
            and driver.dataset_owned(dataset)
        )

    def create_run_dataset(self, run_id: str) -> None:
        refuse_unless_run_id(run_id)
        driver = self._driver()
        dataset = run_schema(run_id)
        if driver.dataset_exists(dataset):
            if not self._run_owned(driver, dataset, run_id):
                raise self._foreign(dataset)
        else:
            driver.create_dataset(
                dataset, self.location, {"mb_run": "true", "mb_run_id": run_id}
            )

    def drop_run_datasets(self, kept: Collection[str]) -> None:
        """Deletes each run dataset this core made whose run is not in kept."""
        connection = self.confirm_prune_locks()
        driver = self._driver()
        schemas = {run_schema(run_id) for run_id in kept}
        # Two run ids can share a dataset name; the label must be the recorded one.
        recorded = {
            run_schema(run.run_id): run.run_id
            for run in replay_publications(connection)
        }
        for dataset in driver.list_datasets():
            if (
                re.fullmatch(RUN_SCHEMA, dataset)
                and dataset not in schemas
                and self._run_owned(driver, dataset, recorded.get(dataset))
            ):
                self.confirm_prune_locks()
                driver.delete_dataset(dataset)

    @contextmanager
    def prune_session(self, *, write: bool) -> Iterator[PruneSession]:
        """Use the capped owner driver without a transaction; partial drops persist."""
        yield PruneSession(self._driver())

    def prune_schema_exists(self, connection: PruneSession, schema: str) -> bool:
        return connection.driver.dataset_exists(schema)

    def prune_clock(self, connection: PruneSession) -> datetime:
        rows = connection.driver.query("SELECT CURRENT_TIMESTAMP()")
        if not rows or not rows[0] or not isinstance(rows[0][0], datetime):
            raise WarehouseError("prune_time_unreadable")
        return rows[0][0]

    def prune_created_at(
        self, connection: PruneSession, relation: Relation
    ) -> datetime | None:
        return connection.driver.table_created_at(*relation)

    def prune_mentions(self, name: str, definition: str) -> bool:
        if mentions(name, definition):
            return True
        return any(
            name.casefold().startswith(reference.rsplit(".", 1)[-1][:-1].casefold())
            for reference in re.findall(r"`([^`]*\*)`", definition)
        )

    def refuse_unresolved_definition(
        self, definition: str, object_name: str, *, routine: bool
    ) -> None:
        if re.search(r"`[^`]*\\[^`]*`", definition) or (
            routine and re.search(r"\b(?:IMMEDIATE|CALL)\b", definition, re.IGNORECASE)
        ):
            raise PruneBlockerError("prune_unresolved_dependent", object_name)

    def prune_catalog(
        self, connection: PruneSession, *, resolve_dependencies: bool = True
    ) -> Catalog:
        driver = connection.driver
        relations: dict[tuple[str, str], str] = {}
        definitions: dict[tuple[str, str], str] = {}
        created_at: dict[Relation, datetime | None] = {}
        object_name = self.project
        try:
            schemas = frozenset(driver.list_datasets(include_all=True))
            for dataset in sorted(schemas):
                object_name = dataset
                for table in driver.list_tables(dataset):
                    relation = (dataset, table.name)
                    created_at[relation] = table.created_at
                    relations[relation] = {"table": "table", "view": "view"}.get(
                        table.kind.lower(), "other"
                    )
                    if resolve_dependencies and table.kind.lower() == "view":
                        if not table.view_query:
                            raise PruneBlockerError(
                                "prune_unresolved_dependent", ".".join(relation)
                            )
                        self.refuse_unresolved_definition(
                            table.view_query, ".".join(relation), routine=False
                        )
                        definitions[relation] = table.view_query
                for model in driver.list_models(dataset):
                    relations[dataset, model] = "other"
                for routine in driver.list_routines(dataset):
                    relations[dataset, routine] = "other"
                    if resolve_dependencies:
                        object_name = dataset + "." + routine
                        body = driver.routine_body(dataset, routine)
                        if not body:
                            raise PruneBlockerError(
                                "prune_unresolved_dependent", object_name
                            )
                        self.refuse_unresolved_definition(
                            body, object_name, routine=True
                        )
                        definitions[dataset, routine] = body
        except GoogleAPIError as error:
            raise PruneBlockerError(
                "prune_unresolved_dependent", object_name
            ) from error
        return Catalog(relations, {}, schemas, definitions, created_at)

    def prune_drop_statement(
        self, kind: Literal["view", "table", "schema"], relation: tuple[str, ...]
    ) -> str:
        # BigQuery does not enforce table/view dependents; planning is the guard.
        target = cloud_sql.bigquery_relation(*relation)
        return {"table": "DROP TABLE IF EXISTS {}", "view": "DROP VIEW IF EXISTS {}"}[
            kind
        ].format(target)

    def dlt_version_query(self, schema: str) -> str:
        return "SELECT schema FROM {} ORDER BY version DESC LIMIT 1".format(
            cloud_sql.bigquery_relation(schema, "_dlt_version")
        )

    def prune_drop(self, connection: PruneSession, statement: str) -> None:
        try:
            connection.execute(statement)
        except Forbidden as error:
            raise WarehouseError("prune_privilege") from error
        except (BadRequest, Conflict) as error:
            raise WarehouseError("prune_apply_dependency") from error


def benchmark_refusal() -> WarehouseRefusal:
    return WarehouseRefusal(
        "benchmark_warehouse_bills",
        field="warehouse.type",
        value="bigquery",
        rule="bench builds the sample on a warehouse that bills each query "
        "and has no isolated target",
        suggestion="Run mb ops bench on a duckdb copy of this project.",
    )


def query_deadline(value: object) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 3600:
        raise WarehouseRefusal(
            "warehouse_query_deadline",
            field="warehouse.settings.job_timeout_seconds",
            value=value,
            rule="Query deadlines must be between 1 and 3600 seconds.",
            suggestion="Set job_timeout_seconds to 600 or another bounded value.",
        )
    return value


def byte_cap(value: object) -> int:
    if (
        not isinstance(value, int)
        or isinstance(value, bool)
        or not 1 <= value <= MAX_QUERY_BYTES
    ):
        raise WarehouseRefusal(
            "warehouse_byte_cap",
            field="warehouse.settings.max_bytes_billed_per_query",
            value=value,
            rule=f"The query byte cap must be an integer from 1 to {MAX_QUERY_BYTES}.",
            suggestion="Use a positive signed 64-bit max_bytes_billed_per_query.",
        )
    return value


def warehouse(config: WarehouseConfig) -> BigQueryWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    return BigQueryWarehouse(config)
