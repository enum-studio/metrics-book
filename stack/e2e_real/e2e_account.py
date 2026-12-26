"""The real BigQuery account, as the test sees it beside the core: what is there, what
was billed, every row of a table by another way than the copy's, and the cleanup.

It deletes a dataset only if a maintainer listed it, or if its labels say that this
run's installation made it. Nothing here prints a name of the project or the account."""

import json
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

from e2e_compare import Rows
from google.cloud import bigquery
from preflight import billed_bytes, refuse_namespace, refuse_total_billed

from metrics_book_runner.warehouses.bigquery import (
    INSTALLATION_LABEL,
    OWNER_VARIABLE,
    driver_from_env,
)

# A dataset the test itself makes, to see that the core leaves it alone.
DECOY_LABEL = "mb_e2e_decoy"
REQUEST_SECONDS = 60
LEAST_QUERY_BYTES = 10 * 2**20
# Google's clock and this machine's need not agree.
CLOCK_SLACK = timedelta(minutes=5)
PROJECT_VIEWERS = {"role": "READER", "specialGroup": "projectReaders"}


class Account:
    def __init__(
        self,
        settings: Mapping[str, Any],
        installation: str,
        total_bytes: int,
        client: Any = None,
    ) -> None:
        self.installation, self.total_bytes = installation, total_bytes
        self.location = settings["location"]
        self.client = client or self._owner(settings)
        self.began = datetime.now(UTC)
        # The jobs the account had when this run began, which are not this run's.
        self.earlier = {job.job_id for job in self._listed(self.began - CLOCK_SLACK)}

    @staticmethod
    def _owner(settings: Mapping[str, Any]) -> Any:
        return driver_from_env(
            OWNER_VARIABLE,
            settings["project"],
            maximum_bytes_billed=settings["max_bytes_billed_per_query"],
        ).client

    # What is there.

    def datasets(self) -> set[str]:
        listed = self.client.list_datasets(timeout=REQUEST_SECONDS)
        return {dataset.dataset_id for dataset in listed}

    def start_empty(self, drop: Sequence[str]) -> list[str]:
        """Refuses a project that holds a dataset nobody listed, then deletes those a
        maintainer listed."""
        listed = refuse_namespace(self.datasets(), drop)
        for name in listed:
            print(f"e2e: deleting the listed dataset {name}", flush=True)
            self._delete(name)
        return listed

    def _is_ours(self, name: str) -> bool:
        labels = self.client.get_dataset(name, timeout=REQUEST_SECONDS).labels
        return self.installation in (
            labels.get(INSTALLATION_LABEL),
            labels.get(DECOY_LABEL),
        )

    def _delete(self, name: str) -> None:
        self.client.delete_dataset(
            name, delete_contents=True, not_found_ok=True, timeout=REQUEST_SECONDS
        )

    def add_decoy(self, name: str, labels: Mapping[str, str]) -> None:
        dataset = bigquery.Dataset(f"{self.client.project}.{name}")
        dataset.location = self.location
        dataset.labels = {**labels, DECOY_LABEL: self.installation}
        self.client.create_dataset(dataset, timeout=REQUEST_SECONDS)

    def clean_up(self, *, keep: bool) -> dict[str, list[str]]:
        """Stops this run's jobs and deletes its datasets, each on its own, so that one
        failure leaves no other behind."""
        failed: list[str] = []
        try:
            jobs = self.jobs()
        except Exception as error:
            jobs = []
            failed.append(f"the list of jobs ({type(error).__name__})")
        for job in jobs:
            if job.state != "DONE":
                try:
                    self.client.cancel_job(job.job_id, location=job.location)
                except Exception as error:
                    failed.append(f"a running job ({type(error).__name__})")
        names: list[str] = []
        try:
            there = sorted(self.datasets())
        except Exception as error:
            there = []
            failed.append(f"the list of datasets ({type(error).__name__})")
        for name in there:
            try:
                if self._is_ours(name):
                    names.append(name)
            except Exception as error:
                failed.append(f"{name}, unread ({type(error).__name__})")
        if keep:
            return {"kept": names, "failed": failed}
        dropped = []
        for name in names:
            print(f"e2e: deleting this run's dataset {name}", flush=True)
            try:
                self._delete(name)
                dropped.append(name)
            except Exception as error:
                failed.append(f"{name} ({type(error).__name__})")
        return {"dropped": dropped, "failed": failed}

    # What was billed.

    def _listed(self, since: datetime, **options: Any) -> list[Any]:
        # Without all_users BigQuery lists the jobs of this account alone.
        return list(
            self.client.list_jobs(
                min_creation_time=since,
                timeout=REQUEST_SECONDS,
                # A run has some 1,800 jobs, and Google's own page holds 50.
                page_size=1000,
                **options,
            )
        )

    def jobs(self, since: datetime | None = None) -> list[Any]:
        """This run's jobs, and the children of a script that still runs."""
        listed = self._listed(self.began - CLOCK_SLACK)
        found = [job for job in listed if job.job_id not in self.earlier]
        for job in list(found):
            if getattr(job, "statement_type", None) == "SCRIPT" and job.state != "DONE":
                found += self.client.list_jobs(
                    parent_job=job.job_id, timeout=REQUEST_SECONDS
                )
        return [job for job in found if since is None or job.created >= since]

    def billed_so_far(self) -> int:
        return billed(self.jobs())

    def refuse_overspent(self) -> int:
        """Called between the steps. The bytes this run was billed so far."""
        total = self.billed_so_far()
        refuse_total_billed(total, self.total_bytes)
        return total

    @contextmanager
    def measured(self, evidence: dict[str, Any]) -> Iterator[None]:
        """Adds what BigQuery ran and billed meanwhile, also for a step that failed."""
        before = {job.job_id for job in self.jobs()}
        started = time.monotonic()
        try:
            yield
        finally:
            evidence["seconds"] = round(time.monotonic() - started, 1)
            mine = [job for job in self.jobs() if job.job_id not in before]
            evidence["bigquery"] = summary(mine)
        evidence["billed_so_far"] = self.refuse_overspent()

    # The rows and the tables.

    def rows(self, dataset: str, name: str) -> Rows:
        """Every row through tabledata.list, which bills nothing and shares no code
        with the copy's query and Storage Read API."""
        table = self.client.get_table(f"{dataset}.{name}", timeout=REQUEST_SECONDS)
        found = self.client.list_rows(table, timeout=REQUEST_SECONDS)
        return Rows(
            tuple(field.name for field in table.schema),
            [tuple(row.values()) for row in found],
            frozenset(f.name for f in table.schema if f.field_type == "JSON"),
        )

    def tables(self, dataset: str) -> set[str]:
        listed = self.client.list_tables(dataset, timeout=REQUEST_SECONDS)
        return {table.table_id for table in listed if table.table_type == "TABLE"}

    def counts(self, dataset: str, name: str) -> dict[str, int]:
        """The events of each shop, as a materialized view answers."""
        rows = self.client.query_and_wait(
            f"select shop, events from `{dataset}`.`{name}`",
            job_config=bigquery.QueryJobConfig(
                maximum_bytes_billed=LEAST_QUERY_BYTES * 10, use_query_cache=False
            ),
            wait_timeout=REQUEST_SECONDS,
        )
        return {row["shop"]: row["events"] for row in rows}

    def expire(self, dataset: str, name: str, days: int) -> None:
        """Lets the partitions older than this many days expire, as time would."""
        table = self.client.get_table(f"{dataset}.{name}", timeout=REQUEST_SECONDS)
        partitioning = table.time_partitioning
        partitioning.expiration_ms = days * 24 * 3600 * 1000
        table.time_partitioning = partitioning
        self.client.update_table(table, ["time_partitioning"], timeout=REQUEST_SECONDS)

    @contextmanager
    def somebody_let_in(self, name: str) -> Iterator[None]:
        """The project's own viewers may read the dataset meanwhile. Nobody outside the
        disposable project is ever let in."""
        dataset = self.client.get_dataset(name, timeout=REQUEST_SECONDS)
        alone = list(dataset.access_entries)
        dataset.access_entries = [
            *alone,
            bigquery.AccessEntry.from_api_repr(PROJECT_VIEWERS),
        ]
        self.client.update_dataset(dataset, ["access_entries"], timeout=REQUEST_SECONDS)
        try:
            yield
        finally:
            dataset = self.client.get_dataset(name, timeout=REQUEST_SECONDS)
            dataset.access_entries = alone
            self.client.update_dataset(
                dataset, ["access_entries"], timeout=REQUEST_SECONDS
            )


