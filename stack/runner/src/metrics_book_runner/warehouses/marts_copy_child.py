"""The step that copies finished marts from BigQuery into the marts lake.

It runs as the step identity under `python -I` and holds the cloud owner's
credential, so it runs core code only: no dbt, and nothing a project ships
(D4 to D7 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md). The
supervisor's side is warehouses/marts_copy.py.

argv: the descriptor of the plan's pipe and the descriptor of the reply's.

The plan is one JSON document: the lake's folder and engine settings, the
source, the credential and the marts. The reply is one JSON object, either
{"copied": true} or {"code": <one of CODES>, "mart": <a mart of the plan, or null>}.
The step prints nothing: an error of the warehouse or of DuckDB can hold a row's
values, and its output is kept in the run's log.
"""

import json
import os
import sys
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from itertools import chain
from pathlib import Path
from typing import Any, NoReturn

import duckdb
import pyarrow as pa  # type: ignore[import-untyped]
from google.api_core.client_options import ClientOptions
from google.api_core.exceptions import (
    DeadlineExceeded,
    Forbidden,
    NotFound,
    RetryError,
    Unauthorized,
)
from google.auth.exceptions import GoogleAuthError
from google.cloud import bigquery
from google.cloud.bigquery.retry import DEFAULT_RETRY
from google.cloud.bigquery_storage import BigQueryReadClient
from google.oauth2.service_account import Credentials

from metrics_book_runner.protection import protect_process
from metrics_book_runner.warehouses import (
    WarehouseError,
    cloud_sql,
    ddl,
    lake,
    lake_step,
)

BIGQUERY_ENDPOINT = "https://bigquery.googleapis.com"
STORAGE_ENDPOINT = "bigquerystorage.googleapis.com"
TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"

ROWS_DIFFER = "rows_differ"
PLAN_REFUSED = "plan_refused"
LAKE_UNOPENED = "lake_unopened"
WRITE_FAILED = "write_failed"
READ_FAILED = "read_failed"
ACCESS_REFUSED = "access_refused"
NOT_FOUND = "not_found"
QUERY_OVER_CAP = "query_over_cap"
QUERY_TIMEOUT = "query_timeout"
QUOTA_EXCEEDED = "quota_exceeded"
UNEXPECTED = "unexpected"
# Everything a reply can say. marts_copy.py holds the sentence for each, and
# marts_copy_security_test.py keeps the two lists equal.
CODES = frozenset(
    {
        ROWS_DIFFER,
        PLAN_REFUSED,
        LAKE_UNOPENED,
        WRITE_FAILED,
        READ_FAILED,
        ACCESS_REFUSED,
        NOT_FOUND,
        QUERY_OVER_CAP,
        QUERY_TIMEOUT,
        QUOTA_EXCEEDED,
        UNEXPECTED,
    }
)
# BigQuery's own reasons, from a failed job's error result.
REASON_CODES = {
    "bytesBilledLimitExceeded": QUERY_OVER_CAP,
    "stopped": QUERY_TIMEOUT,
    "timeout": QUERY_TIMEOUT,
    "quotaExceeded": QUOTA_EXCEEDED,
    "rateLimitExceeded": QUOTA_EXCEEDED,
}
INCOMING = "incoming"
# Neither factory has type annotations.
service_account_info: Callable[[Mapping[str, str]], Credentials] = (
    Credentials.from_service_account_info
)
read_client: Callable[..., BigQueryReadClient] = BigQueryReadClient


class CopyError(Exception):
    def __init__(self, code: str, mart: str | None = None) -> None:
        super().__init__(code)
        self.code, self.mart = code, mart


@dataclass(frozen=True)
class Mart:
    name: str
    # Each column's name and its type in the lake.
    columns: list[list[str]]
    rows: int
    logical_bytes: int
    # A column and the parts of it that split the files, or None.
    partition: list[Any] | None
    sort: list[str]


type Clients = Callable[[Mapping[str, Any], Mapping[str, str]], tuple[Any, Any]]


def google_clients(
    source: Mapping[str, Any], account: Mapping[str, str]
) -> tuple[Any, Any]:
    """BigQuery's client and its Storage Read API's, each at its fixed host."""
    # Only the key's own fields: a token address or another cloud's domain in the
    # document would send the signed login somewhere else.
    credentials = service_account_info(
        {
            "type": "service_account",
            "private_key": account["private_key"],
            "private_key_id": account["private_key_id"],
            "client_email": account["client_email"],
            "token_uri": TOKEN_ENDPOINT,
        }
    )
    return (
        bigquery.Client(
            project=source["project"],
            location=source["location"],
            credentials=credentials,
            client_options=ClientOptions(api_endpoint=BIGQUERY_ENDPOINT),
        ),
        read_client(
            credentials=credentials,
            client_options=ClientOptions(api_endpoint=STORAGE_ENDPOINT),
        ),
    )


