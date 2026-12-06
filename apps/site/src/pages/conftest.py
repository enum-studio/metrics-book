"""Shared setup for the site's browser tests: the built site served on a
local port, with the docs' content security policy on every docs page, and
one Chromium for each test module.
"""

import base64
import hashlib
import re
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial, wraps
from http.server import (
    BaseHTTPRequestHandler,
    SimpleHTTPRequestHandler,
    ThreadingHTTPServer,
)
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest
from playwright.sync_api import Browser, Error, Page, Request, sync_playwright

DIST = Path(__file__).parents[2] / "dist"
# The same rule as apps/api/src/spa/docs.ts: every <script> without a src.
SCRIPT = re.compile(r"<script\b([^>]*)>([\s\S]*?)</script\s*>", re.I)
SRC = re.compile(r"(?:^|\s)src\s*=", re.I)
NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED"
# What a test that blocks a request on purpose aborts it with.
BLOCKED = "net::ERR_BLOCKED_BY_CLIENT"
LOAD_ATTEMPTS = 3


def origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


class Failures:
    """The same-origin requests that failed during one navigation."""

    def __init__(self, page: Page) -> None:
        self.page = page
        self.home: str | None = None
        self.failed: list[str] = []

    def __enter__(self) -> "Failures":
        self.page.on("request", self.opened)
        self.page.on("requestfailed", self.record)
        return self

    def __exit__(self, *exception: object) -> None:
        self.page.remove_listener("request", self.opened)
        self.page.remove_listener("requestfailed", self.record)

    def opened(self, request: Request) -> None:
        # A relative url resolves against the context's base_url, so the
        # document's own request tells which origin is the site's.
        if self.home is None and request.is_navigation_request():
            self.home = origin(request.url)

    def record(self, request: Request) -> None:
        if (
            self.home is not None
            and origin(request.url) == self.home
            and BLOCKED not in (request.failure or "")
        ):
            self.failed.append(f"{request.url} ({request.failure})")


def retry_when_network_changed(goto: Callable[..., Any]) -> Callable[..., Any]:
    """Chromium aborts requests when the host gains or loses a network
    interface, as Docker does all the time during a full run. Goto raises
    when the document itself is aborted; a stylesheet, font or script that
    fails the same way leaves a page that loaded unstyled. Load again in
    both cases. The server is local, so a same-origin request that failed is
    never legitimate unless a test blocked it on purpose with BLOCKED. The
    last attempt raises, naming each failed URL, and any other error is
    raised unchanged.
    """

    @wraps(goto)
    def load(self: Page, url: str, *arguments: Any, **options: Any) -> Any:
        for attempt in range(LOAD_ATTEMPTS):
            last = attempt == LOAD_ATTEMPTS - 1
            with Failures(self) as failures:
                try:
                    response = goto(self, url, *arguments, **options)
                except Error as error:
                    if NETWORK_CHANGED not in str(error) or last:
                        raise
                    continue
            if not failures.failed:
                return response
            if last:
                raise AssertionError(
                    f"{url} loaded without: {', '.join(failures.failed)}"
                )
        raise AssertionError("unreachable")

    return load


# Every test navigates with page.goto, so the retry sits on the class.
Page.goto = retry_when_network_changed(Page.goto)  # type: ignore[method-assign]


def docs_policy(html: str) -> str:
    hashes = [
        f"'sha256-{base64.b64encode(hashlib.sha256(body.encode()).digest()).decode()}'"
        for attributes, body in SCRIPT.findall(html)
        if not SRC.search(attributes)
    ]
    return "; ".join(
        [
            "default-src 'none'",
            " ".join(["script-src 'self' 'wasm-unsafe-eval'", *sorted(set(hashes))]),
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data:",
            "font-src 'self'",
            "connect-src 'self'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ]
    )


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        path = self.path.split("?")[0]
        if path.startswith("/docs/") and (path.endswith("/") or path.endswith(".html")):
            page = DIST / path.lstrip("/")
            page = page / "index.html" if page.is_dir() else page
            if page.is_file():
                self.send_header(
                    "Content-Security-Policy", docs_policy(page.read_text())
                )
        super().end_headers()

    def log_message(self, *parts: object) -> None:
        pass


class Server(ThreadingHTTPServer):
    """socketserver listens with a queue of 5. Chromium opens more connections
    than that at once for a docs page's stylesheets, scripts and fonts, and
    on a busy machine the accept thread falls behind: the kernel then resets
    the connections past the queue (net::ERR_CONNECTION_RESET). Queue as many
    as the kernel allows instead.
    """

    request_queue_size = 128


@contextmanager
def serve(handler: Callable[..., BaseHTTPRequestHandler]) -> Iterator[str]:
    server = Server(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture(scope="module")
def site() -> Iterator[str]:
    assert (DIST / "index.html").is_file(), "build the site first"
    with serve(partial(Handler, directory=str(DIST))) as url:
        yield url


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        yield browser
        browser.close()
