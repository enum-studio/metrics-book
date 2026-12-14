import base64
import threading
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import psycopg
import pytest
from runner_support import GIT_SHA, Receiver
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.cli import Run
from metrics_book_runner.records import Finished
from metrics_book_runner.report import Outcome, report

FINISHED_AT = datetime(2026, 10, 25, 10, 0, 12, tzinfo=UTC)


def outcome(status: Finished, error: str | None = None) -> Outcome:
    return Outcome(
        job="chain",
        run_id="2b6a3f0e-0000-4000-8000-000000000000",
        status=status,
        started_at=FINISHED_AT - timedelta(seconds=12.5),
        finished_at=FINISHED_AT,
        error=error,
    )


def test_nothing_is_sent_when_neither_variable_is_set(receiver: Receiver) -> None:
    report(outcome("passed"), {})

    assert receiver.received == []


def test_a_passed_run_pushes_its_three_metrics(receiver: Receiver) -> None:
    report(outcome("passed"), {"VICTORIAMETRICS_URL": receiver.url})

    ((path, _, body),) = receiver.received
    assert path == "/api/v1/import/prometheus"
    assert body.splitlines() == [
        'job_duration_seconds{job="chain"} 12.500',
        'job_exit_code{job="chain"} 0',
        'job_last_success_timestamp_seconds{job="chain"} 1792922412.000',
    ]


def test_report_sends_native_basic_auth(receiver: Receiver) -> None:
    report(
        outcome("passed"),
        {
            "VICTORIAMETRICS_URL": receiver.url,
            "VICTORIAMETRICS_PASSWORD": "synthetic-monitoring-password",
        },
    )
    ((_, headers, _),) = receiver.received
    assert (
        headers["Authorization"]
        == "Basic "
        + base64.b64encode(b"metrics_book:synthetic-monitoring-password").decode()
    )


def test_a_failed_run_leaves_the_last_success_alone(receiver: Receiver) -> None:
    report(
        outcome("failed", "step load exited with code 1"),
        {"VICTORIAMETRICS_URL": receiver.url},
    )

    ((_, _, body),) = receiver.received
    assert 'job_exit_code{job="chain"} 1' in body
    assert "job_last_success_timestamp_seconds" not in body


def test_gatus_hears_each_run_on_the_job_s_external_endpoint(
    receiver: Receiver,
) -> None:
    environment = {"GATUS_URL": receiver.url, "GATUS_TOKEN": "gatus_test_token"}
    report(outcome("failed", "step load exited with code 1"), environment)

    ((path, headers, _),) = receiver.received
    location = urlsplit(path)
    assert location.path == "/api/v1/endpoints/jobs_chain/external"
    assert parse_qs(location.query) == {
        "success": ["false"],
        "duration": ["12.500s"],
    }
    assert headers["Authorization"] == "Bearer gatus_test_token"


def test_a_skipped_run_is_not_reported_to_gatus(receiver: Receiver) -> None:
    environment = {"GATUS_URL": receiver.url, "GATUS_TOKEN": "gatus_test_token"}
    report(outcome("skipped"), environment)

    assert receiver.received == []


def test_a_chain_that_loaded_nothing_is_no_evidence_that_the_chain_works(
    receiver: Receiver,
) -> None:
    """A chain failing at its load would pass without it, so such a pass must
    not clear the alert; a failure is one whatever was skipped."""
    environment = {
        "VICTORIAMETRICS_URL": receiver.url,
        "GATUS_URL": receiver.url,
        "GATUS_TOKEN": "gatus_test_token",
    }
    report(replace(outcome("passed"), skipped_load=True), environment)
    assert receiver.received == []

    report(
        replace(outcome("failed", "step dbt build failed"), skipped_load=True),
        environment,
    )
    assert len(receiver.received) == 2


def test_a_refused_report_is_said_and_does_not_raise(
    receiver: Receiver, capsys: pytest.CaptureFixture[str]
) -> None:
    receiver.status = 500
    report(outcome("passed"), {"VICTORIAMETRICS_URL": receiver.url})

    assert "reporting to VICTORIAMETRICS_URL failed (it answered 500)" in (
        capsys.readouterr().err
    )


