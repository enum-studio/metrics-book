"""Switch run datasets through views, with publication history only in run_step.

BigQuery has no atomic multi-view switch. A query starting during a flip can
read two runs. Mixed views after a crash or API error remain until the next
switch. The _MB_SERVED_RUN marker is written last, after rechecking the lock.
A view statement already in flight at lock loss can land after the next holder
publishes. Its source may then be deleted, leaving a dangling view until the
next switch. Client lock checks cannot fence statements already in flight.
The next publish reconciles the marker with Postgres before switching, without
recoverable marts when the marker's source dataset is missing.
History does not survive a Postgres restore separately. Restore before the next
flip. Retention runs only after the publish step is recorded.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import logging
import os
import re
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from threading import Lock
from typing import Any, Literal, Protocol
from uuid import UUID, uuid4

import dlt
import sqlglot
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
from sqlglot import exp
from sqlglot.errors import SqlglotError

from metrics_book.output.codes import SYNC_WAREHOUSE_UNSUPPORTED
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import (
    SERVED_SCHEMA,
    ChildEnvironment,
    OrphanAnswer,
    PrunedGenerations,
    QueryPlan,
    StoragePart,
    StorageReport,
    SwitchOutcomeUnknownError,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    cloud_sql,
    diagnostics,
    environment,
    manifest_marts,
    plain_setting,
    refuse_credential_in_image_build,
    refuse_unknown_settings,
    refuse_unless_run_id,
    require_export_models,
    threads,
)
from metrics_book_runner.warehouses.export import (
    SYNC_UNSUPPORTED,
    PublishedInput,
    PublishedReader,
    ReadLease,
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
    refuse_unmetered,
    reserve,
)
from metrics_book_runner.warehouses.run_schemas import (
    RUN_SCHEMA,
    ServedRun,
    check_rollback,
    kept_after,
    newest_nonempty,
    replay_publications,
    run_schema,
    write_credentialed_data_source,
    write_outbound_hosts,
)

OWNER_VARIABLE = "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"
READER_VARIABLE = "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON"
READER_CREDENTIAL = ("credentials_json", READER_VARIABLE)
DBT_KEYS = ("private_key", "private_key_id", "client_email")
# google-auth's service account factory has no type annotations.
service_account_info: Callable[[Mapping[str, str]], Credentials] = (
    Credentials.from_service_account_info
)
BENCHMARK_ENVIRONMENT: frozenset[str] = frozenset()
MAX_QUERY_BYTES = 2**63 - 1
# The same deadline bounds dbt's model builds, so it allows a slow model.
DEFAULT_JOB_TIMEOUT_SECONDS = 600
SETTINGS = frozenset(
    {
        "project",
        "location",
        "reader_service_account",
        "max_bytes_billed_per_query",
        "max_chain_runs_per_day",
        "job_timeout_seconds",
        "threads",
        "extra_outbound_hosts",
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
    def label_dataset(self, dataset: str, labels: Mapping[str, str]) -> None: ...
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
    def authorize_dataset(self, dataset: str, authorized: str) -> None: ...
    def grant_reader(self, dataset: str, member: str | None) -> None: ...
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

    def label_dataset(self, dataset: str, labels: Mapping[str, str]) -> None:
        target = self.client.get_dataset(
            cloud_sql.refuse_name(dataset),
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        )
        target.labels = {**target.labels, **labels}
        self.client.update_dataset(
            target, ["labels"], timeout=self.job_timeout_seconds, retry=self.retry
        )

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

    def authorize_dataset(self, dataset: str, authorized: str) -> None:
        cloud_sql.refuse_name(dataset)
        cloud_sql.refuse_name(authorized)
        target = self.client.get_dataset(
            dataset, timeout=self.job_timeout_seconds, retry=self.retry
        )
        reference = bigquery.DatasetReference(
            self.client.project, authorized
        ).to_api_repr()
        entry = bigquery.AccessEntry(
            None, "dataset", {"dataset": reference, "targetTypes": ["VIEWS"]}
        )
        entries = [self.owner_access, entry]
        if target.access_entries != entries:
            target.access_entries = entries
            self.client.update_dataset(
                target,
                ["access_entries"],
                timeout=self.job_timeout_seconds,
                retry=self.retry,
            )

    def grant_reader(self, dataset: str, member: str | None) -> None:
        target = self.client.get_dataset(
            cloud_sql.refuse_name(dataset),
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        )
        entries = [self.owner_access]
        if member is not None:
            entries.append(bigquery.AccessEntry("READER", "userByEmail", member))
        if target.access_entries != entries:
            target.access_entries = entries
            self.client.update_dataset(
                target,
                ["access_entries"],
                timeout=self.job_timeout_seconds,
                retry=self.retry,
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
        self.reader_service_account = plain_setting(
            config, "reader_service_account", allow_at=True
        )
        self._owner_email: str | None = None
        self.maximum_bytes_billed = byte_cap(
            config.settings.get("max_bytes_billed_per_query")
        )
        self.job_timeout_seconds = query_deadline(
            config.settings.get("job_timeout_seconds", DEFAULT_JOB_TIMEOUT_SECONDS)
        )
        self.threads = threads(config)
        extra = config.settings.get("extra_outbound_hosts", [])
        assert isinstance(extra, list)
        self.extra_outbound_hosts = tuple(str(host) for host in extra)

    def _login(self, variable: str) -> dict[str, str]:
        info = credential_info(variable)
        other = READER_VARIABLE if variable == OWNER_VARIABLE else OWNER_VARIABLE
        peer = credential_info(other) if other in os.environ else None
        owner = info if variable == OWNER_VARIABLE else peer
        reader = info if variable == READER_VARIABLE else peer
        if owner is not None:
            self._owner_email = owner["client_email"].casefold()
        if self._owner_email is not None and (
            self.reader_service_account.casefold() == self._owner_email
            or (
                reader is not None
                and reader["client_email"].casefold() == self._owner_email
            )
        ):
            raise WarehouseRefusal(
                "warehouse_reader_is_owner",
                field="warehouse.reader_service_account",
                value="same client_email",
                rule="The reader must use a separate service account from the owner.",
                suggestion="Provide a separate reader that can read only served marts.",
            )
        return info

    def _driver(self, variable: str) -> BigQueryDriver:
        self._login(variable)
        connection = self._run_connection
        driver = driver_from_env(
            variable,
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
        info = self._login(OWNER_VARIABLE)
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
        (row,) = self._driver(OWNER_VARIABLE).query(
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
        info = self._login(OWNER_VARIABLE)
        if self._run_connection is not None and run_id == self._run_id:
            self.create_run_dataset(run_id)
        return {f"DBT_ENV_SECRET_BIGQUERY_{key.upper()}": info[key] for key in DBT_KEYS}

    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]:
        run_id = run_id or self.current_run()
        if run_id is None:
            raise WarehouseError(
                f"no run has been published to {self.project}, so there is no "
                "served run for dbt to read the catalog of"
            )
        return {"MB_RUN_ID": run_id, **self.dbt_environment(run_id)}

    def refuse_unsafe_build_file(self) -> None:
        # The build is on the warehouse's servers, not a file a step can plant at.
        pass

    def anfra_data_source(self) -> dict[str, object]:
        return {
            "type": self.type,
            "settings": {"maximum_bytes_billed": self.maximum_bytes_billed},
            "connection": {"project_id": self.project},
        }

    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None:
        write_credentialed_data_source(
            out_dir, self.anfra_data_source(), *READER_CREDENTIAL
        )
        write_outbound_hosts(
            out_dir,
            {
                "bigquery.googleapis.com",
                "bigquerystorage.googleapis.com",
                "oauth2.googleapis.com",
                "www.googleapis.com",
                *self.extra_outbound_hosts,
            },
        )

    def explain(self, sql: str) -> QueryPlan:
        try:
            statements = sqlglot.parse(sql, read=self.sql_dialect)
        except SqlglotError:
            raise WarehouseError("explain takes exactly one query") from None
        if len(statements) != 1 or not isinstance(statements[0], exp.Query):
            raise WarehouseError("explain takes exactly one query")
        return self._plan(sql, READER_VARIABLE)

    def _plan(self, sql: str, variable: str) -> QueryPlan:
        try:
            total, tables = self._driver(variable).dry_run(sql)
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

    def explain_model(self, sql: str) -> QueryPlan:
        diagnostics.validate_sql(sql, self.sql_dialect)
        return self._plan(sql, OWNER_VARIABLE)

    def storage(self) -> StorageReport:
        driver = self._driver(OWNER_VARIABLE)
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

    def _locks(self) -> None:
        self.confirm_prune_locks()

    def _foreign(self, dataset: str) -> WarehouseRefusal:
        return WarehouseRefusal(
            "publish_foreign_marts",
            field="warehouse.settings.project",
            value=self.project,
            rule=f"The {dataset} dataset needs Metrics Book labels "
            "and the configured owner.",
            suggestion="Rename the foreign dataset before publishing.",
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
        driver = self._driver(OWNER_VARIABLE)
        dataset = run_schema(run_id)
        if driver.dataset_exists(dataset):
            if not self._run_owned(driver, dataset, run_id):
                raise self._foreign(dataset)
        else:
            driver.create_dataset(
                dataset, self.location, {"mb_run": "true", "mb_run_id": run_id}
            )

    def _marts_owned(self, driver: BigQueryDriver) -> bool:
        return driver.dataset_labels(SERVED_SCHEMA).get(
            "mb_served"
        ) == "true" and driver.dataset_owned(SERVED_SCHEMA)

    def _current(self, driver: BigQueryDriver) -> str | None:
        if not driver.dataset_exists(SERVED_SCHEMA):
            return None
        tables = driver.list_tables(SERVED_SCHEMA)
        if not tables:
            return None
        if not self._marts_owned(driver):
            raise self._foreign(SERVED_SCHEMA)
        # A first switch can crash before its marker is written.
        if not any(table.name == "_MB_SERVED_RUN" for table in tables):
            return None
        try:
            rows = driver.query(cloud_sql.bigquery_marker())
        except GoogleAPIError:
            raise WarehouseRefusal(
                "publish_marker_read_failed",
                field="marts._MB_SERVED_RUN",
                value="unreadable",
                rule="The served marker could not be read.",
                suggestion="Check warehouse availability and permissions, then retry.",
            ) from None
        if len(rows) != 1 or not isinstance(rows[0][0], str):
            raise self._foreign(SERVED_SCHEMA)
        try:
            run_id = UUID(rows[0][0])
        except ValueError:
            raise self._foreign(SERVED_SCHEMA) from None
        if str(run_id) != rows[0][0] or run_id.version not in range(1, 9):
            raise self._foreign(SERVED_SCHEMA)
        return str(run_id)

    def current_run(self) -> str | None:
        return self._current(self._driver(OWNER_VARIABLE))

    def _served(self, driver: BigQueryDriver, actual: str) -> ServedRun:
        if not driver.dataset_exists(run_schema(actual)):
            return ServedRun(actual, False, ())
        names = tuple(
            sorted(
                table.name
                for table in driver.list_tables(SERVED_SCHEMA)
                if table.name != "_MB_SERVED_RUN"
            )
        )
        return ServedRun(actual, not names, names)

    def served_marts(self) -> ServedRun | None:
        driver = self._driver(OWNER_VARIABLE)
        actual = self._current(driver)
        return self._served(driver, actual) if actual is not None else None

    def _history(self, driver: BigQueryDriver, actual: str | None) -> list[ServedRun]:
        assert self._run_connection is not None
        return replay_publications(
            self._run_connection, self._served(driver, actual) if actual else None
        )

    def _ensure_marts(self, driver: BigQueryDriver) -> None:
        if not driver.dataset_exists(SERVED_SCHEMA):
            driver.create_dataset(SERVED_SCHEMA, self.location, {"mb_served": "true"})
        elif not self._marts_owned(driver):
            if (
                driver.list_tables(SERVED_SCHEMA)
                or driver.list_routines(SERVED_SCHEMA)
                or driver.list_models(SERVED_SCHEMA)
            ):
                raise self._foreign(SERVED_SCHEMA)
            driver.label_dataset(SERVED_SCHEMA, {"mb_served": "true"})
        self._locks()
        driver.grant_reader(SERVED_SCHEMA, self.reader_service_account)

    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
        tables_later: bool = False,  # Only duckdb serves tables.
        replace_served: bool = False,  # And only duckdb builds part of a project.
    ) -> None:
        # No export is read on this warehouse, so export_models is ignored.
        require_export_models(export_models)
        refuse_unmetered(self._run_connection, self.type, "publish")
        refuse_unless_run_id(run_id)
        names = () if empty else manifest_marts(manifest)
        for name in names:
            cloud_sql.refuse_name(name)
            if name == "_mb_served_run":
                raise WarehouseRefusal(
                    "publish_manifest_invalid",
                    field="manifest.nodes.alias",
                    value=name,
                    rule="Mart aliases cannot replace the served marker.",
                    suggestion="Rename the model's alias, for example fct_orders.",
                )
        driver = self._driver(OWNER_VARIABLE)
        if isinstance(driver, GoogleBigQueryDriver):
            # Admit the switch as a whole before its first provider statement.
            # Per-statement budget refusal could leave mixed served views.
            refuse_unmetered(self._run_connection, self.type, "publish")
            driver.admit_query = None
        if empty:
            self.create_run_dataset(run_id)
        self._built_marts(driver, run_schema(run_id), names, empty=empty)
        if not self._run_owned(driver, run_schema(run_id), run_id):
            raise self._foreign(run_schema(run_id))
        self._ensure_marts(driver)
        driver.authorize_dataset(run_schema(run_id), SERVED_SCHEMA)
        self._switch(driver, run_id, names)

    def read_published(
        self,
        source: PublishedInput,
        lease: ReadLease,
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> AbstractContextManager[PublishedReader]:
        raise WarehouseRefusal(
            SYNC_WAREHOUSE_UNSUPPORTED,
            field=SYNC_UNSUPPORTED[0],
            value=self.type,
            rule=SYNC_UNSUPPORTED[1],
            suggestion=SYNC_UNSUPPORTED[2],
        )

    def prune_published(self, *, dry_run: bool = False) -> PrunedGenerations:
        # retain() removes old run datasets after each recorded publish.
        return PrunedGenerations()

    def remove_stale_staging(self) -> int:
        # Publish switches views in place and stages nothing to remove.
        return 0

    def retain(self, run_id: str) -> None:
        driver = self._driver(OWNER_VARIABLE)
        actual = self._current(driver)
        history = self._history(driver, actual)
        kept = {*kept_after(history), run_id}
        schemas = {run_schema(run) for run in kept}
        recorded = {run_schema(run.run_id): run.run_id for run in history}
        for dataset in driver.list_datasets():
            if (
                re.fullmatch(RUN_SCHEMA, dataset)
                and dataset not in schemas
                and self._run_owned(driver, dataset, recorded.get(dataset))
            ):
                self._locks()
                try:
                    driver.delete_dataset(dataset)
                except GoogleAPIError:
                    logging.getLogger(__name__).warning(
                        "publish_retention_failed: %s", dataset
                    )
                    raise

    def cleanup_stage(self) -> None:
        # BigQuery switches directly; it creates no separate staged serving dataset.
        pass

    def _built_marts(
        self,
        driver: BigQueryDriver,
        schema: str,
        names: tuple[str, ...],
        *,
        empty: bool = False,
    ) -> None:
        built = (
            {table.name for table in driver.list_tables(schema)}
            if driver.dataset_exists(schema)
            else set()
        )
        if empty and built:
            raise WarehouseRefusal(
                "publish_empty_mismatch",
                field="manifest.marts",
                value=sorted(built),
                rule="empty manifest disagrees with built marts",
                suggestion="Supply the successful manifest naming the built marts.",
            )
        if not empty and (not built or not names):
            raise WarehouseRefusal(
                "publish_no_marts",
                field="manifest.marts",
                value=len(built),
                rule="build and publish a successful run first",
                suggestion="Build marts and supply their successful manifest.",
            )
        missing = sorted(set(names) - built)
        if missing:
            raise WarehouseRefusal(
                "publish_marts_mismatch",
                field="manifest.marts",
                value=missing,
                rule=f"missing marts {', '.join(missing)}",
                suggestion="restore the manifest's built marts",
            )

    def _switch(
        self, driver: BigQueryDriver, run_id: str, names: tuple[str, ...]
    ) -> None:
        tables = driver.list_tables(SERVED_SCHEMA)
        dropped = [
            table.name
            for table in tables
            if table.kind == "view" and table.name not in names
        ]
        for name in (*names, *dropped):
            cloud_sql.refuse_name(name)
        self._locks()
        # From the first view on, the views can point at the new run while the
        # marker still names the old one, so a failure leaves it unknown which
        # run is served, whatever its kind: a lost lock, a timed out view.
        try:
            with ThreadPoolExecutor(max_workers=8) as pool:
                list(
                    pool.map(
                        lambda name: driver.query(
                            cloud_sql.bigquery_view(
                                run_schema(run_id), name, SERVED_SCHEMA
                            )
                        ),
                        names,
                    )
                )
            for name in dropped:
                self._locks()
                driver.query(cloud_sql.bigquery_drop_view(SERVED_SCHEMA, name))
            self._locks()
            driver.query(
                cloud_sql.bigquery_save_marker()
                if any(table.name == "_MB_SERVED_RUN" for table in tables)
                else cloud_sql.bigquery_create_marker(),
                [bigquery.ScalarQueryParameter("run_id", "STRING", run_id)],
            )
        except Exception as error:
            raise SwitchOutcomeUnknownError.after(error) from error

    def rollback_target(self) -> tuple[str, str]:
        driver = self._driver(OWNER_VARIABLE)
        actual = self._current(driver)
        history = self._history(driver, actual)
        previous = newest_nonempty(history) if actual else None
        if actual is None or previous is None:
            raise WarehouseError(
                "rollback_no_nonempty_run: build and publish a successful run first"
            )
        return actual, previous

    def rollback(self, *, expected: tuple[str, str] | None = None) -> str:
        refuse_unmetered(self._run_connection, self.type, "rollback")
        driver = self._driver(OWNER_VARIABLE)
        if isinstance(driver, GoogleBigQueryDriver):
            refuse_unmetered(self._run_connection, self.type, "rollback")
            driver.admit_query = None
        actual = self._current(driver)
        history = self._history(driver, actual)
        _, previous = check_rollback(history, actual, expected)
        if actual != previous:
            target = next(run for run in history if run.run_id == previous)
            try:
                self._built_marts(driver, run_schema(previous), target.marts)
            except WarehouseRefusal:
                raise WarehouseError("rollback_empty_target") from None
            if not self._run_owned(driver, run_schema(previous), previous):
                raise self._foreign(run_schema(previous))
            self._ensure_marts(driver)
            driver.authorize_dataset(run_schema(previous), SERVED_SCHEMA)
            self._switch(driver, previous, target.marts)
        return previous

    @contextmanager
    def prune_session(self, *, write: bool) -> Iterator[PruneSession]:
        """Use the capped owner driver without a transaction; partial drops persist."""
        yield PruneSession(self._driver(OWNER_VARIABLE))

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
        suggestion="Run mb ops bench on a duckdb or postgres copy of this project.",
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


def write_image_data_source(config: WarehouseConfig, out_dir: Path) -> None:
    write_credentialed_data_source(
        out_dir, image_data_source(config), *READER_CREDENTIAL
    )


def image_data_source(config: WarehouseConfig) -> dict[str, object]:
    """Build the credential-free anfra data source baked into an image."""
    refuse_credential_in_image_build((OWNER_VARIABLE, READER_VARIABLE))
    return warehouse(config).anfra_data_source()


def warehouse(config: WarehouseConfig) -> BigQueryWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    return BigQueryWarehouse(config)
