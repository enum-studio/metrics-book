"""Shared setup for the site's browser tests: the built site served on a
local port, with the docs' content security policy on every docs page, and
one Chromium for each test module.
"""

import base64
import hashlib
import re
import threading
from collections.abc import Callable, Iterator
from functools import partial, wraps
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from playwright.sync_api import Browser, Error, Page, sync_playwright

DIST = Path(__file__).parents[2] / "dist"
# The same rule as apps/api/src/spa/docs.ts: every <script> without a src.
SCRIPT = re.compile(r"<script\b([^>]*)>([\s\S]*?)</script\s*>", re.I)
SRC = re.compile(r"(?:^|\s)src\s*=", re.I)
NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED"
LOAD_ATTEMPTS = 3


def retry_when_network_changed(goto: Callable[..., Any]) -> Callable[..., Any]:
    """Chromium aborts a load when the host gains or loses a network
    interface, as Docker does all the time during a full run. Load again;
    any other error, and the last attempt's, is raised unchanged.
    """

    @wraps(goto)
    def load(self: Page, *arguments: Any, **options: Any) -> Any:
        for attempt in range(LOAD_ATTEMPTS):
            try:
                return goto(self, *arguments, **options)
            except Error as error:
                if NETWORK_CHANGED not in str(error) or attempt == LOAD_ATTEMPTS - 1:
                    raise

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


@pytest.fixture(scope="module")
def site() -> Iterator[str]:
    assert (DIST / "index.html").is_file(), "build the site first"
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(Handler, directory=str(DIST))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        yield browser
        browser.close()
