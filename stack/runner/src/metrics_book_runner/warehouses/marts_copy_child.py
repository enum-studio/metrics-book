"""The step that copies finished marts from BigQuery into the marts lake.

It runs as the step identity under `python -I` and holds the cloud owner's
credential, so it runs core code only: no dbt, and nothing a project ships
(D4 to D7 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md). The
supervisor's side is warehouses/marts_copy.py.

argv: the descriptor of the plan's pipe and the descriptor of the reply's.

The plan is one JSON document: the lake's folder and engine settings, the
source, the credential and the marts. A mart is read whole and its table made anew,
or, where the plan names the dates that changed, those rows are deleted from the lake
and read again. The reply is one JSON object: {"copied": true}, {"code": "rows_differ",
"marts": [<positions in the plan>]} for every mart whose rows differ, or {"code": <one
of the other CODES>, "mart": <a mart of the plan, or null>}.
The step prints nothing: an error of the warehouse or of DuckDB can hold a row's
values, and its output is kept in the run's log.
"""

import json
import os
import sys
from collections import deque
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from itertools import chain, pairwise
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

from metrics_book import duckdb_open
from metrics_book_runner.protection import protect_process
from metrics_book_runner.warehouses import (
    WarehouseError,
    cloud_sql,
    ddl,
    lake,
    lake_step,
)
from metrics_book_runner.warehouses.changed_partitions import (
    DATE,
    END,
    FIRST,
    MAX_RANGES,
    Range,
)

BIGQUERY_ENDPOINT = "https://bigquery.googleapis.com"
STORAGE_ENDPOINT = "bigquerystorage.googleapis.com"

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
# Queries submitted for the marts after the one DuckDB is writing. A submitted job
# runs by itself, so its result is ready when its turn comes.
QUERIES_AHEAD = 4
# What BigQuery calls the lake's three types a mart can be partitioned by, and the
# first value of each: a condition that every row with a date meets.
PARTITION_TYPES = {
    DATE: ("DATE", "date '0001-01-01'"),
    "TIMESTAMP": ("DATETIME", "datetime '0001-01-01 00:00:00'"),
    "TIMESTAMP WITH TIME ZONE": ("TIMESTAMP", "timestamp '0001-01-01 00:00:00+00'"),
}
# Neither factory has type annotations.
service_account_info: Callable[[Mapping[str, str]], Credentials] = (
    Credentials.from_service_account_info
)
read_client: Callable[..., BigQueryReadClient] = BigQueryReadClient


class CopyError(Exception):
    def __init__(self, code: str, mart: str | None = None) -> None:
        super().__init__(code)
        self.reply: dict[str, Any] = {"code": code, "mart": mart}


class RowsDiffer(CopyError):  # noqa: N818
    def __init__(self, positions: Sequence[int]) -> None:
        super().__init__(ROWS_DIFFER)
        self.reply = {"code": ROWS_DIFFER, "marts": list(positions)}


@dataclass(frozen=True)
class Mart:
    name: str
    # Each column's name and its type in the lake.
    columns: list[list[str]]
    rows: int
    # A column and the parts of it that split the files, or None.
    partition: list[Any] | None
    sort: list[str]
    # What its query may bill.
    most_bytes: int
    # The dates to read again, as {"ranges": [[start, end], ...], "nulls": bool} with
    # UTC edges, the end not included. None reads the mart whole.
    changed: dict[str, Any] | None = None
    # BigQuery refuses a query of the table without a condition on the partition.
    filter_required: bool = False
    # The edges of the ranges as the values both warehouses are given, by name.
    edges: dict[str, date | datetime] = field(init=False)

    def __post_init__(self) -> None:
        edges = [] if self.changed is None else self._checked_edges(self.changed)
        named = {f"edge_{index}": edge for index, edge in enumerate(edges)}
        object.__setattr__(self, "edges", named)
        if self.filter_required and self.partition is None:
            raise CopyError(PLAN_REFUSED)
        if type(self.most_bytes) is not int or self.most_bytes <= 0:
            raise CopyError(PLAN_REFUSED)

    @property
    def target(self) -> str:
        """The table the rows go into."""
        return f"lake.marts.{quoted(self.name)}"

    def selected(self, column: str) -> str:
        """The column as the query asks the warehouse for it."""
        return f"`{cloud_sql.refuse_name(column)}`"

    def written(self, column: str, kind: str) -> str:
        """The value that goes into the table, from the column of the same name."""
        return f"cast({quoted(column)} as {column_type(kind)})"

    @property
    def partition_type(self) -> str:
        """The lake's type of the partition column, one of PARTITION_TYPES."""
        for name, kind in self.columns:
            if self.partition and name == self.partition[0] and kind in PARTITION_TYPES:
                return kind
        raise CopyError(PLAN_REFUSED)

    def _checked_edges(self, changed: dict[str, Any]) -> list[date | datetime]:
        kind = self.partition_type
        if set(changed) != {"ranges", "nulls"} or type(changed["nulls"]) is not bool:
            raise CopyError(PLAN_REFUSED)
        ranges = changed["ranges"]
        if (
            not isinstance(ranges, list)
            or len(ranges) > MAX_RANGES
            or not (ranges or changed["nulls"])
        ):
            raise CopyError(PLAN_REFUSED)
        read = [checked_range(each) for each in ranges]
        if any(one[1] >= two[0] for one, two in pairwise(read)):
            raise CopyError(PLAN_REFUSED)
        edges = [edge for each in read for edge in each]
        if kind == "TIMESTAMP":
            return list(edges)
        if kind != DATE:
            return [edge.replace(tzinfo=UTC) for edge in edges]
        if any(edge.hour for edge in edges):
            raise CopyError(PLAN_REFUSED)
        return [edge.date() for edge in edges]