def read_error(error: Exception, mart: str) -> CopyError:
    """What a failed read is called. The error's own text goes nowhere."""
    if isinstance(error, CopyError):
        return error
    for item in getattr(error, "errors", None) or ():
        if isinstance(item, Mapping) and item.get("reason") in REASON_CODES:
            return CopyError(REASON_CODES[item["reason"]], mart)
    if isinstance(error, (TimeoutError, RetryError, DeadlineExceeded)):
        return CopyError(QUERY_TIMEOUT, mart)
    if isinstance(error, (Forbidden, Unauthorized, GoogleAuthError)):
        return CopyError(ACCESS_REFUSED, mart)
    if isinstance(error, NotFound):
        return CopyError(NOT_FOUND, mart)
    return CopyError(READ_FAILED, mart)


class Source:
    def __init__(
        self,
        source: Mapping[str, Any],
        account: Mapping[str, str],
        streams: int,
        clients: Clients,
    ) -> None:
        self.dataset = source["dataset"]
        self.maximum_bytes_billed = source["maximum_bytes_billed"]
        self.deadline = source["job_timeout_seconds"]
        self.streams = streams
        self.client, self.storage = clients(source, account)

    def batches(self, mart: Mart, *, again: bool) -> Iterator[Any]:
        """One query's rows as Arrow batches. No job is submitted a second time,
        since each submission is billed."""
        retry = DEFAULT_RETRY.with_deadline(self.deadline)
        job = self.client.query(
            source_query(self.dataset, mart),
            job_config=bigquery.QueryJobConfig(
                maximum_bytes_billed=self.maximum_bytes_billed,
                job_timeout_ms=self.deadline * 1000,
                # A second read that came from the first one's result proves nothing.
                use_query_cache=not again,
            ),
            job_id_prefix="mb_copy_",
            retry=retry,
            timeout=self.deadline,
            job_retry=None,
        )
        rows = job.result(timeout=self.deadline, retry=retry, job_retry=None)
        # Google's client asks for LZ4 and holds one batch per stream.
        yield from rows.to_arrow_iterable(
            bqstorage_client=self.storage, max_stream_count=self.streams
        )


def quoted(name: str) -> str:
    """A name as DuckDB and the plan both write it: plain, or refused."""
    return f'"{ddl.identifier(name)}"'


def column_type(text: str) -> str:
    if not lake.record_type_ok(text.replace(", ", ",")):
        raise CopyError(PLAN_REFUSED)
    return text


def source_query(dataset: str, mart: Mart) -> str:
    columns = ", ".join(f"`{cloud_sql.refuse_name(name)}`" for name, _ in mart.columns)
    return f"select {columns} from {cloud_sql.bigquery_relation(dataset, mart.name)}"


def create_statement(mart: Mart) -> str:
    columns = ", ".join(
        f"{quoted(name)} {column_type(kind)}" for name, kind in mart.columns
    )
    return f"create or replace table lake.marts.{quoted(mart.name)} ({columns})"


def partition_statement(mart: str, column: str, parts: list[str]) -> str:
    keys = ", ".join(f"{ddl.identifier(part)}({quoted(column)})" for part in parts)
    return f"alter table lake.marts.{quoted(mart)} set partitioned by ({keys})"


def sort_statement(mart: str, columns: list[str]) -> str:
    keys = ", ".join(quoted(column) for column in columns)
    return f"alter table lake.marts.{quoted(mart)} set sorted by ({keys})"


def insert_statement(mart: Mart) -> str:
    names = ", ".join(quoted(name) for name, _ in mart.columns)
    values = ", ".join(
        f"cast({quoted(name)} as {column_type(kind)})" for name, kind in mart.columns
    )
    return (
        f"insert into lake.marts.{quoted(mart.name)} ({names}) "
        f"select {values} from {INCOMING}"
    )


def count_statement(mart: str) -> str:
    return f"select count(*) from lake.marts.{quoted(mart)}"


def open_lake(folder: Path, extension: str, memory: str, threads: int) -> Any:
    """The restored lake, with lake_step.attach's settings and the session in UTC."""
    os.umask(0o027)
    # Attaching a catalog that is not there would make an empty lake.
    if not lake_step.plain_file(folder / lake_step.CATALOG):
        raise CopyError(LAKE_UNOPENED)
    lake_step.plain_file(folder / lake_step.WAL)
    connection = duckdb.connect(
        config={
            "memory_limit": memory,
            "threads": threads,
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            "temp_directory": str(folder / "spill"),
            "extension_directory": extension,
        }
    )
    connection.load_extension("ducklake")
    # Partitions are cut at BigQuery's days, which are UTC, wherever the server is.
    connection.execute("set TimeZone = 'UTC'")
    connection.execute(lake_step.attach_statement(folder))
    connection.execute("set lock_configuration = true")
    return connection


