import asyncio
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from runner_support import Receiver

from metrics_book_runner import report as reporting
from metrics_book_runner.report import Outcome, report


@contextmanager
def listening(server: ThreadingHTTPServer) -> Iterator[None]:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_gatus_proxy_never_receives_the_token(
    receiver: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    proxy = Receiver()
    monkeypatch.setenv("HTTP_PROXY", proxy.url)
    monkeypatch.setenv("NO_PROXY", "")
    with listening(proxy):
        now = datetime.now(UTC)
        report(
            Outcome("chain", "unused", "passed", now, now, None),
            {"GATUS_URL": receiver.url, "GATUS_TOKEN": "synthetic_gatus_token"},
        )
    assert proxy.received == []
    assert len(receiver.received) == 1
    assert receiver.received[0][1]["Authorization"] == "Bearer synthetic_gatus_token"


def test_redirect_is_refused_without_disclosing_error_or_token(
    receiver: Receiver, capsys: pytest.CaptureFixture[str]
) -> None:
    class Redirect(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.send_response(307)
            self.send_header("Location", receiver.url)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            return

    source = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
    origin = f"http://127.0.0.1:{source.server_port}"
    now = datetime.now(UTC)
    with listening(source):
        report(
            Outcome("chain", "unused", "failed", now, now, "private failure"),
            {"GATUS_URL": origin, "GATUS_TOKEN": "synthetic_gatus_token"},
        )
    assert receiver.received == []
    error = capsys.readouterr().err
    assert "307" in error
    assert all(
        text not in error for text in (origin, "synthetic_gatus_token", "private")
    )


@pytest.mark.parametrize("suffix", ["/private", "?private", "#private", "//"])
def test_non_origin_configuration_is_refused(
    receiver: Receiver, suffix: str, capsys: pytest.CaptureFixture[str]
) -> None:
    now = datetime.now(UTC)
    report(
        Outcome('unreviewed"\njob', "unused", "failed", now, now, "private failure"),
        {"GATUS_URL": receiver.url + suffix, "GATUS_TOKEN": "synthetic_gatus_token"},
    )
    assert receiver.received == []
    error = capsys.readouterr().err
    assert "GATUS_URL" in error
    assert all(
        text not in error for text in (receiver.url, "private", "synthetic_gatus_token")
    )


def test_unreviewed_jobs_use_one_bucket_and_errors_stay_out_of_urls(
    receiver: Receiver,
) -> None:
    now = datetime.now(UTC)
    report(
        Outcome('unreviewed"\njob', "unused", "failed", now, now, "private failure"),
        {
            "GATUS_URL": receiver.url,
            "GATUS_TOKEN": "synthetic_gatus_token",
            "VICTORIAMETRICS_URL": receiver.url,
        },
    )
    assert 'job_exit_code{job="unknown"} 1' in receiver.received[0][2]
    assert receiver.received[1][0].startswith(
        "/api/v1/endpoints/jobs_unknown/external?"
    )
    assert all("private" not in path for path, _, _ in receiver.received)


def test_trickled_headers_cannot_extend_the_total_delivery_deadline(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(reporting, "TIMEOUT_SECONDS", 1)
    release = threading.Event()
    delays: list[float | None] = []
    timeout = asyncio.timeout

    def observed_timeout(delay: float | None) -> asyncio.Timeout:
        delays.append(delay)
        return timeout(delay)

    monkeypatch.setattr(asyncio, "timeout", observed_timeout)
    give_up = threading.Timer(30, release.set)

    class Trickle(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.connection.sendall(b"HTTP/1.1 204 No Content\r\nX-Trickle: ")
            try:
                while not release.wait(0.05):
                    self.connection.sendall(b"x")
            except (BrokenPipeError, ConnectionResetError):
                return

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Trickle)
    with listening(server):
        give_up.start()
        try:
            now = datetime.now(UTC)
            report(
                Outcome("chain", "unused", "passed", now, now, None),
                {"VICTORIAMETRICS_URL": f"http://127.0.0.1:{server.server_port}"},
            )
        finally:
            release.set()
            give_up.cancel()
            give_up.join(30)
    assert delays == [1]
    assert "TimeoutError" in capsys.readouterr().err
