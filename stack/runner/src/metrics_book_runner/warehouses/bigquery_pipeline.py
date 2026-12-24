"""Observe and stop only the durably registered BigQuery jobs of one invocation."""

import sys
from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from copy import deepcopy
from datetime import datetime
from functools import wraps
from inspect import signature
from time import monotonic, sleep
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from google.api_core.client_options import ClientOptions
from google.api_core.exceptions import BadGateway, GatewayTimeout, NotFound
from google.api_core.retry import Retry, if_transient_error
from google.cloud import bigquery
from google.cloud.bigquery.enums import QueryApiMethod
from requests.exceptions import Timeout

from metrics_book_runner.warehouses.pipeline_child import (
    BYTE_CAP,
    ENGINE,
    IDENTITY,
    LOCATION,
    PROJECT,
)
from metrics_book_runner.warehouses.pipeline_receipts import (
    ReceiptClient,
    Submission,
    read_submissions,
)
from metrics_book_runner.warehouses.resource_policy import (
    PipelineObservation,
    monitor_provider_child,
    overall_limit,
)

if TYPE_CHECKING:
    from metrics_book_runner.warehouses import WarehouseChildMonitor
    from metrics_book_runner.warehouses.bigquery import BigQueryWarehouse

LABEL = "metrics_book_invocation"
REQUEST_SECONDS = 5
# How long BigQuery may leave every question about the jobs unanswered, and how long the
# jobs of a child that has ended may take to settle.
PATIENCE_SECONDS = 30
CANCEL_WORKERS = 32
CANCEL_REQUEST_SECONDS = 1
NO_RETRY = Retry(predicate=lambda _: False)
ACTIVE_STATES = {"PENDING", "RUNNING"}


def _tagged_method(
    method: Callable[..., Any],
    config_type: type[Any],
    identity: str,
    cap: int,
    project: str,
    location: str,
    record: Callable[..., None],
) -> Callable[..., Any]:
    contract = signature(method)

    @wraps(method)
    def submit(*args: Any, **kwargs: Any) -> Any:
        call = contract.bind(*args, **kwargs)
        client = call.arguments["self"]
        target_project = call.arguments.get("project") or client.project
        target_location = call.arguments.get("location") or client.location or location
        if (
            target_project != project
            or target_location.casefold() != location.casefold()
        ):
            raise RuntimeError("warehouse_pipeline_bigquery_scope")
        existing = call.arguments.get("job_config")
        config = deepcopy(existing) if existing is not None else config_type()
        config.labels = {**(config.labels or {}), LABEL: identity}
        if isinstance(config, bigquery.QueryJobConfig):
            call.arguments["api_method"] = QueryApiMethod.INSERT
            call.arguments["job_retry"] = None
            if config.dry_run:
                call.arguments["job_config"] = config
                return method(*call.args, **call.kwargs)
            config.maximum_bytes_billed = min(config.maximum_bytes_billed or cap, cap)
        supplied = call.arguments.get("job_id")
        prefix = call.arguments.get("job_id_prefix") or ""
        key = supplied or f"{prefix}mb_{uuid4().hex}"
        record(key, project, target_location)
        call.arguments.update(
            job_config=config, project=project, location=target_location, job_id=key
        )
        return method(*call.args, **call.kwargs)

    return submit


def _query_and_wait(self: bigquery.Client, query: str, **options: Any) -> Any:
    # The pinned Google DB-API cursor uses query_and_wait. Route that call
    # through the registered jobs.insert path and retain ordinary result paging.
    if options.get("query_results_format") or options.get("compression_codec"):
        raise RuntimeError("warehouse_pipeline_unobservable_bigquery_result_format")
    wait_timeout = options.get("wait_timeout")
    if type(wait_timeout) not in {int, float}:
        wait_timeout = None
    retry = options.get("retry", bigquery.DEFAULT_RETRY)
    job = self.query(
        query,
        job_config=options.get("job_config"),
        location=options.get("location"),
        project=options.get("project"),
        retry=retry,
        timeout=options.get("api_timeout"),
        timestamp_precision=options.get("timestamp_precision"),
    )
    return job.result(
        timeout=wait_timeout,
        retry=retry,
        job_retry=None,
        page_size=options.get("page_size"),
        max_results=options.get("max_results"),
    )


def _unobservable(*args: Any, **kwargs: Any) -> Any:
    raise RuntimeError("warehouse_pipeline_unobservable_bigquery_operation")