def test_pushed_measurements_match_the_recorded_run(
    database: Database,
    project: Project,
    receiver: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VICTORIAMETRICS_URL", receiver.url)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="chain", trigger="manual", git_sha=GIT_SHA
        )
        for wall, cpu, rss, rows in [(1250, 250, 4096, 4), (750, 100, 2048, 6)]:
            records.insert_step(
                connection,
                run_id=run_id,
                name="leaf",
                kind="dbt_model",
                started_at=FINISHED_AT,
                wall_ms=wall,
                cpu_ms=cpu,
                peak_rss_bytes=rss,
                rows=rows,
                status="passed",
            )
        records.insert_step(
            connection,
            run_id=run_id,
            name="parent",
            kind="dbt_build",
            started_at=FINISHED_AT,
            wall_ms=3000,
            rows=99,
            status="passed",
        )
        connection.execute(
            "update run set started_at = now() - interval '12.5 seconds' where id = %s",
            (run_id,),
        )
        result = Run(connection, project, "chain", run_id, GIT_SHA, FINISHED_AT).finish(
            "passed", None
        )
        row = connection.execute(
            "select started_at, finished_at, status from run where id = %s", (run_id,)
        ).fetchone()
    assert row is not None and row[2] == "passed"
    assert result.started_at == row[0] and result.finished_at == row[1]
    body = receiver.received[0][2]
    assert (
        f'job_duration_seconds{{job="chain"}} {(row[1] - row[0]).total_seconds():.3f}'
        in body
    )
    assert (
        f'job_last_success_timestamp_seconds{{job="chain"}} {row[1].timestamp():.3f}'
        in body
    )
    assert (
        'metrics_book_job_step_wall_seconds{job="chain",kind="dbt_model"} 1.250' in body
    )
    assert (
        'metrics_book_job_step_cpu_seconds{job="chain",kind="dbt_model"} 0.350' in body
    )
    assert (
        'metrics_book_job_step_peak_rss_bytes{job="chain",kind="dbt_model"} 4096'
        in body
    )
    assert 'metrics_book_job_step_rows{job="chain",kind="dbt_model"} 10' in body
    assert 'metrics_book_job_step_cpu_seconds{job="chain",kind="dbt_build"}' not in body
    assert (
        'metrics_book_job_step_peak_rss_bytes{job="chain",kind="dbt_build"}' not in body
    )
    assert 'metrics_book_job_step_rows{job="chain",kind="dbt_build"}' not in body


def test_delivery_timeout_leaves_the_run_passed(
    database: Database,
    project: Project,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    release = threading.Event()

    class Waiting(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            release.wait(2)
            self.send_response(204)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Waiting)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr("metrics_book_runner.report.TIMEOUT_SECONDS", 0.05)
    monkeypatch.setenv("VICTORIAMETRICS_URL", f"http://127.0.0.1:{server.server_port}")
    try:
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
            run_id = records.start_run(
                connection, job="chain", trigger="manual", git_sha=GIT_SHA
            )
            result = Run(
                connection, project, "chain", run_id, GIT_SHA, datetime.now(UTC)
            ).finish("passed", None)
            assert result.status == "passed"
            assert connection.execute(
                "select status from run where id = %s", (run_id,)
            ).fetchone() == ("passed",)
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        thread.join()
    assert "TimeoutError" in capsys.readouterr().err


def test_broken_session_never_reports_an_unrecorded_success(
    database: Database,
    project: Project,
    receiver: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VICTORIAMETRICS_URL", receiver.url)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="chain", trigger="manual", git_sha=GIT_SHA
        )
        with pytest.raises(psycopg.OperationalError):
            connection.execute("select pg_terminate_backend(pg_backend_pid())")
        result = Run(connection, project, "chain", run_id, GIT_SHA, FINISHED_AT).finish(
            "passed", None
        )
    assert result.status == "failed"
    assert "job_last_success_timestamp_seconds" not in receiver.received[0][2]