def checked_range(value: object) -> Range:
    """Two whole hours in order, as the supervisor writes them, or a refusal."""
    if isinstance(value, list) and all(type(text) is str for text in value):
        with suppress(TypeError, ValueError):
            start, end = (datetime.fromisoformat(text) for text in value)
            hours = [
                edge.replace(minute=0, second=0, microsecond=0) for edge in (start, end)
            ]
            # A time with a zone cannot be compared with these two, a TypeError.
            if (
                hours == [start, end]
                and [start.isoformat(), end.isoformat()] == value
                and FIRST <= start < end <= END
            ):
                return start, end
    raise CopyError(PLAN_REFUSED)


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
            "token_uri": cloud_sql.GOOGLE_TOKEN_ENDPOINT,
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
        self.retry = DEFAULT_RETRY.with_deadline(self.deadline)

    def submit(self, mart: Mart) -> Any:
        """The job of the mart's one query. None is submitted a second time, since
        each submission is billed."""
        try:
            return self.client.query(
                source_query(self.dataset, mart),
                job_config=bigquery.QueryJobConfig(
                    maximum_bytes_billed=min(
                        self.maximum_bytes_billed, mart.most_bytes
                    ),
                    job_timeout_ms=self.deadline * 1000,
                    query_parameters=query_parameters(mart),
                ),
                job_id_prefix="mb_copy_",
                retry=self.retry,
                timeout=self.deadline,
                job_retry=None,
            )
        except (CopyError, WarehouseError):
            raise
        except Exception as error:
            raise read_error(error, mart.name) from None

    def jobs[Read: Mart](self, marts: Sequence[Read]) -> Iterator[tuple[Read, Any]]:
        """Each mart with its job, while the next few marts' jobs already run. After a
        failure those end by themselves, within their deadline and byte cap."""
        waiting = iter(marts)
        submitted: deque[tuple[Read, Any]] = deque()
        for _ in marts:
            while len(submitted) <= QUERIES_AHEAD and (mart := next(waiting, None)):
                submitted.append((mart, self.submit(mart)))
            yield submitted.popleft()

    def batches(self, job: Any) -> Iterator[Any]:
        """The rows of a job as Arrow batches."""
        rows = job.result(timeout=self.deadline, retry=self.retry, job_retry=None)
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


def changed_rows(mart: Mart, column: str, mark: str) -> str:
    """The condition that both the query and the lake's delete get. It compares the
    bare column with values, so BigQuery reads only those partitions."""
    names = list(mart.edges)
    terms = [
        f"({column} >= {mark}{start} and {column} < {mark}{end})"
        for start, end in zip(names[::2], names[1::2], strict=True)
    ]
    if mart.changed and mart.changed["nulls"]:
        terms.append(f"{column} is null")
    return " or ".join(terms)


