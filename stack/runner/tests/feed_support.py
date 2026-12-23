"""An app that serves a feed over real HTTPS, reached through the real reader: only
the name lookup, the numeric dial and the CA are the tests' own."""

import asyncio
import json
import ssl
import subprocess
import threading
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
import yaml

from metrics_book_runner import sync_sender

HOST = "purchasing.example.com"
TOKEN_NAME = "SOURCES__PURCHASING__TOKEN"
TOKEN = "synthetic-feed-credential"
PUBLIC = "8.8.8.8"

# What the app answers to one request: its status, its headers and its body.
Answer = tuple[int, Mapping[str, str], bytes]


class FeedApp(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.requests: list[tuple[str, dict[str, str]]] = []
        self.released = threading.Event()
        self.answer: Callable[[str, str | None], Answer] = lambda path, after: page([])
        # What the name resolves to, and what the dial is pointed at.
        self.addresses = [PUBLIC]
        self.dialled: list[str] = []

    def hang(self, path: str, after: str | None) -> Answer:
        self.released.wait(60)
        return page([])


class Handler(BaseHTTPRequestHandler):
    server: FeedApp
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def do_GET(self) -> None:
        self.server.requests.append((self.path, dict(self.headers)))
        parts = urlsplit(self.path)
        after = parse_qs(parts.query).get("after", [None])[0]
        status, headers, body = self.server.answer(parts.path, after)
        try:
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
            self.close_connection = True


def page(rows: list[Any], after: str = "1", more: bool = False, **extra: Any) -> Answer:
    document = {"contract": "trial-1", "rows": rows, "after": after, "more": more}
    return 200, {}, json.dumps({**document, **extra}).encode()


@contextmanager
def served(folder: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[FeedApp]:
    private, certificate = folder / "private.pem", folder / "certificate.pem"
    subprocess.run(
        [
            *("openssl", "req", "-x509", "-newkey", "ec", "-nodes", "-days", "1"),
            *("-pkeyopt", "ec_paramgen_curve:prime256v1", "-subj", f"/CN={HOST}"),
            *("-addext", f"subjectAltName=DNS:{HOST}"),
            *("-keyout", str(private), "-out", str(certificate)),
        ],
        check=True,
        capture_output=True,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, private)
    app = FeedApp()
    app.socket = context.wrap_socket(app.socket, server_side=True)
    thread = threading.Thread(target=app.serve_forever, daemon=True)
    thread.start()
    real_open = asyncio.open_connection

    async def resolve(host: str) -> list[str]:
        assert host == HOST
        return list(app.addresses)

    async def open_connection(
        address: str, port: int, *, ssl: ssl.SSLContext, server_hostname: str
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        assert port == 443
        app.dialled.append(address)
        return await real_open(
            "127.0.0.1", app.server_port, ssl=ssl, server_hostname=server_hostname
        )

    monkeypatch.setattr(sync_sender, "_resolve", resolve)
    monkeypatch.setattr(
        sync_sender,
        "_tls_context",
        lambda: ssl.create_default_context(cafile=str(certificate)),
    )
    monkeypatch.setattr(asyncio, "open_connection", open_connection)
    try:
        yield app
    finally:
        app.released.set()
        app.shutdown()
        app.server_close()
        thread.join()


COLUMNS = {
    "id": "text",
    "supplier": "text",
    "units": "integer",
    "total": "decimal",
    "paid": "bool",
    "due": "date",
    "changed_at": "timestamp",
}


def order(key: str, supplier: str | None = "Acme", **values: Any) -> dict[str, Any]:
    return {
        "id": key,
        "supplier": supplier,
        "units": 3,
        "total": "12.50",
        "paid": False,
        "due": "2026-12-31",
        "changed_at": "2026-12-23T09:30:00+01:00",
        **values,
    }


def declare(
    root: Path,
    name: str = "purchasing",
    *,
    feeds: Mapping[str, Mapping[str, Any]] | None = None,
    columns: Mapping[str, str] = COLUMNS,
) -> None:
    """apps/<name>.yml with a feed of orders, and its credential in secrets.yml."""
    feed = {
        "path": "/feeds/orders",
        "key": "id",
        "columns": {
            column: {"type": kind, "description": f"The {column}", "policy_tags": []}
            for column, kind in columns.items()
        },
    }
    document = {
        "label": name.capitalize(),
        "owner": "supply@example.com",
        "contract": "trial-1",
        "origin": f"https://{name}.example.com",
        "permissions": {"see": {"label": "See", "roles": ["viewer"]}},
        "screens": {"home": {"label": "Home", "path": "/", "permission": "see"}},
        "feeds": {
            each: {**feed, **changes}
            for each, changes in (feeds or {"orders": {}}).items()
        },
    }
    (root / "apps").mkdir(exist_ok=True)
    (root / "apps" / f"{name}.yml").write_text(yaml.safe_dump(document))
    path = root / "secrets.yml"
    entries = yaml.safe_load(path.read_text())
    secret = f"SOURCES__{name.upper()}__TOKEN"
    if secret not in {entry["name"] for entry in entries}:
        entries.append(dict(entries[0], name=secret))
        path.write_text(yaml.safe_dump(entries))
