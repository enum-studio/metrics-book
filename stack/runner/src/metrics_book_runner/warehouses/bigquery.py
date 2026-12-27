"""Build in BigQuery: dlt loads into it, and dbt builds each run's marts in a
dataset of its own, which carries the run's labels and only the owner's login.

A dataset is built into, copied from or deleted only when its name, its labels, the
installation's id and its whole access list say that this stack made it. It is
deleted only while the run still holds its locks.
"""

import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import logging
import re
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import AbstractContextManager, contextmanager, suppress
from copy import copy
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from threading import Event, Lock
from time import monotonic, sleep
from types import MappingProxyType
from typing import Any, Literal, Protocol
from uuid import uuid4

import dlt
from dlt.common.destination import Destination, TLoaderFileFormat
from dlt.common.schema.typing import TColumnSchema
from dlt.destinations.impl.bigquery.factory import BigQueryTypeMapper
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

from metrics_book.output.codes import (
    BUILD_SERVED_MART_MISSING,
    COPY_MART_MISSING,
    COPY_RAW_UNKNOWN,
    COPY_TYPE_REFUSED,
)
from metrics_book.project import WarehouseConfig
from metrics_book.project.cloud_types import cast_advice, lake_type
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import (
    ChildEnvironment,
    OrphanAnswer,
    QueryPlan,
    StoragePart,
    StorageReport,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    bigquery_sample,
    cloud_sql,
    diagnostics,
    environment,
    plain_setting,
    refuse_unknown_settings,
    refuse_unless_run_id,
    threads,
)
from metrics_book_runner.warehouses.cloud_source import (
    Partition,
    SourceColumn,
    SourceTable,
)
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation, Sample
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
    profile_bytes,
    reserve,
)
from metrics_book_runner.warehouses.run_schemas import (
    RUN_SCHEMA,
    replay_publications,
    run_schema,
)

