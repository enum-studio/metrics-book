"""Shared setup for the site's browser tests: the built site served on a
local port, with the docs' content security policy on every docs page, and
one Chromium for each test module. It is the site of the last scheduled day, so
a page is checked in a browser before it goes live.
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
from editions_support import DIST, on_last_day
from playwright.sync_api import Browser, Page, Request, Response, sync_playwright

# The same rule as apps/api/src/spa/docs.ts: every <script> without a src.
SCRIPT = re.compile(r"<script\b([^>]*)>([\s\S]*?)</script\s*>", re.I)
SRC = re.compile(r"(?:^|\s)src\s*=", re.I)
# What a test that blocks a request on purpose aborts it with.
BLOCKED = "net::ERR_BLOCKED_BY_CLIENT"


def origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


class Failures:
    """The same-origin requests of the opened page that failed while it loaded.

    The page left behind can still be loading: the docs fetch their search when
    the browser is idle, which on a long page is late. Chromium aborts that
    request on the way to the next page, and it is no failure of the next page.
    So a request counts from the moment the new document's answer has arrived.
    """

    def __init__(self, page: Page) -> None:
        self.page = page
        self.home: str | None = None
        self.arrived = False
        self.own: set[Request] = set()
        self.failed: list[str] = []

    def __enter__(self) -> "Failures":
        self.page.on("request", self.opened)
        self.page.on("response", self.answered)
        self.page.on("requestfailed", self.record)
        return self

    def __exit__(self, *exception: object) -> None:
        self.page.remove_listener("request", self.opened)
        self.page.remove_listener("response", self.answered)
        self.page.remove_listener("requestfailed", self.record)

    def opened(self, request: Request) -> None:
        # A relative url resolves against the context's base_url, so the
        # document's own request tells which origin is the site's.
        if self.home is None and request.is_navigation_request():
            self.home = origin(request.url)
        if self.arrived:
            self.own.add(request)

    def answered(self, response: Response) -> None:
        if response.request.is_navigation_request():
            self.arrived = True

    def record(self, request: Request) -> None:
        if (
            request in self.own
            and self.home is not None
            and origin(request.url) == self.home
            and BLOCKED not in (request.failure or "")
        ):
            self.failed.append(f"{request.url} ({request.failure})")


def whole_page(goto: Callable[..., Any]) -> Callable[..., Any]:
    """A same-origin stylesheet, font or script that fails leaves a page that
    loaded unstyled, and goto does not raise for it. The server is local, so
    such a failure is never legitimate unless a test blocked it on purpose
    with BLOCKED: raise naming each failed URL.
    """

    @wraps(goto)
    def load(self: Page, url: str, *arguments: Any, **options: Any) -> Any:
        with Failures(self) as failures:
            response = goto(self, url, *arguments, **options)
        if failures.failed:
            raise AssertionError(f"{url} loaded without: {', '.join(failures.failed)}")
        return response

    return load


# Every test navigates with page.goto, so the check sits on the class.
Page.goto = whole_page(Page.goto)  # type: ignore[method-assign]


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
    def translate_path(self, path: str) -> str:
        file = Path(super().translate_path(path))
        if path.split("?")[0].endswith("/"):
            file /= "index.html"
        return str(on_last_day(file))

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
