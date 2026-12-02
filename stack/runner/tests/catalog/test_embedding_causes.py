import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import UUID

import httpx
import pytest
from fake_embedder import KEY, Replay

from metrics_book_runner.catalog import embed
from metrics_book_runner.catalog.embed import (
    EmbeddingError,
    OpenAiEmbedder,
    record_usage,
)
from metrics_book_runner.context import JobContext


@pytest.fixture
def provider(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    clock = 100_000_000
    monkeypatch.setattr(time, "monotonic_ns", lambda: clock)

    class Handler(BaseHTTPRequestHandler):
        attempts = 0

        def do_POST(self) -> None:
            nonlocal clock
            self.rfile.read(int(self.headers["Content-Length"]))
            Handler.attempts += 1
            clock += 25_000_000 if Handler.attempts == 1 else 75_000_000
            answer = Replay("openai").openai_answer(1)
            if Handler.attempts == 1:
                answer["data"] = []
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(answer).encode())

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(embed, "OPENAI_URL", f"http://127.0.0.1:{server.server_port}")
    yield
    server.shutdown()
    server.server_close()
    thread.join()


def test_each_billed_retry_keeps_its_run_and_measured_duration(
    context: JobContext,
    provider: None,
) -> None:
    with httpx.Client(trust_env=False) as client:
        embedder = OpenAiEmbedder("text-embedding-3-large", KEY, client)
        with pytest.raises(EmbeddingError) as raised:
            embedder.embed_with_usage(["net sales"], "document")
        first = raised.value.calls
        # A caller retry after a billed, unusable answer must retain both costs.
        second = embedder.embed_with_usage(["net sales"], "document").calls
        record_usage(
            context.connection,
            embedder,
            (*first, *second),
            "document",
            run_id=context.run_id,
        )

    rows = context.connection.execute(
        "select run_id, request_id, duration_ms, tokens, tokens_estimated, "
        "cost_micro_usd from embedding_usage order by id"
    ).fetchall()
    assert len(first) == len(second) == 1
    assert len(rows) == 2
    assert [row[:2] for row in rows] == [(UUID(context.run_id), None)] * 2
    assert [row[2] for row in rows] == [first[0].duration_ms, second[0].duration_ms]
    assert [row[2] for row in rows] == [25, 75]
    assert [row[3:] for row in rows] == [(4, False, 1)] * 2
