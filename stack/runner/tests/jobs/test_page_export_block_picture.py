"""A block's picture is the PNG of that block's element, drawn as its export.

The page is served by a stand-in for the api, so the test knows the address
the renderer opened and the size of the block it must take: the renderer, its
allowlist and its checks are the real ones, run in the jobs image as the export
job runs them."""

import io
import threading
from collections.abc import Callable, Iterator
from contextlib import suppress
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
from metrics_book_runner.jobs.report_previews import (
    BLOCK_PNG_MAX_SIZE,
    PICTURE_MARGIN,
)

# Two drawn blocks; the second is the picture's, in the frame the page draws
# around it: the block at its own width with a margin. It turns red only in a
# window as wide as its reader's.
PAGE = """<!doctype html><html><head><link rel="icon" href="data:,">
<style>
[data-picture-frame] {{ box-sizing: content-box; width: 560px; padding: 24px;
  background: #0f0; }}
[data-block-id="0.1"] {{ height: {height}px; background: #00f; }}
@media (min-width: 1280px) {{ [data-block-id="0.1"] {{ background: #f00; }} }}
</style></head>
<body data-page-settled="passed" style="margin:0;background:#fff">
<div data-block="kpi_tiles" data-block-id="0.0" style="height:40px"></div>
<div data-picture-frame><div data-block="trend" data-block-id="0.1"></div></div>
</body></html>"""


@pytest.fixture(params=[120])
def stand_in(request: pytest.FixtureRequest) -> Iterator[tuple[str, list[str]]]:
    """An api that serves only the page preview's document, and the addresses asked."""
    asked: list[str] = []
    document = PAGE.format(height=request.param).encode()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if not self.path.startswith("/page-preview?"):
                self.send_response(404)
                self.end_headers()
                return
            asked.append(self.path)
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(document)))
            self.end_headers()
            self.wfile.write(document)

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


@pytest.fixture
def export(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    stand_in: tuple[str, list[str]],
    image_render_child: Callable[..., bytes],
) -> Iterator[Callable[[], tuple[str, str | None, bytes | None]]]:
    """Runs one queued picture, 560 pixels wide in a window of 1,280."""
    api, _ = stand_in
    person, export_id = str(uuid4()), str(uuid4())
    monkeypatch.setenv("REPORT_PREVIEW_API_URL", api)
    monkeypatch.setenv("REPORT_PREVIEW_ASSETS_URI", tmp_path.as_uri())
    monkeypatch.setattr(page_exports, "confirm_api_sha", lambda *a, **k: None)
    monkeypatch.setattr(page_exports, "exchange_export_grant", lambda *a: "test")
    monkeypatch.setattr(page_exports, "render_child", image_render_child)
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            'insert into "user"(id,name,email,provider) values(%s,%s,%s,%s)',
            (person, "Export tester", person + "@example.test", "dev"),
        )
        owner.execute(
            "insert into page_export(id,page,format,block,filters,theme,requested_by,"
            "connection,datasets,required_filters,width,window_width) values(%s,"
            "'sales/overview','png','0.1','{}','dark',%s,'{}','{}','[]',560,1280)",
            (export_id, person),
        )

        def run() -> tuple[str, str | None, bytes | None]:
            with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
                context = SimpleNamespace(
                    args={"export_id": export_id},
                    connection=worker,
                    git_sha="test",
                    record_step=lambda *a, **fields: None,
                )
                with suppress(ValueError):
                    page_exports.run(context)
            row = owner.execute(
                "select status,reason,file from page_export where id=%s", (export_id,)
            ).fetchone()
            assert row is not None
            return row

        yield run
        owner.execute('delete from "user" where id=%s', (person,))


def test_a_png_export_saves_its_one_block_as_its_reader_has_it(
    export: Callable[[], tuple[str, str | None, bytes | None]],
    stand_in: tuple[str, list[str]],
) -> None:
    status, reason, file = export()
    assert (status, reason) == ("done", None)
    assert file is not None
    # Drawn at the export's own address, its block and width named last.
    (address,) = stand_in[1]
    query = parse_qs(urlsplit(address).query)
    assert query == {
        "path": ["sales/overview"],
        "theme": ["dark"],
        "export": ["png"],
        "filters": ["{}"],
        "block": ["0.1"],
        "width": ["560"],
    }
    with Image.open(io.BytesIO(bytes(file))) as image:
        assert image.format == "PNG"
        # The block at its own 560 with its margin of 24 all round, at device
        # scale 2, laid out for a desktop's window (red), not for its own width.
        assert image.size == (1216, 336)
        picture = image.convert("RGB")
    assert picture.crop((48, 48, 1168, 288)).getcolors() == [(1120 * 240, (255, 0, 0))]
    assert picture.getpixel((47, 47)) == (0, 255, 0)
    assert picture.getpixel((1168, 288)) == (0, 255, 0)


# One pixel past the most a picture may be tall, with its margin, at scale 2.
@pytest.mark.parametrize(
    "stand_in",
    [BLOCK_PNG_MAX_SIZE[1] // 2 - 2 * PICTURE_MARGIN + 1],
    indirect=True,
)
def test_a_block_too_tall_for_a_picture_says_so(
    export: Callable[[], tuple[str, str | None, bytes | None]],
) -> None:
    assert export() == ("failed", "too_large", None)