def billed(jobs: Sequence[Any]) -> int:
    return billed_bytes(
        [
            {
                "job_id": job.job_id,
                "parent_job_id": job.parent_job_id,
                "total_bytes_billed": getattr(job, "total_bytes_billed", 0) or 0,
            }
            for job in jobs
        ]
    )


def summary(jobs: Sequence[Any]) -> dict[str, Any]:
    """The jobs by kind, without their SQL."""

    def of(chosen: Callable[[Any], bool]) -> dict[str, Any]:
        found = [job for job in jobs if chosen(job)]
        times = [(job.started, job.ended) for job in found if job.started and job.ended]
        lengths = [(end - start).total_seconds() for start, end in times]
        return {
            "jobs": len(found),
            "billed_bytes": billed(found),
            "job_seconds": round(sum(lengths), 1),
            "longest_seconds": round(max(lengths, default=0), 1),
            "from_first_to_last_seconds": round(
                (max(e for _, e in times) - min(s for s, _ in times)).total_seconds(), 1
            )
            if times
            else 0,
        }

    def text(job: Any) -> str:
        return getattr(job, "query", None) or ""

    def is_reading(job: Any) -> bool:
        return "INFORMATION_SCHEMA.PARTITIONS where table_name in" in text(job)

    def is_core_copy(job: Any) -> bool:
        return job.job_type == "copy" and job.job_id.startswith("mb_copy_")

    def is_marts_copy(job: Any) -> bool:
        return job.job_type == "query" and job.job_id.startswith("mb_copy_")

    return {
        "billed_bytes": billed(jobs),
        "failed_jobs": sum(job.error_result is not None for job in jobs),
        "loads": of(lambda job: job.job_type == "load"),
        "copies_of_served_marts": of(is_core_copy),
        "copies_by_dbt": of(lambda j: j.job_type == "copy" and not is_core_copy(j)),
        "partition_readings": of(is_reading),
        "queries_of_marts_copy": of(is_marts_copy),
        "queries_by_dbt_and_dlt": of(
            lambda j: (
                j.job_type == "query" and not is_marts_copy(j) and not is_reading(j)
            )
        ),
    }


def written(evidence: Mapping[str, Any]) -> str:
    return json.dumps(evidence, indent=2, default=str) + "\n"
