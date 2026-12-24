"""mb apps preview, run as a person runs it, on a running development stack with an
app on this machine: pictures are taken, and what the app's page asks of anybody
else is blocked and listed (docs/specs/2026-12-23-apps-and-their-contracts.md, D15).

The browser is the real one of this checkout (stack/dev/setup.sh installs it). The
app and the server it must not reach are servers of this test."""

import json
import subprocess
import threading
from collections.abc import Iterator
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import bootstrap_prepare
import pytest
from e2e_support import CORE_ROOT, MB, local, run, running_stack

APP = "purchasing"
# Eight shots, and Chromium's start.
PREVIEW_SECONDS = 600
PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://fonts.example.com/css?family=kept-out">
<style>body { margin: 0; background: #ffffff; color: #111111 }
@font-face { font-family: kept; src: url(/refused.woff2) }
.kept { font-family: kept }</style>
</head>
<body>
<p>Purchase orders</p>
<p style="color: #cccccc">Nobody can read this</p>
<div style="width: 3000px">Wider than any screen</div>
<span class="mb-buton">Receive</span>
<img src="/away" alt="">
<p class="kept">In a font the app's server refuses</p>
<script>
  // The person the shell is signed in as is not the app's to read.
  for (const credentials of ["omit", "include"])
    fetch("STACK/api/v1/me", { credentials })
      .then((answer) => (answer.ok ? fetch("/told") : null))
      .catch(() => {});
  parent.postMessage({ type: "mb.hello", contract: "trial-1" }, "STACK");
  fetch("http://127.0.0.1:OTHER/outside?secret=kept-out").catch(() => {});
  new WebSocket("ws://127.0.0.1:OTHER/socket");
</script>
</body>
</html>
"""


class App(ThreadingHTTPServer):
    """The app on the developer's machine."""

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Page)
        self.stack = ""
        self.other = 0
        self.asked: list[str] = []
        self.cookies: list[str] = []

    @property
    def origin(self) -> str:
        return f"http://{APP}.localhost:{self.server_address[1]}"


class Page(BaseHTTPRequestHandler):
    server: App

    def log_message(self, *_: object) -> None:
        pass

    def do_GET(self) -> None:
        self.server.asked.append(self.path)
        self.server.cookies.extend(self.headers.get_all("Cookie") or [])
        if self.path == "/refused.woff2":
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path == "/away":
            self.send_response(302)
            self.send_header(
                "Location",
                f"http://{APP}.localhost:{self.server.other}/stolen?secret=kept-out",
            )
            self.end_headers()
            return
        page = PAGE.replace("STACK", self.server.stack)
        said = page.replace("OTHER", str(self.server.other)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(said)))
        self.end_headers()
        self.wfile.write(said)


class Outside(ThreadingHTTPServer):
    """A server the browser must never reach."""

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Heard)
        self.heard: list[str] = []


class Heard(BaseHTTPRequestHandler):
    server: Outside

    def log_message(self, *_: object) -> None:
        pass

    def do_GET(self) -> None:
        self.server.heard.append(self.path)
        self.send_response(200)
        self.end_headers()


def prepare(root: Path) -> None:
    bootstrap_prepare.prepare(root)
    local(root, "apps", "new", APP)


@dataclass(frozen=True)
class Previewed:
    root: Path
    stack: str
    app: App
    outside: Outside
    code: int
    document: dict[str, Any]
    printed: str


@pytest.fixture(scope="module")
def previewed() -> Iterator[Previewed]:
    app, outside = App(), Outside()
    for server in (app, outside):
        threading.Thread(target=server.serve_forever, daemon=True).start()
    app.other = outside.server_address[1]
    try:
        with running_stack(
            "duckdb", group="apps_preview_security_test", prepare=prepare
        ) as running:
            app.stack = running.url
            running.settled()
            # The stack is told where the app is, as a developer tells it.
            run(
                [
                    *(str(MB), "dev", "up", "--core", str(CORE_ROOT)),
                    *("--app", f"{APP}={app.origin}"),
                ],
                cwd=running.root,
            )
            # A theme of the dev admin's own: only the preview's script can
            # then give two pictures.
            chosen = running.signed_in_client("dev@metrics-book.test").put(
                "/api/v1/me/preferences", json={"theme": "light"}
            )
            assert chosen.status_code == 200, chosen.text
            completed = subprocess.run(
                [str(MB), "apps", "preview", APP, "--json"],
                cwd=running.root,
                capture_output=True,
                text=True,
                check=False,
                timeout=PREVIEW_SECONDS,
            )
            try:
                document: dict[str, Any] = json.loads(completed.stdout)
            except ValueError:
                pytest.fail(
                    f"mb apps preview exited {completed.returncode} without JSON:\n"
                    + completed.stderr[-4000:]
                )
            yield Previewed(
                running.root,
                running.url,
                app,
                outside,
                completed.returncode,
                document,
                completed.stdout + completed.stderr,
            )
    finally:
        for server in (app, outside):
            server.shutdown()
            server.server_close()


def test_pictures_are_taken_of_the_app_in_the_shell(previewed: Previewed) -> None:
    pictures = previewed.document.get("pictures")
    assert pictures, previewed.document

    assert {each["size"] for each in pictures} == {
        "1920x1080",
        "1280x800",
        "768x1024",
        "375x812",
    }
    assert {each["app"] for each in pictures} == {"hello"}, previewed.document
    for each in pictures:
        path = previewed.root / each["file"]
        assert path.read_bytes().startswith(b"\x89PNG\r\n")
        assert path.stat().st_mode & 0o777 == 0o600


def test_what_the_app_asks_of_others_is_blocked_and_listed(
    previewed: Previewed,
) -> None:
    other = previewed.app.other
    blocked = {
        (each["scheme"], each["host"], each["port"], each["path"])
        for each in previewed.document["blocked"]
    }

    assert previewed.outside.heard == []
    assert {
        ("https", "fonts.example.com", 443, "/css"),
        ("http", "127.0.0.1", other, "/outside"),
        ("ws", "127.0.0.1", other, "/socket"),
        # The redirect's own hop.
        ("http", f"{APP}.localhost", other, "/stolen"),
    } <= blocked, previewed.document["blocked"]
    assert "kept-out" not in previewed.printed
    assert "session_token" not in previewed.printed


def test_what_the_page_gets_wrong_is_said(previewed: Previewed) -> None:
    found = {
        (each["code"], each["severity"], each["owner"])
        for each in previewed.document["findings"]
    }

    assert {
        ("kit.render.overflow", "error", "project"),
        ("kit.render.contrast", "error", "project"),
        ("styles.class_unknown", "warning", "project"),
    } <= found, previewed.document["findings"]
    assert (previewed.code, previewed.document["ok"]) == (1, False)


def test_the_app_gets_neither_the_session_nor_the_profile(
    previewed: Previewed,
) -> None:
    assert "/" in "".join(previewed.app.asked)
    assert previewed.app.cookies == []
    assert "/told" not in previewed.app.asked


def test_a_font_the_app_did_not_get_is_said(previewed: Previewed) -> None:
    lost = [
        each["value"]
        for each in previewed.document["findings"]
        if each["code"] == "apps.preview_font_missing"
    ]

    assert [value.rsplit("/", 1)[1] for value in lost] == ["refused.woff2"], lost


def test_light_and_dark_are_two_pictures(previewed: Previewed) -> None:
    taken = {
        each["mode"]: (previewed.root / each["file"]).read_bytes()
        for each in previewed.document["pictures"]
        if each["size"] == "1280x800"
    }

    assert len(taken) == 2
    assert taken["light"] != taken["dark"]
