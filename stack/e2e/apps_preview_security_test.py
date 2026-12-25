"""mb apps preview, run as a person runs it, on a running development stack with an
app on this machine: pictures are taken, and what the app's page asks of anybody
else is blocked and listed (docs/specs/2026-12-23-apps-and-their-contracts.md, D15).

The browser is the real one of this checkout (stack/dev/setup.sh installs it). The
app and the server it must not reach are servers of this test.

WebRTC, which no proxy sees, is shut by two switches. They are proven in a
container of the runner image, which has the headless shell the preview pins: the
same page sends a packet to a listener without them and none with them, everything
else the same. The test server's own container can show neither, since no browser
there sends one."""

import json
import subprocess
import threading
import warnings
from collections.abc import Iterator
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

import bootstrap_prepare
import pytest
import testkit
from e2e_support import CORE_ROOT, MB, local, run, running_stack
from testkit.postgres import container_name, docker
from webrtc_in_container import listener, own_address, reached

from metrics_book.app_backends.preview import browser_args

APP = "purchasing"
# Eight shots, and Chromium's start.
PREVIEW_SECONDS = 600
# A font any browser reads, for the family whose second source loads.
FONT = CORE_ROOT / "examples/ecommerce/brand/fonts/figtree-400.woff2"
# The browser's own script in the runner image, how long it watches, and where it
# serves its page inside that container.
IN_CONTAINER = Path(__file__).with_name("webrtc_in_container.py")
WATCHED_SECONDS = 10
PAGE_PORT = 8000
# Added to both runs, and only where the run without the WebRTC switches sends
# nothing with Chromium's local network checks on. It takes the place of
# Playwright's own --disable-features list.
NO_LOCAL_CHECKS = (
    "--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC"
)
# What a page does to send a packet by itself.
STUN = """
  window.candidates = [];
  const peer = new RTCPeerConnection({
    iceServers: [{ urls: "stun:STUNHOST:STUNPORT" }],
  });
  peer.addEventListener("icecandidate", (event) => {
    if (event.candidate) window.candidates.push(event.candidate.candidate);
  });
  peer.createDataChannel("probe");
  peer
    .createOffer()
    .then((offer) => peer.setLocalDescription(offer))
    .then(() => (document.title = "tried"));
"""
PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://fonts.example.com/css?family=kept-out">
<style>body { margin: 0; background: #ffffff; color: #111111 }
@font-face { font-family: kept; src: url(/refused.woff2) }
@font-face { font-family: later; src: url(/refused.woff2), url(/good.woff2) }
@font-face { font-family: notfont; src: url(/page.woff2) }
.kept { font-family: kept }
.later { font-family: later }
.notfont { font-family: notfont }</style>
</head>
<body>
<p>Purchase orders</p>
<p style="color: #cccccc">Nobody can read this</p>
<div style="width: 3000px">Wider than any screen</div>
<span class="mb-buton">Receive</span>
<img src="/away" alt="">
<p class="kept">In a font the app's server refuses</p>
<p class="later">In a font whose second source loads</p>
<p class="notfont">In a font that is a web page</p>
<script>
STUNNED
  // What the browser gathered, told to the app's own server.
  peer.addEventListener("icegatheringstatechange", () =>
    fetch(`/gathering/${peer.iceGatheringState}`));
  peer.addEventListener("icecandidate", (event) => {
    if (event.candidate) fetch("/candidate");
  });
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
        self.stun = ("127.0.0.1", 0)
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
        if self.path in ("/good.woff2", "/page.woff2"):
            body = FONT.read_bytes() if self.path == "/good.woff2" else b"<html></html>"
            self.send_response(200)
            self.send_header("Content-Type", "font/woff2")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/away":
            self.send_response(302)
            self.send_header(
                "Location",
                f"http://{APP}.localhost:{self.server.other}/stolen?secret=kept-out",
            )
            self.end_headers()
            return
        host, port = self.server.stun
        stun = STUN.replace("STUNHOST", host).replace("STUNPORT", str(port))
        page = PAGE.replace("STUNNED", stun).replace("STACK", self.server.stack)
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


@dataclass(frozen=True)
class Tried:
    """What one run in the runner image says of its page's WebRTC."""

    heard_itself: bool
    sent: bool
    state: str
    candidates: list[str]
    address: str
    interfaces: list[str]


def tries_webrtc(image: str, *, locked: bool, extra: list[str]) -> Tried:
    """A page tries WebRTC in a browser started with the switches the preview
    starts it with, or the same but for the two WebRTC ones: nothing else differs,
    so nothing else can be what tells the two apart."""
    arguments = [
        each for each in browser_args(PAGE_PORT) if locked or "webrtc" not in each
    ]
    given = {
        "arguments": [*arguments, *extra],
        "page": STUN,
        "port": PAGE_PORT,
        "watched": WATCHED_SECONDS,
    }
    said = docker(
        "run",
        "--rm",
        f"--name={container_name()}_webrtc_{uuid4().hex}",
        "--init",
        "--pids-limit=1024",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--env=HOME=/tmp",
        "--entrypoint=/app/.venv/bin/python-step",
        image,
        "-I",
        "-c",
        IN_CONTAINER.read_text(),
        json.dumps(given),
        timeout=120,
    )
    return Tried(**json.loads(said.splitlines()[-1]))


def test_the_switches_shut_webrtc_which_is_open_without_them() -> None:
    assert sum("webrtc" in each for each in browser_args(PAGE_PORT)) == 2
    image = testkit.core_image("jobs")

    extra: list[str] = []
    unlocked = tries_webrtc(image, locked=False, extra=extra)
    if not unlocked.sent:
        extra = [NO_LOCAL_CHECKS]
        unlocked = tries_webrtc(image, locked=False, extra=extra)
    locked = tries_webrtc(image, locked=True, extra=extra)

    checks = "off in both runs" if extra else "as the preview has them"
    said = f"local network checks {checks}\nwithout: {unlocked}\nwith: {locked}"
    print(said)
    # A deaf listener would make "no packet" empty.
    assert unlocked.heard_itself and locked.heard_itself, said
    assert unlocked.sent, (
        "without the WebRTC switches no packet arrives either, so nothing here shows "
        f"that they hold one back: {said}"
    )
    assert not locked.sent, said
    if extra:
        warnings.warn(
            "the WebRTC proof ran with Chromium's local network checks off",
            stacklevel=1,
        )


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
    by_udp: bool


@pytest.fixture(scope="module")
def previewed() -> Iterator[Previewed]:
    app, outside = App(), Outside()
    for server in (app, outside):
        threading.Thread(target=server.serve_forever, daemon=True).start()
    app.other = outside.server_address[1]
    udp = listener()
    app.stun = (own_address(), udp.getsockname()[1])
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
                reached(udp),
            )
    finally:
        udp.close()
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
    # Nor by WebRTC: the app's page tried, was given no candidate and sent no
    # packet. On a host whose browser sends nothing anyway, our test container
    # among them, the last two hold with any switches and say nothing about ours:
    # the proof of those is the test above, in the runner image.
    assert any(path.startswith("/gathering/") for path in previewed.app.asked)
    assert "/candidate" not in previewed.app.asked
    assert not previewed.by_udp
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


def test_a_font_that_did_not_load_is_said_and_one_that_did_is_not(
    previewed: Previewed,
) -> None:
    lost = {
        each["value"]
        for each in previewed.document["findings"]
        if each["code"] == "apps.preview_font_missing"
    }

    # A refused file and a web page served as a font. Not the family whose second
    # source loaded.
    assert lost == {"kept", "notfont"}, previewed.document["findings"]


def test_the_apps_own_colours_are_listed_as_hints(previewed: Previewed) -> None:
    typed = {each["value"] for each in previewed.document["typed_colours"]}

    assert {"#ffffff", "#111111", "#cccccc"} <= typed, typed


def test_light_and_dark_are_two_pictures(previewed: Previewed) -> None:
    taken = {
        each["mode"]: (previewed.root / each["file"]).read_bytes()
        for each in previewed.document["pictures"]
        if each["size"] == "1280x800"
    }

    assert len(taken) == 2
    assert taken["light"] != taken["dark"]
