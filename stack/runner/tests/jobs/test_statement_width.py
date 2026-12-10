"""A page's PDF is drawn at the paper's width.

A chart or map measures its box when it draws and keeps that drawing when the
PDF lays the page out again, and a screen's width lays a page out in other
columns than paper does. A stand-in page records the width it was drawn at, as
a chart does; the PDF's own text says which."""

import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
from jobs.pdf_text import pdf_text, squash
from testkit.host import listen_address
from testkit.postgres import Database

from metrics_book_runner.jobs import page_exports

# The box is as wide as the page's window; its ResizeObserver writes the width
# it drew at, as a chart redraws.
DRAWING = """
<div id="box" style="width: 100%; height: 40px"></div>
<p id="drawn"></p>
<script>
  const box = document.getElementById("box");
  new ResizeObserver(() => {
    document.getElementById("drawn").textContent = "drawn " + window.innerWidth;
  }).observe(box);
</script>
"""


def page(content: str) -> bytes:
    return (
        '<!doctype html><html><head><link rel="icon" href="data:,"></head>'
        f'<body style="margin: 0" data-page-settled="passed">{content}</body></html>'
    ).encode()


@pytest.fixture
def stand_in() -> Iterator[Callable[[str], str]]:
    """An api that serves only the page preview's document."""
    served = {"content": ""}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if not self.path.startswith("/page-preview?"):
                self.send_response(404)
                self.end_headers()
                return
            body = page(served["content"])
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *arguments: object) -> None:
            return

    server = ThreadingHTTPServer((listen_address(), 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def serve(content: str) -> str:
        served["content"] = content
        host, port = server.server_address[:2]
        return f"http://{host!s}:{port}"

    try:
        yield serve
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_a_page_pdf_is_drawn_at_the_papers_width(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    stand_in: Callable[[str], str],
    image_render_child: Callable[..., bytes],
) -> None:
    api = stand_in(DRAWING)
    person, export_id = str(uuid4()), str(uuid4())
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            'insert into "user"(id,name,email,provider) values(%s,%s,%s,%s)',
            (person, "Export tester", person + "@example.test", "dev"),
        )
        owner.execute(
            "insert into page_export(id,page,format,filters,theme,requested_by,"
            "connection,datasets,required_filters) values(%s,'sales/overview',"
            "'pdf','{}','light',%s,'{}','{}','[]')",
            (export_id, person),
        )
        monkeypatch.setenv("REPORT_PREVIEW_API_URL", api)
        monkeypatch.setenv("REPORT_PREVIEW_ASSETS_URI", tmp_path.as_uri())
        monkeypatch.setattr(page_exports, "confirm_api_sha", lambda *a, **k: None)
        monkeypatch.setattr(page_exports, "exchange_export_grant", lambda *a: "test")
        monkeypatch.setattr(page_exports, "render_child", image_render_child)
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
            page_exports.run(
                SimpleNamespace(
                    args={"export_id": export_id},
                    connection=worker,
                    git_sha="test",
                    record_step=lambda *_, **__: None,
                )
            )
        row = owner.execute(
            "select status,file from page_export where id=%s", (export_id,)
        ).fetchone()
        owner.execute('delete from "user" where id=%s', (person,))
    assert row is not None and row[0] == "done", row
    text = squash("".join("".join(runs) for runs in pdf_text(bytes(row[1]))))
    assert "drawn794" in text, text
