from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from uuid import UUID

import pytest
from dlt.destinations.impl.bigquery.sql_client import BigQuerySqlClient
from google.api_core.exceptions import (
    Forbidden,
    GatewayTimeout,
    NotFound,
    ServiceUnavailable,
)
from google.auth.credentials import AnonymousCredentials
from google.auth.exceptions import RefreshError
from google.cloud import bigquery
from google.cloud.bigquery.enums import QueryApiMethod
from requests.exceptions import ReadTimeout

from metrics_book_runner.warehouses import (
    bigquery_pipeline,
    pipeline_receipts,
    snowflake_pipeline,
)
from metrics_book_runner.warehouses.pipeline_receipts import Submission

INVOCATION = UUID(int=20)
LOCATION = "EU"


def test_bigquery_dlt_dbapi_registers_and_caps_before_submit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[object] = []

    class Receipt:
        def record(self, *fields: str) -> None:
            events.append(fields)

    class Job:
        def result(self, **kwargs: Any) -> Any:
            assert kwargs["page_size"] is None
            return SimpleNamespace(schema=[], total_rows=1, num_dml_affected_rows=None)

    def query(
        self: bigquery.Client,
        sql: str,
        *,
        job_config: Any = None,
        api_method: Any = None,
        job_id: str | None = None,
        job_retry: Any = None,
        project: str | None = None,
        location: str | None = None,
        **kwargs: Any,
    ) -> Job:
        assert events == [(job_id, project, location)]
        assert job_retry is None
        events.append(
            (sql, job_config.labels, job_config.maximum_bytes_billed, api_method)
        )
        return Job()

    for name in (
        "query",
        "load_table_from_uri",
        "load_table_from_file",
        "copy_table",
        "query_and_wait",
        "insert_rows",
        "insert_rows_json",
        "extract_table",
    ):
        monkeypatch.setattr(bigquery.Client, name, getattr(bigquery.Client, name))
    monkeypatch.setattr(bigquery.Client, "query", query)
    monkeypatch.setattr(bigquery_pipeline, "ReceiptClient", Receipt)
    bigquery_pipeline.install_child(str(INVOCATION), 1500, "offline", LOCATION)
    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:
        config = bigquery.QueryJobConfig(
            labels={"source": "dlt"}, maximum_bytes_billed=2500
        )
        # Invoke the pinned dlt class's real method and its Google DB-API
        # cursor, with the network boundary replaced by the offline call above.
        monkeypatch.setattr(client, "_ensure_bqstorage_client", lambda *args: None)
        destination = object.__new__(BigQuerySqlClient)
        destination._client = client
        destination._session_query = None
        destination._default_query = config
        with destination.execute_query("select 1"):
            pass
        with pytest.raises(RuntimeError, match="unobservable"):
            client.insert_rows_json("offline.sample.rows", [{"id": 1}])
    assert events[1] == (
        "select 1",
        {"source": "dlt", bigquery_pipeline.LABEL: INVOCATION.hex},
        1500,
        QueryApiMethod.INSERT,
    )
    assert config.labels == {"source": "dlt"}


def test_bigquery_missing_durable_job_does_not_settle_or_cancel_unrelated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cancelled = []
    inspected = []
    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:
        running = bigquery.QueryJob.from_api_repr(
            {
                "jobReference": {
                    "projectId": "offline",
                    "jobId": "ours",
                    "location": LOCATION,
                },
                "configuration": {
                    "query": {"query": "SELECT 1"},
                    "labels": {bigquery_pipeline.LABEL: INVOCATION.hex},
                },
                "status": {"state": "RUNNING"},
            },
            client,
        )

        def details(name: str, **kwargs: Any) -> Any:
            inspected.append(name)
            if name != "ours":
                raise NotFound("offline")
            return running

        def cancel(name: str, **kwargs: Any) -> None:
            cancelled.append((name, kwargs["location"]))

        monkeypatch.setattr(client, "get_job", details)
        monkeypatch.setattr(client, "cancel_job", cancel)
        meter = bigquery_pipeline.BigQueryPipeline(
            lambda: client,
            "offline",
            LOCATION,
            INVOCATION,
            100,
            lambda: [
                Submission("ours", "offline", LOCATION, None),
                Submission("wire-unknown", "offline", LOCATION, None),
            ],
        )
        assert not meter.observe(final=False).settled
        meter.cancel()
        assert not meter.observe(final=False).settled

        def slow_first(name: str, **kwargs: Any) -> Any:
            assert kwargs["timeout"] == bigquery_pipeline.CANCEL_REQUEST_SECONDS
            if name == "wire-unknown":
                raise TimeoutError("offline inaccessible receipt")
            return running

        meter.submissions = lambda: [
            Submission("wire-unknown", "offline", LOCATION, None),
            Submission("ours", "offline", LOCATION, None),
        ]
        monkeypatch.setattr(client, "get_job", slow_first)
        with pytest.raises(RuntimeError, match="cancel_unconfirmed"):
            meter.cancel()
    assert inspected.count("ours") == inspected.count("wire-unknown") == 3
    assert cancelled == [("ours", LOCATION), ("ours", LOCATION)]


