import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app


@pytest.fixture
def preview_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[bytes, str]]:
    png = b"\x89PNG\r\n\x1a\nsynthetic-preview"
    path = "fixtures/ecommerce/site/funnel.html"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            found = self.path in {
                f"/api/v1/reports/{path}/preview?theme={theme}"
                for theme in ("light", "dark")
            }
            body = png if found else b'{"error":"preview_not_found"}'
            self.send_response(200 if found else 404)
            self.send_header(
                "Content-Type", "image/png" if found else "application/json"
            )
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Report-Role", "viewer")
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "a" * 43)
    monkeypatch.delenv("MB_CLIENT_ID", raising=False)
    monkeypatch.delenv("MB_PRIVATE_KEY_FILE", raising=False)
    monkeypatch.chdir(tmp_path)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield png, path
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_downloads_preview_to_default_and_explicit_paths(
    preview_download: tuple[bytes, str],
) -> None:
    png, path = preview_download
    for arguments, output in (
        ([], Path("funnel-light.png")),
        (["--theme", "dark", "--out", "chosen.png"], Path("chosen.png")),
    ):
        result = CliRunner().invoke(
            app, ["reports", "preview", path, *arguments, "--json"]
        )
        assert result.exit_code == 0, result.stdout
        document = json.loads(result.stdout)
        assert document["path"] == str(output)
        assert document["bytes"] == len(png)
        assert document["role"] == "viewer"
        assert output.read_bytes() == png


def test_hidden_preview_and_missing_preview_have_the_same_stable_refusal(
    preview_download: tuple[bytes, str],
) -> None:
    for path in ("fixtures/ecommerce/executive/profit.html", "missing.html"):
        result = CliRunner().invoke(app, ["reports", "preview", path, "--json"])
        assert result.exit_code == 1
        assert json.loads(result.stdout)["refusals"][0]["code"] == "remote.not_found"
        assert not Path(path.removesuffix(".html") + "-light.png").exists()


def test_preview_refuses_overwriting_a_file_before_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    Path("keep.png").write_bytes(b"keep")
    result = CliRunner().invoke(
        app, ["reports", "preview", "sample.html", "--out", "keep.png", "--json"]
    )
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "filesystem.error"
    assert Path("keep.png").read_bytes() == b"keep"