logger = logging.getLogger(__name__)
OWNER_VARIABLE = "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"
DBT_KEYS = ("private_key", "private_key_id", "client_email")
# google-auth's service account factory has no type annotations.
service_account_info: Callable[[Mapping[str, str]], Credentials] = (
    Credentials.from_service_account_info
)
MAX_QUERY_BYTES = 2**63 - 1
# The same deadline bounds dbt's model builds, so it allows a slow model.
DEFAULT_JOB_TIMEOUT_SECONDS = 600
DEFAULT_COPY_BYTES = 50 * 1024**3
COPY_POLL_SECONDS = 1.0
# A sample's table is dropped after its one query, which takes seconds.
SAMPLE_TABLE_LIFE = timedelta(hours=1)
COPY_CANCEL_SECONDS = 5.0
# What one reading of the marts' partitions may bill, and reserves of the day's
# allowance. BigQuery billed 10 MiB for 29 marts together.
PARTITION_READING_BYTES = 100 * 1024**2
INSTALLATION_LABEL = "mb_installation"
STAGING_LAYOUT = "%s_staging"
# The digits a NUMERIC has before and after the point.
NUMERIC_WHOLE, NUMERIC_SCALE = 29, 9
# The most digits a DuckDB DECIMAL has.
DUCKDB_DIGITS = 38
# What the runner reads of one dataset's stored schemas.
MOST_STORED_SCHEMA_BYTES = 64 * 1024**2
SETTINGS = frozenset(
    {
        "project",
        "location",
        "max_bytes_billed_per_query",
        "max_chain_runs_per_day",
        "max_copy_bytes_per_run",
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
    # Takes the most bytes a query may bill from the day's limit, or refuses.
    admit_query: Callable[[int], int] | None

    def dataset_exists(self, dataset: str) -> bool: ...
    def create_dataset(
        self, dataset: str, location: str, labels: Mapping[str, str]
    ) -> None: ...
    def dataset_labels(self, dataset: str) -> dict[str, str]: ...
    def dataset_owned(self, dataset: str) -> bool: ...
    def delete_dataset(self, dataset: str) -> None: ...
    def list_datasets(self, *, include_all: bool = False) -> tuple[str, ...]: ...
    def list_tables(self, dataset: str) -> tuple[TableInfo, ...]: ...
    def table_names(self, dataset: str) -> frozenset[str]: ...
    def view_kinds(self, dataset: str) -> dict[str, str]: ...
    def table(self, dataset: str, name: str) -> bigquery.Table | None: ...
    def relation(self, dataset: str, name: str) -> bigquery.Table | None: ...
    def first_rows(
        self, table: bigquery.Table, columns: Sequence[str], most: int
    ) -> Iterator[tuple[Any, ...]]: ...
    def text_table(
        self,
        dataset: str,
        location: str,
        width: int,
        rows: Sequence[Sequence[str | None]],
    ) -> AbstractContextManager[str]: ...
    def copy_table(
        self,
        name: str,
        source: str,
        destination: str,
        location: str,
        stopped: Callable[[], bool] = ...,
    ) -> None: ...
    def table_created_at(self, dataset: str, name: str) -> datetime | None: ...
    def query(
        self,
        sql: str,
        parameters: Sequence[
            bigquery.ScalarQueryParameter | bigquery.ArrayQueryParameter
        ] = (),
        *,
        most_bytes: int = MAX_QUERY_BYTES,
    ) -> list[tuple[Any, ...]]: ...
    def dry_run(
        self,
        sql: str,
        parameters: Sequence[
            bigquery.ScalarQueryParameter | bigquery.ArrayQueryParameter
        ] = (),
    ) -> tuple[int, tuple[str, ...]]: ...
    def list_routines(self, dataset: str) -> tuple[str, ...]: ...
    def function_names(self, dataset: str) -> tuple[str, ...]: ...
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
        self.owner_email = owner_email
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
        target.access_entries = [
            bigquery.AccessEntry("OWNER", "userByEmail", self.owner_email)
        ]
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
        """Whether the owner's entry is the whole access list."""
        target = self.client.get_dataset(
            cloud_sql.refuse_name(dataset),
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        )
        # The API's own form: AccessEntry compares one key of an entry with several.
        access: object = target.to_api_repr().get("access")
        return access == [{"role": "OWNER", "userByEmail": self.owner_email}]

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
        tables = []
        for listed in self.client.list_tables(
            dataset, timeout=self.job_timeout_seconds, retry=self.retry
        ):
            # A sample's table can be dropped between the two requests.
            with suppress(NotFound):
                tables.append(
                    self.client.get_table(
                        listed.reference,
                        timeout=self.job_timeout_seconds,
                        retry=self.retry,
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

    def table_names(self, dataset: str) -> frozenset[str]:
        """The dataset's tables, without its views, snapshots and the like."""
        return frozenset(self._kinds(dataset, "TABLE"))

    def view_kinds(self, dataset: str) -> dict[str, str]:
        """The dataset's views, by name: `view` or `materialized_view`."""
        return self._kinds(dataset, "VIEW", "MATERIALIZED_VIEW")

    def _kinds(self, dataset: str, *kinds: str) -> dict[str, str]:
        cloud_sql.refuse_name(dataset)
        return {
            table.table_id: table.table_type.lower()
            for table in self.client.list_tables(
                dataset, timeout=self.job_timeout_seconds, retry=self.retry
            )
            if table.table_type in kinds
        }

    def _reference(self, dataset: str, name: str) -> bigquery.TableReference:
        return bigquery.DatasetReference(
            self.client.project, cloud_sql.refuse_name(dataset)
        ).table(cloud_sql.refuse_name(name))

    def table(self, dataset: str, name: str) -> bigquery.Table | None:
        """The table's metadata; None when there is none, or it is not a table."""
        found = self.relation(dataset, name)
        return found if found is not None and found.table_type == "TABLE" else None

    def relation(self, dataset: str, name: str) -> bigquery.Table | None:
        """The metadata of a table or a view; None when there is none."""
        try:
            return self.client.get_table(
                self._reference(dataset, name),
                timeout=self.job_timeout_seconds,
                retry=self.retry,
            )
        except NotFound:
            return None

    def first_rows(
        self, table: bigquery.Table, columns: Sequence[str], most: int
    ) -> Iterator[tuple[Any, ...]]:
        """The stored table's first rows, page by page as they are taken, through
        tabledata.list: it runs no query, so BigQuery bills nothing."""
        for row in self.client.list_rows(
            table,
            selected_fields=[field for field in table.schema if field.name in columns],
            max_results=most,
            timeout=self.job_timeout_seconds,
            retry=self.retry,
        ):
            yield tuple(row[name] for name in columns)

    @contextmanager
    def text_table(
        self,
        dataset: str,
        location: str,
        width: int,
        rows: Sequence[Sequence[str | None]],
    ) -> Iterator[str]:
        """The name of a table of text columns c0, c1 and on that holds the rows until
        the block ends. BigQuery drops it itself when this process ends first."""
        name = f"mb_sample_{uuid4().hex}"
        columns = [f"c{index}" for index in range(width)]
        table = bigquery.Table(
            self._reference(dataset, name),
            schema=[bigquery.SchemaField(column, "STRING") for column in columns],
        )
        table.expires = datetime.now(UTC) + SAMPLE_TABLE_LIFE
        limits: dict[str, Any] = {
            "timeout": self.job_timeout_seconds,
            "retry": self.retry,
        }
        try:
            self.client.create_table(table, **limits)
            if rows:
                job = self.client.load_table_from_json(
                    [dict(zip(columns, row, strict=True)) for row in rows],
                    table.reference,
                    location=location,
                    job_config=bigquery.LoadJobConfig(
                        schema=table.schema,
                        # A load that ends after the drop must not make the table
                        # again, which would then never expire.
                        create_disposition=bigquery.CreateDisposition.CREATE_NEVER,
                        write_disposition=bigquery.WriteDisposition.WRITE_EMPTY,
                        job_timeout_ms=self.job_timeout_seconds * 1000,
                    ),
                    timeout=self.job_timeout_seconds,
                )
                try:
                    job.result(**limits)
                except BaseException:
                    with suppress(Exception):
                        job.cancel(timeout=COPY_CANCEL_SECONDS, retry=None)
                    raise
            yield name
        finally:
            self.client.delete_table(table.reference, not_found_ok=True, **limits)

    def copy_table(
        self,
        name: str,
        source: str,
        destination: str,
        location: str,
        stopped: Callable[[], bool] = lambda: False,
    ) -> None:
        """Copies one table between datasets with one copy job, and waits for it, or
        cancels it once `stopped` says so."""
        job_id = f"mb_copy_{uuid4().hex}"
        config = bigquery.CopyJobConfig(
            operation_type=bigquery.OperationType.COPY,
            write_disposition=bigquery.WriteDisposition.WRITE_TRUNCATE,
            job_timeout_ms=self.job_timeout_seconds * 1000,
        )
        deadline = monotonic() + self.job_timeout_seconds
        try:
            job = self.client.copy_table(
                self._reference(source, name),
                self._reference(destination, name),
                job_id=job_id,
                location=location,
                job_config=config,
                timeout=self.job_timeout_seconds,
                retry=self.retry,
            )
        except Conflict:
            # The answer to an earlier try of this request was lost. The id is this
            # call's own, so the job that holds it is the one to wait for.
            taken = self.client.get_job(
                job_id,
                location=location,
                timeout=self.job_timeout_seconds,
                retry=self.retry,
            )
            if not isinstance(taken, bigquery.CopyJob):
                raise
            job = taken
        while not job.done(timeout=self.job_timeout_seconds, retry=self.retry):
            if stopped():
                # What stopped the run is the error to show, not a cancel that failed.
                with suppress(Exception):
                    job.cancel(timeout=COPY_CANCEL_SECONDS, retry=None)
                return
            if monotonic() >= deadline:
                job.cancel(timeout=self.job_timeout_seconds, retry=self.retry)
                raise WarehouseRefusal(
                    "warehouse_query_timeout",
                    field="warehouse.settings.job_timeout_seconds",
                    value=self.job_timeout_seconds,
                    rule=f"The copy of {name} exceeded its deadline.",
                    suggestion="Raise job_timeout_seconds.",
                )
            sleep(COPY_POLL_SECONDS)
        # A finished job answers without a request, and raises when it failed.
        job.result()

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
        *,
        most_bytes: int = MAX_QUERY_BYTES,
    ) -> list[tuple[Any, ...]]:
        cap = min(self.maximum_bytes_billed, most_bytes)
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

    def dry_run(
        self,
        sql: str,
        parameters: Sequence[
            bigquery.ScalarQueryParameter | bigquery.ArrayQueryParameter
        ] = (),
    ) -> tuple[int, tuple[str, ...]]:
        config = bigquery.QueryJobConfig(
            dry_run=True,
            query_parameters=list(parameters),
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
        return self.function_names(cloud_sql.refuse_name(dataset))

    def function_names(self, dataset: str) -> tuple[str, ...]:
        """Of any dataset BigQuery lists, whose name need not be one the core makes."""
        reference = bigquery.DatasetReference(self.client.project, dataset)
        return tuple(
            routine.routine_id
            for routine in self.client.list_routines(
                reference, timeout=self.job_timeout_seconds, retry=self.retry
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
        # The document's own token address could send the signed login elsewhere.
        return {
            **{key: info[key] for key in (*DBT_KEYS, "project_id", "type")},
            "token_uri": cloud_sql.GOOGLE_TOKEN_ENDPOINT,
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


class DecimalTypes(BigQueryTypeMapper):
    """dlt asks for NUMERIC(38, 2), which BigQuery refuses: a NUMERIC has at most 29
    digits before the point, whatever its scale. This asks for those, as dlt's own
    NUMERIC(38, 9) does, and a larger number then fails the load."""

    def to_db_decimal_type(self, column: TColumnSchema) -> str:
        precision, scale = column.get("precision"), column.get("scale")
        if precision and scale and scale <= NUMERIC_SCALE and precision <= 38:
            column = {**column, "precision": min(precision, NUMERIC_WHOLE + scale)}
        return super().to_db_decimal_type(column)


class BigQueryWarehouse(PruningWarehouse):
    type = sql_dialect = "bigquery"
    provider_errors = (GoogleAPIError, GoogleAuthError)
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
        self.max_copy_bytes = byte_cap(
            config.settings.get("max_copy_bytes_per_run", DEFAULT_COPY_BYTES),
            "max_copy_bytes_per_run",
        )
        self.threads = threads(config)
        self._admission = Lock()

    def _driver(self) -> BigQueryDriver:
        connection = self._run_connection
        driver = driver_from_env(
            OWNER_VARIABLE,
            self.project,
            maximum_bytes_billed=self.maximum_bytes_billed,
            job_timeout_seconds=self.job_timeout_seconds,
        )
        if connection is not None:

            def admit_query(amount: int) -> int:
                with self._admission:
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

    def _allowance(self) -> bigquery_sample.Allowance:
        """What an administrator allows for the profile of a view that BigQuery has to
        read whole, and how it is taken from the day's profiling limit."""
        connection = self._run_connection
        if connection is None:
            return bigquery_sample.NOTHING_ALLOWED

        def take(amount: int) -> None:
            with self._admission:
                reserve(connection, self.type, amount, profile=True)

        return bigquery_sample.Allowance(profile_bytes(connection, self.type), take)

    def reserve_copy(self, amount: int) -> None:
        """Takes the bytes from the project's daily limit, before they are read."""
        reserve(self.confirm_prune_locks(), self.type, amount)

    def _sample_driver(self) -> BigQueryDriver:
        """A driver whose requests end sooner than a model's build may."""
        quick = copy(self)
        quick.job_timeout_seconds = min(
            bigquery_sample.REQUEST_SECONDS, self.job_timeout_seconds
        )
        return quick._driver()

    def _sample_home(
        self, driver: BigQueryDriver, run_id: str
    ) -> bigquery_sample.Home | None:
        """The dataset of the served run's marts, which the owner alone can read. None
        when it is not there or not the core's: then no table is made anywhere."""
        dataset = run_schema(run_id)
        # Without an answer only the views lose their sample.
        with suppress(*self.provider_errors, WarehouseError):
            if self._owned_run(driver, dataset, run_id):
                return bigquery_sample.Home(dataset, self.location)
        return None

    def sample(self, relation: ModelPreviewRelation, rows: int) -> Sample | None:
        driver = self._sample_driver()
        return bigquery_sample.read_sample(
            driver,
            self.project,
            relation,
            rows,
            source_rows=rows,
            allowance=self._allowance(),
            home=self._sample_home(driver, relation.publication_run),
        )

    def samples(
        self,
        relations: Mapping[str, ModelPreviewRelation],
        rows: int,
        milliseconds: dict[str, int],
    ) -> dict[str, Sample]:
        driver = self._sample_driver()
        (run_id,) = {relation.publication_run for relation in relations.values()}
        return bigquery_sample.read_samples(
            driver,
            self.project,
            relations,
            rows,
            allowance=self._allowance(),
            home=self._sample_home(driver, run_id),
            milliseconds=milliseconds,
        )

    def defined_functions(self) -> frozenset[str] | None:
        """The functions of every dataset of the Google Cloud project."""
        driver = self._sample_driver()
        try:
            with ThreadPoolExecutor(bigquery_sample.AT_ONCE) as pool:
                listed = pool.map(driver.function_names, driver.list_datasets())
                return frozenset(name.lower() for names in listed for name in names)
        except (*self.provider_errors, OSError) as error:
            logger.warning(
                "BigQuery did not list the project's functions, so no dbt model has a "
                "preview: %s",
                type(error).__name__,
            )
            return None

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
            staging_dataset_name_layout=STAGING_LAYOUT,
            type_mapper=DecimalTypes,
        )

    def dlt_read_destination(self) -> Destination[Any, Any]:
        return self.dlt_destination()

    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        self.confirm_prune_locks()
        driver = self._driver()
        sql = cloud_sql.bigquery_orphan_keys(
            record_table, run_schema(self._run_id), model, column
        )
        parameters = (bigquery.ScalarQueryParameter("limit", "INT64", limit),)
        # What is reserved of the day's allowance is not given back, so it is what
        # this query reads and not the project's cap for any query. A dry run is free.
        read, tables = driver.dry_run(sql, parameters)
        (row,) = driver.query(
            sql,
            parameters,
            most_bytes=read + cloud_sql.LEAST_BILLED_BYTES * max(len(tables), 2),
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
                "token_uri": cloud_sql.GOOGLE_TOKEN_ENDPOINT,
                **{
                    key: "{{ env_var('DBT_ENV_SECRET_BIGQUERY_" + key.upper() + "') }}"
                    for key in DBT_KEYS
                },
            },
        }

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        info = credential_info(OWNER_VARIABLE)
        if self._run_connection is not None and run_id == self._run_id:
            self.prepare_datasets(run_id, (), ())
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
            rule=f"The {dataset} dataset needs this installation's Metrics Book "
            "labels and an access list with the configured owner alone.",
            suggestion="Give this stack a Google Cloud project of its own, or delete "
            "the dataset once you know that nobody needs its rows.",
        )

    def _shared(self, dataset: str) -> WarehouseRefusal:
        """This installation's own dataset, which somebody else was let into."""
        return WarehouseRefusal(
            "publish_foreign_marts",
            field="warehouse.settings.project",
            value=self.project,
            rule=f"The access list of the {dataset} dataset must hold the configured "
            "owner alone.",
            suggestion=f"In BigQuery, make the configured service account the only "
            f"entry in the access list of {dataset}, as OWNER. That changes no row. If "
            "another entry could write, look at the rows first: a changed one goes "
            "into every later number.",
        )

    def _refuse_unless_owned(
        self, driver: BigQueryDriver, dataset: str, labels: Mapping[str, str]
    ) -> None:
        if not labels.items() <= driver.dataset_labels(dataset).items():
            raise self._foreign(dataset)
        if not driver.dataset_owned(dataset):
            raise self._shared(dataset)

    def _installation(self) -> dict[str, str]:
        connection = self._run_connection
        if connection is None:
            raise WarehouseError("installation_unreadable")
        return {INSTALLATION_LABEL: installation_id(connection)}

    def _run_labels(self, run_id: str) -> dict[str, str]:
        return {"mb_run": "true", "mb_run_id": run_id, **self._installation()}

    def _owned(
        self, driver: BigQueryDriver, dataset: str, labels: Mapping[str, str]
    ) -> bool:
        carried = driver.dataset_labels(dataset)
        return labels.items() <= carried.items() and driver.dataset_owned(dataset)

    def _owned_run(
        self, driver: BigQueryDriver, dataset: str, expected: str | None
    ) -> str | None:
        """The run whose dataset this is, when this installation made it."""
        run_id = driver.dataset_labels(dataset).get("mb_run_id", "")
        try:
            refuse_unless_run_id(run_id)
        except WarehouseError:
            return None
        if (
            (expected is None or run_id == expected)
            and run_schema(run_id) == dataset
            and self._owned(driver, dataset, self._run_labels(run_id))
        ):
            return run_id
        return None

    def _refuse_foreign_run(self, driver: BigQueryDriver) -> str:
        dataset = run_schema(self._run_id)
        if not driver.dataset_exists(dataset):
            raise self._foreign(dataset)
        self._refuse_unless_owned(driver, dataset, self._run_labels(self._run_id))
        return dataset

    def prepare_datasets(
        self, run_id: str, build_schemas: Collection[str], raw_schemas: Collection[str]
    ) -> None:
        """Makes each dataset the run loads into and builds in, for the owner alone.

        dlt and dbt make a missing dataset themselves, and every Viewer of the
        project can read one of those. So a caller names every dataset they use, and
        each raw one brings the one dlt stages a merge in. One that exists is compared
        with what this would have made, before any is made."""
        run_dataset = run_schema(run_id)
        wanted = {
            **dict.fromkeys(
                (*build_schemas, *raw_schemas, *map(staging_dataset, raw_schemas)),
                self._installation(),
            ),
            run_dataset: self._run_labels(run_id),
        }
        driver = self._driver()
        missing = []
        for dataset, labels in sorted(wanted.items()):
            # Another run's dataset is no place to build, whoever made it.
            if dataset != run_dataset and re.fullmatch(RUN_SCHEMA, dataset):
                raise self._foreign(dataset)
            if not driver.dataset_exists(dataset):
                missing.append(dataset)
            else:
                self._refuse_unless_owned(driver, dataset, labels)
        for dataset in missing:
            driver.create_dataset(dataset, self.location, wanted[dataset])

    def views(self, datasets: Collection[str]) -> dict[tuple[str, str], str]:
        """Each view that BigQuery has in these datasets, by dataset and name, and
        whether it is a `view` or a `materialized_view`."""
        driver = self._driver()
        return {
            (dataset, name): kind
            for dataset in sorted(datasets)
            if driver.dataset_exists(dataset)
            for name, kind in driver.view_kinds(dataset).items()
        }

    def refuse_missing_served_marts(
        self,
        served_run: str,
        models: Collection[str],
        left_out: Mapping[str, bool] = MappingProxyType({}),
    ) -> None:
        """Refuses unless the served run's dataset is this installation's and holds
        a table for each model. It reads metadata only. left_out names the marts a
        build of part of the project may not make itself, each with whether it is
        incremental: dbt can make any other from nothing without losing a row."""
        if not models:
            return
        labels = self._run_labels(served_run)
        driver = self._driver()
        dataset = run_schema(served_run)
        tables: frozenset[str] = frozenset()
        if (
            driver.dataset_exists(dataset)
            and labels.items() <= driver.dataset_labels(dataset).items()
        ):
            self._refuse_unless_owned(driver, dataset, labels)
            tables = driver.table_names(dataset)
        missing = sorted(set(models) - tables)
        if not missing:
            return
        names = ", ".join(missing)
        if not any(left_out.get(name, True) for name in missing):
            raise WarehouseRefusal(
                BUILD_SERVED_MART_MISSING,
                field="args.select",
                value=names,
                rule="A build of part of the project copies each served mart it leaves "
                f"out, so each one must be a table in {dataset}, a dataset this "
                "installation made.",
                suggestion=f"Build {names} in the same run too, or run the chain "
                "without select and exclude.",
            )
        suggestion = (
            "Restore the table if it was deleted: BigQuery keeps one for seven days, "
            f"by default. {cloud_sql.REBUILD}"
        )
        if not left_out.keys().isdisjoint(missing):
            suggestion += (
                f" It must then build {names} too: select it, or run without select "
                "and exclude."
            )
        raise WarehouseRefusal(
            BUILD_SERVED_MART_MISSING,
            field="args.full_refresh",
            value=names,
            rule="A run adds to the served run's incremental marts, so each one "
            f"must be a table in {dataset}, a dataset this installation made.",
            suggestion=suggestion,
        )

    def copy_served_marts(
        self,
        served_run: str,
        models: Collection[str],
        left_out: Mapping[str, bool] = MappingProxyType({}),
    ) -> None:
        """Copies each model's table from the served run's dataset into this run's,
        over what a stopped try left there, as many at a time as dbt has threads. A
        copy and not a clone: BigQuery ends a chain of clones at three. After a failure
        or a stop no further copy starts, and those that run are cancelled."""
        if not models:
            return
        self.refuse_missing_served_marts(served_run, models, left_out)
        driver = self._driver()
        dataset = self._refuse_foreign_run(driver)
        source, confirming, failed = run_schema(served_run), Lock(), Event()

        def copy(model: str) -> None:
            if failed.is_set():
                return
            try:
                with confirming:
                    self.confirm_prune_locks()
                driver.copy_table(model, source, dataset, self.location, failed.is_set)
            except BaseException:
                failed.set()
                raise

        with ThreadPoolExecutor(self.threads) as pool:
            try:
                for _ in pool.map(copy, sorted(set(models))):
                    pass
            except BaseException:
                failed.set()
                raise

    def source_marts(self, names: Collection[str]) -> tuple[SourceTable, ...]:
        """Each mart this run built, by name, from its table's metadata."""
        if not names:
            return ()
        driver = self._driver()
        dataset = self._refuse_foreign_run(driver)
        marts = []
        for name in sorted(set(names)):
            table = driver.table(dataset, name)
            if table is None:
                raise WarehouseRefusal(
                    COPY_MART_MISSING,
                    field="marts",
                    value=name,
                    rule=f"Each mart must be a table in {dataset} after the build.",
                    suggestion="Check that dbt built the model, as a table or "
                    "incremental and not as a view.",
                )
            marts.append(source_table(name, table))
        return tuple(marts)

    def modified(self, names: Collection[str]) -> dict[str, datetime | None]:
        """When BigQuery last changed each of these marts of the run."""
        if not names:
            return {}
        driver = self._driver()
        dataset = self._refuse_foreign_run(driver)
        times: dict[str, datetime | None] = {}
        for name in names:
            table = driver.table(dataset, name)
            times[name] = None if table is None else table.modified
        return times

    def partitions(self, names: Collection[str]) -> dict[str, dict[str, Partition]]:
        """BigQuery's record of each partition of these marts of the run, from one
        query. A mart without a partition, or with a record that lacks a value, has
        none here: the comparison then takes each of its partitions as changed."""
        if not names:
            return {}
        driver = self._driver()
        rows = driver.query(
            cloud_sql.bigquery_partitions(self._refuse_foreign_run(driver)),
            [bigquery.ArrayQueryParameter("names", "STRING", sorted(names))],
            most_bytes=PARTITION_READING_BYTES,
        )
        readings: dict[str, dict[str, Partition]] = {name: {} for name in names}
        incomplete = set()
        for name, partition_id, count, logical_bytes, modified in rows:
            if None in (count, logical_bytes, modified):
                incomplete.add(name)
                continue
            read = Partition(count, logical_bytes, modified)
            # The partition of out-of-range dates has a row for each storage tier.
            if held := readings[name].get(partition_id):
                read = Partition(
                    held.rows + read.rows,
                    held.logical_bytes + read.logical_bytes,
                    max(held.modified, read.modified),
                )
            readings[name][partition_id] = read
        return {**readings, **{name: {} for name in incomplete}}

    def raw_datasets(self) -> tuple[str, ...]:
        """The datasets dlt loaded into, without the ones it stages a merge in. One
        that this installation did not make, or shares, refuses."""
        driver = self._driver()
        found = [name for name in driver.list_datasets() if name.startswith("raw_")]
        datasets = []
        for dataset in found:
            self._refuse_unless_owned(driver, dataset, self._installation())
            # dlt completes a load in the dataset itself, never where it stages one.
            if any(
                staging_dataset(raw) == dataset for raw in found
            ) and "_dlt_loads" not in driver.table_names(dataset):
                continue
            datasets.append(dataset)
        return tuple(datasets)

    def kept_tables(
        self, dataset: str, names: Collection[str] | None = None
    ) -> tuple[SourceTable, ...]:
        """The tables of a dataset this installation made: all of them, or those of
        these names that are there. Anything but a table refuses, as a copy would
        leave it out."""
        driver = self._driver()
        if names is not None and not driver.dataset_exists(dataset):
            return ()
        self._refuse_unless_owned(driver, dataset, self._installation())
        tables = []
        for info in driver.list_tables(dataset):
            if names is not None and info.name not in names:
                continue
            table = driver.table(dataset, info.name)
            if table is None:
                raise WarehouseRefusal(
                    COPY_RAW_UNKNOWN,
                    field=f"{dataset}.{info.name}",
                    value=info.kind,
                    rule="Only a table can be copied, and leaving something out would "
                    "lose it without a word.",
                    suggestion="Drop it in BigQuery if nobody needs it, then run "
                    "copy_raw again. A model can make a table of it first.",
                )
            tables.append(source_table(info.name, table, kept_column))
        return tuple(tables)

    def stored_schemas(self, dataset: str, version_bytes: int) -> tuple[str, ...]:
        """dlt's own description of the dataset's tables, one text for each schema.
        version_bytes is the size of the table that keeps them."""
        if version_bytes > MOST_STORED_SCHEMA_BYTES:
            raise WarehouseRefusal(
                COPY_RAW_UNKNOWN,
                field=f"{dataset}._dlt_version",
                value=version_bytes,
                rule="The runner reads dlt's stored schemas into memory, at most "
                f"{MOST_STORED_SCHEMA_BYTES} bytes of them for a dataset.",
                suggestion="Look for what wrote so much to the table. Old versions of "
                "a schema may go: keep each schema's newest row.",
            )
        rows = self._driver().query(
            cloud_sql.bigquery_stored_schemas(dataset),
            most_bytes=cloud_sql.billed_bytes(version_bytes),
        )
        return tuple(str(text) for (text,) in rows)

    def drop_run_datasets(
        self, kept: Collection[str], *, dry_run: bool = False
    ) -> tuple[str, ...]:
        """Deletes each run dataset this installation made whose run is neither in
        kept nor this one. Returns those runs; a dry run only returns them.

        A run the app database does not know was made after the backup it was
        restored from. It may be the newest published one, so its dataset stays."""
        connection = self.confirm_prune_locks()
        driver = self._driver()
        schemas = {run_schema(run_id) for run_id in (*kept, self._run_id)}
        # Two run ids can share a dataset name; the label must be the recorded one.
        recorded = {
            run_schema(run.run_id): run.run_id
            for run in replay_publications(connection)
        }
        dropped = []
        for dataset in driver.list_datasets():
            if not re.fullmatch(RUN_SCHEMA, dataset) or dataset in schemas:
                continue
            run_id = self._owned_run(driver, dataset, recorded.get(dataset))
            if run_id is None:
                continue
            if not connection.execute(
                "select 1 from run where id = %s", (run_id,)
            ).fetchone():
                logger.warning(
                    "run_dataset_kept: the app database does not know the run of %s, "
                    "which may hold rows that no other has. Delete it by hand when "
                    "they are not needed",
                    dataset,
                )
                continue
            if not dry_run:
                self.confirm_prune_locks()
                driver.delete_dataset(dataset)
            dropped.append(run_id)
        return tuple(dropped)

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


def installation_id(connection: Connection) -> str:
    row = connection.execute("select id from public.installation").fetchone()
    if row is None:
        raise WarehouseError("installation_unreadable")
    return str(row[0])


def staging_dataset(raw: str) -> str:
    return STAGING_LAYOUT % raw


def declared_type(field: bigquery.SchemaField) -> str:
    """The column's type as SQL writes it, from the API's parts of it."""
    sizes = [
        str(size)
        for size in (field.max_length, field.precision, field.scale)
        if size is not None
    ]
    declared = f"{field.field_type}({', '.join(sizes)})" if sizes else field.field_type
    return f"ARRAY<{declared}>" if field.mode == "REPEATED" else declared


def source_column(mart: str, field: bigquery.SchemaField) -> SourceColumn:
    declared = declared_type(field)
    lake = lake_type(declared)
    if lake is None:
        raise WarehouseRefusal(
            COPY_TYPE_REFUSED,
            field=f"{mart}.{field.name}",
            value=declared,
            rule=f"The column {field.name} of {mart} is {declared}, which the marts "
            "lake cannot hold.",
            suggestion=f"In the model, {cast_advice(field.name, declared)}.",
        )
    return SourceColumn(field.name, declared, lake)


def kept_column(table: str, field: bigquery.SchemaField) -> SourceColumn:
    """A column of a raw table or a snapshot. Nothing can be cast before it is stored,
    so a BIGNUMERIC, which DuckDB cannot read, comes as text. An empty lake type is one
    that no copy holds."""
    declared = declared_type(field)
    if big := re.fullmatch(r"BIGNUMERIC(?:\((\d+)(?:, (\d+))?\))?", declared):
        precision, scale = big[1], int(big[2] or 0)
        exact = precision and int(precision) <= DUCKDB_DIGITS
        kind = f"DECIMAL({precision}, {scale})" if exact else "VARCHAR"
        return SourceColumn(field.name, declared, kind, as_text=True)
    return SourceColumn(field.name, declared, lake_type(declared) or "")


def source_table(
    name: str,
    table: bigquery.Table,
    column_of: Callable[[str, bigquery.SchemaField], SourceColumn] = source_column,
) -> SourceTable:
    if table.num_rows is None or table.num_bytes is None:
        raise WarehouseError(f"{name}: BigQuery gave no size for the table")
    # Ingestion time partitioning names no column, so its grain says nothing.
    partitioning = table.time_partitioning
    column = partitioning.field if partitioning else None
    return SourceTable(
        name,
        tuple(column_of(name, field) for field in table.schema),
        table.num_rows,
        table.num_bytes,
        partition_column=column,
        partition_grain=partitioning.type_.lower() if column else None,
        clustering=tuple(table.clustering_fields or ()),
        filter_required=bool(table.require_partition_filter),
        modified=table.modified,
    )


def benchmark_refusal() -> WarehouseRefusal:
    return WarehouseRefusal(
        "benchmark_warehouse_bills",
        field="warehouse.type",
        value="bigquery",
        rule="A benchmark builds the sample in a place of its own, and this warehouse "
        "bills each query and has none.",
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


def byte_cap(value: object, setting: str = "max_bytes_billed_per_query") -> int:
    if (
        not isinstance(value, int)
        or isinstance(value, bool)
        or not 1 <= value <= MAX_QUERY_BYTES
    ):
        raise WarehouseRefusal(
            "warehouse_byte_cap",
            field=f"warehouse.settings.{setting}",
            value=value,
            rule=f"The byte cap must be an integer from 1 to {MAX_QUERY_BYTES}.",
            suggestion=f"Use a positive signed 64-bit {setting}.",
        )
    return value


def warehouse(config: WarehouseConfig) -> BigQueryWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    return BigQueryWarehouse(config)