def test_bigquery_recovery_reuses_every_verified_terminal_receipt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    keys = [f"job-{index}" for index in range(6)]
    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:

        def completed(name: str, **kwargs: Any) -> bigquery.QueryJob:
            return bigquery.QueryJob.from_api_repr(
                {
                    "jobReference": {
                        "projectId": "offline",
                        "jobId": name,
                        "location": LOCATION,
                    },
                    "configuration": {
                        "query": {"query": "SELECT 1"},
                        "labels": {bigquery_pipeline.LABEL: INVOCATION.hex},
                    },
                    "statistics": {"query": {"totalBytesBilled": "42"}},
                    "status": {"state": "DONE"},
                },
                client,
            )

        monkeypatch.setattr(client, "get_job", completed)
        monkeypatch.setattr(bigquery_pipeline, "REQUEST_SECONDS", 0)
        monkeypatch.setattr(bigquery_pipeline, "PATIENCE_SECONDS", 0)
        meter = bigquery_pipeline.BigQueryPipeline(
            lambda: client,
            "offline",
            LOCATION,
            INVOCATION,
            100,
            lambda: [Submission(key, "offline", LOCATION, None) for key in keys],
        )
        assert not meter.observe(final=True).settled
        meter.cancel()
        final = meter.observe(final=True)
    assert final.settled
    assert final.units == 6 * 42


@pytest.mark.parametrize(
    ("status", "kind", "cap", "units"),
    [
        ({"state": "DONE", "errorResult": {"reason": "notFound"}}, "SELECT", 70, 0),
        # They may have read something before, so they count as the most they may.
        ({"state": "DONE", "errorResult": {"reason": "stopped"}}, "SELECT", 70, 70),
        ({"state": "DONE", "errorResult": {"reason": "notFound"}}, "SCRIPT", 70, 70),
        ({"state": "DONE", "errorResult": {"reason": "stopped"}}, "SELECT", None, None),
        ({"state": "DONE"}, "SELECT", 70, None),
        ({"state": "RUNNING"}, "SELECT", 70, None),
    ],
)
def test_a_query_that_failed_without_a_billed_number_settles(
    monkeypatch: pytest.MonkeyPatch,
    status: dict[str, Any],
    kind: str,
    cap: int | None,
    units: int | None,
) -> None:
    """dlt asks for its own tables before a first load makes them."""
    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:
        job = bigquery.QueryJob.from_api_repr(
            {
                "jobReference": {
                    "projectId": "offline",
                    "jobId": "ours",
                    "location": LOCATION,
                },
                "configuration": {
                    "query": {
                        "query": "SELECT 1",
                        **({} if cap is None else {"maximumBytesBilled": str(cap)}),
                    },
                    "labels": {bigquery_pipeline.LABEL: INVOCATION.hex},
                },
                "statistics": {"creationTime": "1", "query": {"statementType": kind}},
                "status": status,
            },
            client,
        )
        monkeypatch.setattr(client, "get_job", lambda name, **_: job)
        monkeypatch.setattr(client, "cancel_job", lambda name, **_: None)
        monkeypatch.setattr(bigquery_pipeline, "PATIENCE_SECONDS", 0.1)

        def meter() -> bigquery_pipeline.BigQueryPipeline:
            return bigquery_pipeline.BigQueryPipeline(
                lambda: client,
                "offline",
                LOCATION,
                INVOCATION,
                100,
                lambda: [Submission("ours", "offline", LOCATION, None)],
            )

        observed = meter().observe(final=True)
        assert (observed.units, observed.settled) == (units or 0, units is not None)
        recovered = meter()
        recovered.cancel()
        assert ("ours" in recovered.terminal) is (units is not None)


@pytest.mark.parametrize(
    "error",
    [
        ServiceUnavailable("offline"),
        GatewayTimeout("offline"),
        ReadTimeout("offline"),
        RefreshError("offline", retryable=True),
    ],
    ids=lambda error: type(error).__name__,
)
def test_one_lost_answer_does_not_end_a_load(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    error: Exception,
) -> None:
    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:
        answers: list[Any] = []

        def details(name: str, **_: Any) -> Any:
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        job = bigquery.LoadJob.from_api_repr(
            {
                "jobReference": {
                    "projectId": "offline",
                    "jobId": "ours",
                    "location": LOCATION,
                },
                "configuration": {
                    "load": {
                        "destinationTable": {
                            "projectId": "offline",
                            "datasetId": "raw",
                            "tableId": "t",
                        }
                    },
                    "labels": {bigquery_pipeline.LABEL: INVOCATION.hex},
                },
                "status": {"state": "DONE"},
            },
            client,
        )
        monkeypatch.setattr(client, "get_job", details)
        meter = bigquery_pipeline.BigQueryPipeline(
            lambda: client,
            "offline",
            LOCATION,
            INVOCATION,
            100,
            lambda: [Submission("ours", "offline", LOCATION, None)],
        )
        answers[:] = [error, error, job]
        assert not meter.observe(final=False).settled
        assert meter.observe(final=True).settled
        assert capsys.readouterr().err.count("offline") == 0

        # An answer starts the count again: two hiccups far apart are not one.
        now = [1e9]
        monkeypatch.setattr(bigquery_pipeline, "monotonic", lambda: now[0])
        running = bigquery.LoadJob.from_api_repr(
            {**job.to_api_repr(), "status": {"state": "RUNNING"}}, client
        )
        meter.terminal.clear()
        for answer in (error, running, error):
            answers[:] = [answer]
            assert not meter.observe(final=False).settled
            now[0] += bigquery_pipeline.PATIENCE_SECONDS
        meter.unanswered.clear()
        meter.silent_since = None

        # Nothing for too long, or an answer that is no hiccup, still ends it.
        answers[:] = [error, error]
        assert not meter.observe(final=False).settled
        monkeypatch.setattr(bigquery_pipeline, "PATIENCE_SECONDS", -1)
        with pytest.raises(type(error)):
            meter.observe(final=False)
        answers[:] = [Forbidden("offline")]
        with pytest.raises(Forbidden):
            meter.observe(final=False)


