"""A block's picture is the PNG of that block's element, drawn as its export.

The page is served by a stand-in for the api, so the test knows the address
the renderer opened and the size of the block it must take: the renderer, its
allowlist and its checks are the real ones, run in the jobs image as the export
job runs them."""

import io
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import psycopg
import pytest
from PIL import Image
from testkit.host import listen_address
from testkit.postgres import Database

from metrics_book_runner.jobs import page_exports

# Two drawn blocks; the second is the picture's. It fills the window, so it is
# the width the export asked for and a margin on both sides, and its download
# button is the reader's and stays out of the picture.
PAGE = (
    b'<!doctype html><html><head><link rel="icon" href="data:,"></head>'
    b'<body data-page-settled="passed" style="margin:0;background:#fff">'
    b'<div data-block="kpi_tiles" data-block-id="0.0"'
    b' style="width:500px;height:40px;background:#00f"></div>'
    b'<div data-block="trend" data-block-id="0.1"'
    b' style="width:100%;height:120px;background:#f00">'
    b'<button data-screen-only style="display:block;width:100%;height:80px">'
    b"Download</button></div>"
    b"</body></html>"
)


@pytest.fixture
def stand_in() -> Iterator[tuple[str, list[str]]]:
    """An api that serves only the page preview's document, and the addresses asked."""
    asked: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if not self.path.startswith("/page-preview?"):
                self.send_response(404)
                self.end_headers()
                return
            asked.append(self.path)
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(PAGE)))
            self.end_headers()
            self.wfile.write(PAGE)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer((listen_address(), 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    try:
        yield f"http://{host!s}:{port}", asked
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_a_png_export_saves_its_one_block_at_twice_its_size(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    stand_in: tuple[str, list[str]],
    image_render_child: Callable[..., bytes],
) -> None:
    api, asked = stand_in
    person, export_id = str(uuid4()), str(uuid4())
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            'insert into "user"(id,name,email,provider) values(%s,%s,%s,%s)',
            (person, "Export tester", person + "@example.test", "dev"),
        )
        owner.execute(
            "insert into page_export(id,page,format,block,filters,theme,requested_by,"
            "connection,datasets,required_filters,width) values(%s,'sales/overview',"
            "'png','0.1','{}','dark',%s,'{}','{}','[]',343)",
            (export_id, person),
        )
        monkeypatch.setenv("REPORT_PREVIEW_API_URL", api)
        monkeypatch.setenv("REPORT_PREVIEW_ASSETS_URI", tmp_path.as_uri())
        monkeypatch.setattr(page_exports, "confirm_api_sha", lambda *a, **k: None)
        monkeypatch.setattr(page_exports, "exchange_export_grant", lambda *a: "test")
        monkeypatch.setattr(page_exports, "render_child", image_render_child)
        steps: list[dict[str, object]] = []
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
            page_exports.run(
                SimpleNamespace(
                    args={"export_id": export_id},
                    connection=worker,
                    git_sha="test",
                    record_step=lambda *a, **fields: steps.append(fields),
                )
            )
        status, file = owner.execute(
            "select status,file from page_export where id=%s", (export_id,)
        ).fetchone()
        owner.execute('delete from "user" where id=%s', (person,))
    assert status == "done"
    assert steps[0]["status"] == "passed"
    # Drawn at the export's own address, its block named last.
    (address,) = asked
    query = parse_qs(urlsplit(address).query)
    assert query == {
        "path": ["sales/overview"],
        "theme": ["dark"],
        "export": ["png"],
        "filters": ["{}"],
        "block": ["0.1"],
    }
    with Image.open(io.BytesIO(bytes(file))) as image:
        assert image.format == "PNG"
        # The block alone, at the width asked for (343) with its margin of 24 on
        # both sides and device scale 2, its button left out: all red.
        assert image.size == (782, 240)
        colours = image.convert("RGB").getcolors(maxcolors=4)
    assert colours == [(782 * 240, (255, 0, 0))]