def source_query(dataset: str, mart: Mart) -> str:
    columns = ", ".join(mart.selected(name) for name, _ in mart.columns)
    query = f"select {columns} from {cloud_sql.bigquery_relation(dataset, mart.name)}"
    if mart.changed is None and not mart.filter_required:
        return query
    assert mart.partition is not None
    column = f"`{cloud_sql.refuse_name(mart.partition[0])}`"
    if mart.changed is not None:
        return f"{query} where {changed_rows(mart, column, '@')}"
    # Every row, in a form that BigQuery takes as a filter on the partition.
    first = PARTITION_TYPES[mart.partition_type][1]
    return f"{query} where {column} >= {first} or {column} is null"


def query_parameters(mart: Mart) -> list[bigquery.ScalarQueryParameter]:
    if not mart.edges:
        return []
    kind = PARTITION_TYPES[mart.partition_type][0]
    return [
        bigquery.ScalarQueryParameter(name, kind, edge)
        for name, edge in mart.edges.items()
    ]


def delete_statement(mart: Mart) -> str:
    assert mart.partition is not None
    rows = changed_rows(mart, quoted(mart.partition[0]), "$")
    return f"delete from lake.marts.{quoted(mart.name)} where {rows}"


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
    values = ", ".join(mart.written(name, kind) for name, kind in mart.columns)
    return f"insert into {mart.target} ({names}) select {values} from {INCOMING}"


def count_statement(mart: str) -> str:
    return f"select count(*) from lake.marts.{quoted(mart)}"


def open_lake(folder: Path, extension: str, memory: str, threads: int) -> Any:
    """The restored lake, with lake_step.attach's settings, the session in UTC and no
    file or host outside the lake's folder."""
    os.umask(0o027)
    # Attaching a catalog that is not there would make an empty lake.
    if not lake_step.plain_file(folder / lake_step.CATALOG):
        raise CopyError(LAKE_UNOPENED)
    lake_step.plain_file(folder / lake_step.WAL)
    # DuckDB follows a link out of the folder it is held to.
    if lake.first_not_plain(folder) is not None:
        raise CopyError(LAKE_UNOPENED)
    connection = duckdb_open.connect(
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
    # The rows come through the client. Attaching reads the catalog, so this is first.
    for statement in ddl.confinement(folder):
        connection.execute(statement)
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


def fill(connection: Any, mart: Mart, batches: Iterator[Any]) -> bool:
    """Puts what was read of the mart in the place of what the lake held of it.
    Returns whether the lake then holds as many rows as the metadata counted: only
    this run writes the dataset, so another count is a fault."""
    try:
        if mart.changed is not None:
            connection.execute(delete_statement(mart), mart.edges)
        else:
            connection.execute(create_statement(mart))
            if mart.partition is not None:
                connection.execute(partition_statement(mart.name, *mart.partition))
            if mart.sort:
                connection.execute(sort_statement(mart.name, mart.sort))
    except duckdb.Error:
        raise CopyError(WRITE_FAILED, mart.name) from None
    insert(connection, mart, batches)
    counted = connection.execute(count_statement(mart.name)).fetchone()
    return bool(counted == (mart.rows,))


def copy(connection: Any, source: Source, marts: list[Mart]) -> None:
    """Every mart in one transaction: readers of the lake see all of them or none.
    Each mart is read, so that the answer names every one whose rows differ."""
    connection.execute("begin transaction")
    differing = [
        position
        for position, (mart, job) in enumerate(source.jobs(marts))
        if not fill(connection, mart, source.batches(job))
    ]
    if differing:
        raise RowsDiffer(differing)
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
        copy(connection, source, marts)


def silence() -> None:
    """Sends all output nowhere, a library's own warnings and crashes included."""
    nowhere = os.open(os.devnull, os.O_WRONLY)
    for descriptor in (1, 2):
        os.dup2(nowhere, descriptor)
    os.close(nowhere)


def answer(descriptor: int, reply: Mapping[str, Any]) -> None:
    os.write(descriptor, json.dumps(reply).encode())


def main(
    arguments: list[str],
    clients: Clients = google_clients,
    work: Callable[[Mapping[str, Any], Clients], None] | None = None,
) -> NoReturn:
    """work is what the step does with its plan: raw_copy_child has its own."""
    plan_descriptor, reply_descriptor = (int(argument) for argument in arguments)
    silence()
    try:
        # Before the credential is read: no other process of this user may look
        # into this one, and a crash leaves no dump of it.
        protect_process()
        with os.fdopen(plan_descriptor, "rb") as pipe:
            plan = json.loads(pipe.read())
        (work or run)(plan, clients)
    except CopyError as error:
        reply = error.reply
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
