import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes


@pytest.fixture
def export_server(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[list[object]]:
    calls: list[object] = []
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    (tmp_path / "home").mkdir()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, body))
            if self.path == "/api/v1/pages/sales/refused/export":
                content = json.dumps(
                    {
                        "error": body["parameter"],
                        "message": "The api refused this export.",
                        "field": "block",
                        "value": "0.9",
                        "rule": "What the api allows.",
                        "suggestion": "Use 0.0 or 0.1.",
                    }
                ).encode()
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
                return
            if self.path == "/api/v1/pages/sales/queued/export":
                self.pending()
                return
            markdown = body["format"] == "markdown"
            content = (
                b"# Sales\n\n123.4500\n"
                if markdown
                else json.dumps(
                    {
                        "error": "pages.export_not_yet",
                        "message": "This format is not available yet.",
                        "field": "format",
                        "value": "pdf",
                        "rule": "Use an available format.",
                        "suggestion": "Use markdown.",
                    }
                ).encode()
            )
            self.send_response(200 if markdown else 501)
            self.send_header(
                "Content-Type", "text/markdown" if markdown else "application/json"
            )
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

        def pending(self) -> None:
            content = (
                b'{"export_id":"11111111-1111-4111-8111-111111111111",'
                b'"status":"running"}'
            )
            self.send_response(202)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

        def do_GET(self) -> None:
            calls.append(self.path)
            if calls.count(self.path) == 1:
                self.pending()
                return
            content = b"%PDF-synthetic-export"
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "a" * 43)
    monkeypatch.delenv("MB_CLIENT_ID", raising=False)
    monkeypatch.delenv("MB_PRIVATE_KEY_FILE", raising=False)
    monkeypatch.chdir(tmp_path)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield calls
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_markdown_writes_the_file_and_sends_filters(
    export_server: list[object],
) -> None:
    result = CliRunner().invoke(
        app,
        [
            "page",
            "export",
            "sales/overview",
            "--markdown",
            "--filter",
            "country=DK",
            "--filter",
            "country=SE",
            "--parameter",
            "P-1",
            "--out",
            "sales.md",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.output
    assert Path("sales.md").read_bytes() == b"# Sales\n\n123.4500\n"
    assert json.loads(result.output)["bytes"] == len(b"# Sales\n\n123.4500\n")
    assert export_server == [
        (
            "/api/v1/pages/sales/overview/export",
            {
                "format": "markdown",
                "theme": "light",
                "filters": {"country": ["DK", "SE"]},
                "parameter": "P-1",
            },
        )
    ]


def test_a_bare_filter_name_clears_its_default(export_server: list[object]) -> None:
    result = CliRunner().invoke(
        app,
        ["page", "export", "sales/overview", "--markdown", "--filter", "country="],
    )
    assert result.exit_code == 0, result.output
    assert export_server == [
        (
            "/api/v1/pages/sales/overview/export",
            {"format": "markdown", "theme": "light", "filters": {"country": [""]}},
        )
    ]


def test_pdf_prints_the_refusal_code(export_server: list[object]) -> None:
    result = CliRunner().invoke(
        app, ["page", "export", "sales/overview", "--pdf", "--json"]
    )
    assert result.exit_code == 1, result.output
    assert json.loads(result.output)["refusals"][0]["code"] == "pages.export_not_yet"
    assert not Path("overview.pdf").exists()


def test_export_requires_one_format_before_network(export_server: list[object]) -> None:
    for flags in (
        [],
        ["--markdown", "--pdf"],
        ["--png"],
        ["--pdf", "--block", "0.1"],
    ):
        result = CliRunner().invoke(
            app, ["page", "export", "sales/overview", *flags, "--json"]
        )
        assert result.exit_code == 2, result.output
    assert export_server == []


def test_pdf_polls_and_downloads_a_completed_export(
    export_server: list[object],
) -> None:
    result = CliRunner().invoke(
        app, ["page", "export", "sales/queued", "--pdf", "--json"]
    )
    assert result.exit_code == 0, result.output
    assert Path("queued.pdf").read_bytes() == b"%PDF-synthetic-export"
    assert (
        export_server[1:]
        == ["/api/v1/page-exports/11111111-1111-4111-8111-111111111111"] * 2
    )


def test_width_is_refused_without_png(export_server: list[object]) -> None:
    result = CliRunner().invoke(
        app, ["page", "export", "sales/queued", "--pdf", "--width", "900", "--json"]
    )
    assert result.exit_code == 2, result.output
    assert "--width" in result.output
    assert export_server == []


def test_png_sends_its_block_and_saves_the_picture(
    export_server: list[object],
) -> None:
    result = CliRunner().invoke(
        app,
        [
            "page",
            "export",
            "sales/queued",
            "--png",
            "--block",
            "0.1",
            "--width",
            "900",
            "--theme",
            "dark",
            "--out",
            "visits.png",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.output
    assert Path("visits.png").exists()
    assert export_server[0] == (
        "/api/v1/pages/sales/queued/export",
        {
            "format": "png",
            "theme": "dark",
            "filters": {},
            "block": "0.1",
            "width": 900,
        },
    )


@pytest.mark.parametrize("code", codes.PAGES_EXPORT_CODES)
def test_an_export_refusal_is_answered_as_the_apis_own_code(
    export_server: list[object], code: str
) -> None:
    # The stand-in refuses with the code its entity names.
    result = CliRunner().invoke(
        app,
        [
            "page",
            "export",
            "sales/refused",
            "--png",
            "--block",
            "0.9",
            "--parameter",
            code,
            "--json",
        ],
    )
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == code
    assert refusal["suggestion"] == "Use 0.0 or 0.1."