@pytest.mark.parametrize(("pending", "every"), [(1, None), (20, None), (1, 3)])
def test_a_silent_bigquery_ends_the_load_however_many_jobs_wait(
    monkeypatch: pytest.MonkeyPatch, pending: int, every: int | None
) -> None:
    """Each question uses up a sample, so the jobs are asked in turn."""
    now = [0.0]
    monkeypatch.setattr(bigquery_pipeline, "monotonic", lambda: now[0])

    def details(name: str, *, timeout: float, **_: Any) -> Any:
        now[0] += timeout
        raise ReadTimeout("offline")

    def submitted() -> list[Submission]:
        count = pending + (int(now[0]) // every if every else 0)
        return [Submission(f"{i}", "offline", LOCATION, None) for i in range(count)]

    with bigquery.Client(
        project="offline", credentials=AnonymousCredentials()
    ) as client:
        monkeypatch.setattr(client, "get_job", details)
        meter = bigquery_pipeline.BigQueryPipeline(
            lambda: client, "offline", LOCATION, INVOCATION, 100, submitted
        )
        with pytest.raises(ReadTimeout):
            while now[0] < 60:
                meter.observe(final=False)
                now[0] += 1
    assert now[0] < 60


def test_snowflake_missing_receipt_requires_exact_marker_and_terminal_status() -> None:
    cancelled = []
    first_query, pending_query = (str(UUID(int=i)) for i in range(1, 3))
    first_marker, pending_marker = (UUID(int=i).hex for i in range(3, 5))
    submitted = [
        Submission(first_marker, "", "", first_query),
        Submission(pending_marker, "", "", None),
    ]
    visible = False

    class Connector:
        def __enter__(self) -> Any:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

        def cursor(self) -> Any:
            return self

        def execute(self, query: str, params: tuple[Any, ...], **kwargs: Any) -> None:
            if query == "select system$cancel_query(%s)":
                cancelled.append(params)

        def fetchall(self) -> list[tuple[Any, ...]]:
            rows = [(first_query, first_marker, "success", 500, 1000)]
            if visible:
                state = "failed_with_error" if cancelled else "running"
                rows.append((pending_query, pending_marker, state, 1800, 2200))
            return rows

    connector: Any = Connector()
    meter = snowflake_pipeline.SnowflakePipeline(
        lambda: connector,
        "owner",
        INVOCATION,
        datetime.now(UTC),
        lambda: submitted,
    )
    assert not meter.observe(final=False).settled
    assert not meter.observe(final=False).settled
    assert not cancelled
    visible = True
    assert meter.observe(final=False).units == 3
    meter.cancel()
    final = meter.observe(final=True)
    assert final.units == 3
    assert final.settled
    assert cancelled == [(pending_query,)]


def test_late_receipt_ack_cannot_release_a_subsequent_submission(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class InterruptedStream:
        def __init__(self) -> None:
            self.sent = 0
            self.closed = False

        def set_inheritable(self, value: bool) -> None:
            assert not value

        def settimeout(self, timeout: float) -> None:
            assert timeout > 0

        def fileno(self) -> int:
            return -1 if self.closed else 1

        def sendall(self, payload: bytes) -> None:
            self.sent += 1

        def recv(self, size: int) -> bytes:
            if self.sent == 1:
                raise TimeoutError
            return b"1"

        def close(self) -> None:
            self.closed = True

    stream = InterruptedStream()
    monkeypatch.setenv(pipeline_receipts.RECEIPT_FD, "1")
    monkeypatch.setattr(pipeline_receipts, "child_receipt_socket", lambda fd: stream)
    client = pipeline_receipts.ReceiptClient()
    with pytest.raises(TimeoutError):
        client.record("first")
    with pytest.raises(RuntimeError, match="warehouse_pipeline_receipt_closed"):
        client.record("second")
    assert stream.sent == 1