def billed_bytes(
    job: bigquery.QueryJob | bigquery.LoadJob | bigquery.CopyJob,
) -> int | None:
    """What the job was billed, or None while BigQuery has not said. A query that
    failed, as dlt's first one does for a table it is about to make, never gets a
    number: BigQuery bills nothing for it. A script whose last step failed, and work
    that was cancelled, do get one. Should it be missing, they count as the most they
    can have cost, so that no load waits for a number that never comes."""
    if not isinstance(job, bigquery.QueryJob):
        return 0
    amount: int | None = job.total_bytes_billed
    error = job.error_result if job.state == "DONE" else None
    if amount is not None or not error:
        return amount
    if error.get("reason") == "stopped" or job.statement_type == "SCRIPT":
        most: int | None = job.maximum_bytes_billed
        return most
    return 0


def install_child(raw_identity: str, cap: int, project: str, location: str) -> None:
    identity = UUID(raw_identity).hex
    if cap <= 0:
        raise RuntimeError("warehouse_pipeline_invalid_bigquery_cap")
    record = ReceiptClient().record
    operations = {
        "query": bigquery.QueryJobConfig,
        "load_table_from_uri": bigquery.LoadJobConfig,
        "load_table_from_file": bigquery.LoadJobConfig,
        "copy_table": bigquery.CopyJobConfig,
    }
    for name, config in operations.items():
        method = getattr(bigquery.Client, name)
        setattr(
            bigquery.Client,
            name,
            _tagged_method(method, config, identity, cap, project, location, record),
        )
    bigquery.Client.query_and_wait = _query_and_wait  # type: ignore[method-assign]
    for name in ("insert_rows", "insert_rows_json", "extract_table"):
        setattr(bigquery.Client, name, _unobservable)