def insert(connection: Any, mart: Mart, batches: Iterator[Any]) -> None:
    """Streams the batches into the mart's table with one statement, which sorts
    the whole mart and spills to the lake's disk past the memory limit."""
    names = [name for name, _ in mart.columns]
    failure: CopyError | None = None

    def plain() -> Iterator[Any]:
        nonlocal failure
        try:
            for batch in batches:
                if batch.schema.names != names:
                    raise CopyError(READ_FAILED, mart.name)
                yield pa.RecordBatch.from_arrays(batch.columns, names=names)
        except Exception as error:
            failure = read_error(error, mart.name)
            raise

    stream = plain()
    try:
        first = next(stream, None)
        if first is None:
            return
        connection.register(
            INCOMING,
            pa.RecordBatchReader.from_batches(first.schema, chain([first], stream)),
        )
        connection.execute(insert_statement(mart))
        connection.unregister(INCOMING)
    except Exception:
        # DuckDB reports a failed read as its own error, with the read's text in it.
        raise failure or CopyError(WRITE_FAILED, mart.name) from None


def fill(connection: Any, source: Source, mart: Mart, *, again: bool) -> int:
    """Makes the mart's table anew from one full read, and counts its rows."""
    try:
        connection.execute(create_statement(mart))
        if mart.partition is not None:
            connection.execute(partition_statement(mart.name, *mart.partition))
        if mart.sort:
            connection.execute(sort_statement(mart.name, mart.sort))
    except duckdb.Error:
        raise CopyError(WRITE_FAILED, mart.name) from None
    insert(connection, mart, source.batches(mart, again=again))
    return int(connection.execute(count_statement(mart.name)).fetchone()[0])


def copy(connection: Any, source: Source, marts: list[Mart], spare_bytes: int) -> None:
    """Every mart in one transaction: readers of the lake see all of them or none."""
    connection.execute("begin transaction")
    for mart in marts:
        rows = fill(connection, source, mart, again=False)
        if rows != mart.rows and mart.logical_bytes <= spare_bytes:
            spare_bytes -= mart.logical_bytes
            rows = fill(connection, source, mart, again=True)
        if rows != mart.rows:
            raise CopyError(ROWS_DIFFER, mart.name)
    try:
        connection.execute("commit")
    except duckdb.Error:
        raise CopyError(WRITE_FAILED) from None


def run(plan: Mapping[str, Any], clients: Clients) -> None:
    marts = [Mart(**mart) for mart in plan["marts"]]
    try:
        connection = open_lake(
            Path(plan["folder"]), plan["extension"], plan["memory"], plan["threads"]
        )
    except (duckdb.Error, OSError, SystemExit):
        # lake_step refuses by leaving.
        raise CopyError(LAKE_UNOPENED) from None
    # Closing without a commit drops the transaction.
    with connection:
        source = Source(
            plan["source"], json.loads(plan["credential"]), plan["threads"], clients
        )
        copy(connection, source, marts, plan["spare_bytes"])


def silence() -> None:
    """Sends all output nowhere, a library's own warnings and crashes included."""
    nowhere = os.open(os.devnull, os.O_WRONLY)
    for descriptor in (1, 2):
        os.dup2(nowhere, descriptor)
    os.close(nowhere)


def answer(descriptor: int, reply: Mapping[str, Any]) -> None:
    os.write(descriptor, json.dumps(reply).encode())


def main(arguments: list[str], clients: Clients = google_clients) -> NoReturn:
    plan_descriptor, reply_descriptor = (int(argument) for argument in arguments)
    silence()
    try:
        # Before the credential is read: no other process of this user may look
        # into this one, and a crash leaves no dump of it.
        protect_process()
        with os.fdopen(plan_descriptor, "rb") as pipe:
            plan = json.loads(pipe.read())
        run(plan, clients)
    except CopyError as error:
        reply: dict[str, Any] = {"code": error.code, "mart": error.mart}
    except WarehouseError:
        reply = {"code": PLAN_REFUSED, "mart": None}
    except Exception:
        reply = {"code": UNEXPECTED, "mart": None}
    else:
        reply = {"copied": True}
    answer(reply_descriptor, reply)
    # Not sys.exit: it would wait for a download thread that is stuck, and this
    # process holds the credential.
    os._exit(0 if "copied" in reply else 1)


if __name__ == "__main__":
    main(sys.argv[1:])
