"""mb apps verify against the starter, examples/app-starter, run by Node as its
`npm start` runs it, so that the example every app is copied from keeps passing."""

import json
import os
import shutil
import socket
import subprocess
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.project import FORMAT

STARTER = Path(__file__).resolve().parents[4] / "examples/app-starter"


@contextmanager
def metrics_book() -> Iterator[str]:
    """Where the starter reads the public keys from: none, so it knows no token."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"keys": []}')

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()


@contextmanager
def starter(stack: str) -> Iterator[str]:
    """The starter at its own port of this machine."""
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    origin = f"http://app-starter.localhost:{port}"
    running = subprocess.Popen(
        ["node", "src/server.ts"],
        cwd=STARTER,
        env={
            "PATH": os.environ["PATH"],
            "PORT": str(port),
            "METRICS_BOOK_URL": stack,
            "APP_ORIGIN": origin,
            "METRICS_BOOK_FEED_TOKEN": "not-a-secret-" * 4,
            "DATABASE_FILE": ":memory:",
        },
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    assert running.stdout is not None
    # A start that hangs is ended, which ends the line it is waited for.
    late = threading.Timer(30, running.kill)
    late.start()
    try:
        said = running.stdout.readline()
        assert said.startswith(origin), said + running.stdout.read()
        late.cancel()
        yield origin
    finally:
        late.cancel()
        running.kill()
        running.communicate()


def test_the_starter_passes_its_own_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    shutil.copytree(STARTER / "project", tmp_path, dirs_exist_ok=True)
    (tmp_path / "stack.yml").write_text(f"format: {FORMAT}\n")
    monkeypatch.chdir(tmp_path)

    with metrics_book() as stack, starter(stack) as url:
        result = CliRunner().invoke(
            app,
            ["apps", "verify", "app_starter", "--url", url, "--stack", stack, "--json"],
        )

    assert result.exit_code == 0, result.output
    done = json.loads(result.stdout)
    assert done["refusals"] == []
    # The page and its manifest, the closed API and the feed were each asked.
    assert len(done["checks"]) >= 4, done["checks"]