class BigQueryPipeline:
    def __init__(
        self,
        client_factory: Callable[[], bigquery.Client],
        project: str,
        location: str,
        identity: UUID,
        cap: int,
        submissions: Callable[[], list[Submission]],
    ) -> None:
        self.client_factory = client_factory
        self.project = project
        self.location = location
        self.identity = identity
        self.cap = cap
        self.submissions = submissions
        self.billed: dict[str, int] = {}
        self.terminal: set[str] = set()
        self.next_sample = 0
        self.unanswered: dict[str, float] = {}
        self.silent_since: float | None = None

    @property
    def environment(self) -> Mapping[str, str]:
        return {
            ENGINE: "bigquery",
            IDENTITY: str(self.identity),
            BYTE_CAP: str(self.cap),
            PROJECT: self.project,
            LOCATION: self.location,
        }

    def preflight(self) -> None:
        # A missing exact id confirms access to the bounded metadata path.
        with self.client_factory() as client, suppress(NotFound):
            client.get_job(
                f"mb_probe_{self.identity.hex}",
                project=self.project,
                location=self.location,
                timeout=REQUEST_SECONDS,
                retry=NO_RETRY,
            )

    def _job(
        self, client: bigquery.Client, item: Submission, timeout: float
    ) -> bigquery.QueryJob | bigquery.LoadJob | bigquery.CopyJob | None:
        if (
            item.project != self.project
            or item.location.casefold() != self.location.casefold()
        ):
            raise RuntimeError("warehouse_pipeline_bigquery_scope")
        try:
            job = client.get_job(
                item.key,
                project=item.project,
                location=item.location,
                timeout=timeout,
                retry=NO_RETRY,
            )
        except NotFound:
            return None
        if (
            job.job_id != item.key
            or job.project != self.project
            or (job.location or "").casefold() != item.location.casefold()
            or (job.labels or {}).get(LABEL) != self.identity.hex
            or job.state not in ACTIVE_STATES | {"DONE"}
            or not isinstance(
                job, (bigquery.QueryJob, bigquery.LoadJob, bigquery.CopyJob)
            )
        ):
            raise RuntimeError("warehouse_pipeline_bigquery_unverified_job")
        return job

    def _unanswered(self, key: str, error: Exception) -> None:
        """Lets a lost answer about one job pass, and raises it when that job, or every
        job asked about, went unanswered for too long. Each has its own byte cap
        meanwhile."""
        if not (
            if_transient_error(error)
            # Google's sign-in marks its own passing errors so.
            or getattr(error, "retryable", False)
            or isinstance(error, (Timeout, BadGateway, GatewayTimeout))
        ):
            raise error
        now = monotonic()
        if self.silent_since is None:
            self.silent_since = now
        if not self.unanswered:
            print(
                "mbr: BigQuery did not say how a job is doing "
                f"({type(error).__name__}); asking again",
                file=sys.stderr,
            )
        since = min(self.silent_since, self.unanswered.setdefault(key, now))
        if now - since > PATIENCE_SECONDS:
            raise error

    def _pending(self) -> list[Submission]:
        return [item for item in self.submissions() if item.key not in self.terminal]

    def _sample(self, client: bigquery.Client) -> PipelineObservation:
        deadline = monotonic() + REQUEST_SECONDS
        pending = self._pending()
        complete = True
        if pending:
            start = self.next_sample % len(pending)
            for offset, item in enumerate(pending[start:] + pending[:start]):
                remaining = deadline - monotonic()
                if remaining <= 0:
                    self.next_sample = start + offset
                    complete = False
                    break
                try:
                    job = self._job(client, item, remaining)
                except Exception as error:
                    self._unanswered(item.key, error)
                    complete = False
                    continue
                self.unanswered.pop(item.key, None)
                self.silent_since = None
                if job is None or job.state in ACTIVE_STATES:
                    complete = False
                if job is None:
                    continue
                amount = billed_bytes(job)
                if amount is None:
                    complete = False
                    continue
                self.billed[item.key] = max(self.billed.get(item.key, 0), amount)
                if job.state == "DONE":
                    self.terminal.add(item.key)
        return PipelineObservation(sum(self.billed.values()), complete)

    def observe(self, *, final: bool) -> PipelineObservation:
        with self.client_factory() as client:
            final_deadline = monotonic() + PATIENCE_SECONDS if final else 0
            while True:
                result = self._sample(client)
                if result.settled or monotonic() >= final_deadline:
                    return result
                sleep(0.25)

    def cancel(self) -> None:
        pending = self._pending()
        if not pending:
            return
        with self.client_factory() as client:

            def cancel_one(item: Submission) -> tuple[bool, int | None]:
                try:
                    job = self._job(client, item, CANCEL_REQUEST_SECONDS)
                    if job is None:
                        return True, None
                    if job.state == "DONE":
                        return True, billed_bytes(job)
                    client.cancel_job(
                        item.key,
                        project=item.project,
                        location=item.location,
                        timeout=CANCEL_REQUEST_SECONDS,
                        retry=NO_RETRY,
                    )
                except Exception:
                    return False, None
                return True, None

            # Visit all bounded receipts, even when earlier lookups time out.
            # Every lookup and cancellation has its own bounded deadline.
            with ThreadPoolExecutor(max_workers=CANCEL_WORKERS) as pool:
                results = list(pool.map(cancel_one, pending))
            # A fresh recovery meter must retain terminal proof from all the
            # earlier bounded calls instead of asking the serial final poll to
            # fetch everything within its shorter deadline.
            for item, (_, amount) in zip(pending, results, strict=True):
                if amount is not None:
                    self.billed[item.key] = max(self.billed.get(item.key, 0), amount)
                    self.terminal.add(item.key)
            if not all(confirmed for confirmed, _ in results):
                raise RuntimeError("warehouse_pipeline_bigquery_cancel_unconfirmed")


def monitor_bigquery_child(
    warehouse: "BigQueryWarehouse", kind: str
) -> "WarehouseChildMonitor | None":
    from metrics_book_runner.warehouses.bigquery import (
        OWNER_VARIABLE,
        credential_info,
        service_account_info,
    )

    connection = warehouse._run_connection

    def telemetry(identity: UUID, started: datetime) -> BigQueryPipeline:
        assert connection is not None
        credentials = service_account_info(credential_info(OWNER_VARIABLE))
        configured = overall_limit(connection, warehouse.type)
        cap = min(warehouse.maximum_bytes_billed, max(1, configured or 1))
        return BigQueryPipeline(
            lambda: bigquery.Client(
                project=warehouse.project,
                credentials=credentials,
                client_options=ClientOptions(
                    api_endpoint="https://bigquery.googleapis.com"
                ),
            ),
            warehouse.project,
            warehouse.location,
            identity,
            cap,
            lambda: read_submissions(connection, warehouse.type, identity),
        )

    return monitor_provider_child(
        connection, warehouse.type, warehouse._run_id, telemetry
    )
