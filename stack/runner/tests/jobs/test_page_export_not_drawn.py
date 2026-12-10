"""An export job never reports done while a block of its page still loads.

The page is served by a stand-in for the api, so its block stays loading for
as long as the test needs: the renderer, its allowlist and its deadline are the
real ones, run in the jobs image as the export job runs them."""

import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
from testkit.host import listen_address
from testkit.postgres import Database

from metrics_book_runner.jobs import page_exports
from metrics_book_runner.jobs.report_previews import (
    BLOCK_NOT_DRAWN_RULE,
    BLOCK_NOT_DRAWN_SUGGESTION,
)

# A map block that never leaves its loading state, beside a block that drew,
# a block whose id holds what the detail must never carry, and loading states
# that are not rendered, which would not print.
BLOCKS = """
<div data-block="kpi_tiles" data-block-id="0.0"><p>Net sales 1,200</p></div>
<div data-block="map" data-block-id="1.0">
  <div data-custom-settled="pending">
    <p data-loading role="status">Loading the map</p>
  </div>
</div>
<div data-block="table" data-block-id="customer@example.com">
  <p data-loading role="status">Loading the table</p>
</div>
<div data-block="trend" data-block-id="2.0" hidden>
  <p data-loading role="status">Loading the trend</p>
</div>
<div data-block="pivot" data-block-id="3.0">
  <p data-loading role="status" style="display: none">Loading the pivot</p>
</div>
"""
# The only block still loading has a name the detail refuses: a place past
# three digits and a custom block's own name.
REFUSED = """
<div data-block="kpi_tiles" data-block-id="0.0"><p>Net sales 1,200</p></div>
<div data-block="Sales_Funnel" data-block-id="1000.0">
  <div data-custom-settled="pending" data-loading>Loading</div>
</div>
"""


def page(settled: bool, blocks: str) -> bytes:
    # settled: the page's marker says passed with the map still loading, as
    # before the map held it; otherwise the marker never comes.
    marker = ' data-page-settled="passed"' if settled else ""
    return (
        '<!doctype html><html><head><link rel="icon" href="data:,"></head>'
        f"<body{marker}>{blocks}</body></html>"
    ).encode()


@pytest.fixture
def stand_in() -> Iterator[Callable[[bool, str], str]]:
    """An api that serves only the page preview's document."""
    served: dict[str, object] = {"settled": True, "blocks": BLOCKS}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if not self.path.startswith("/page-preview?"):
                self.send_response(404)
                self.end_headers()
                return
            body = page(bool(served["settled"]), str(served["blocks"]))
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer((listen_address(), 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def serve(settled: bool, blocks: str) -> str:
        served["settled"] = settled
        served["blocks"] = blocks
        host, port = server.server_address[:2]
        return f"http://{host!s}:{port}"

    try:
        yield serve
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize(
    ("moment", "blocks", "named"),
    [
        ("settled", BLOCKS, ["1.0 map", "unnamed_block"]),
        ("timed_out", BLOCKS, ["1.0 map", "unnamed_block"]),
        ("settled", REFUSED, ["unnamed_block"]),
    ],
    ids=["settled", "timed_out", "refused_name"],
)
def test_export_fails_naming_a_block_still_loading_and_writes_no_pdf(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    stand_in: Callable[[bool, str], str],
    image_render_child: Callable[..., bytes],
    moment: str,
    blocks: str,
    named: list[str],
) -> None:
    api = stand_in(moment == "settled", blocks)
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
        steps: list[dict[str, object]] = []
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
            context = SimpleNamespace(
                args={"export_id": export_id},
                connection=worker,
                git_sha="test",
                record_step=lambda *a, **fields: steps.append(fields),
            )
            with pytest.raises(ValueError, match=r"^page_export_failed$"):
                page_exports.run(context)
        assert owner.execute(
            "select status,reason,file from page_export where id=%s", (export_id,)
        ).fetchone() == ("failed", "render_failed", None)
        (step,) = steps
        assert step["status"] == "failed"
        # The map is named by its place and kind; a name of any other shape is
        # "unnamed_block" rather than carried into the record, and still fails the
        # export. A loading state that is not rendered is not counted.
        assert step["detail"] == {
            "export_id": export_id,
            "code": "preview_block_not_drawn",
            "field": "blocks",
            "value": named,
            "rule": BLOCK_NOT_DRAWN_RULE,
            "suggestion": BLOCK_NOT_DRAWN_SUGGESTION,
        }
        owner.execute('delete from "user" where id=%s', (person,))
