"""mb apps preview, run as a person runs it, on a running development stack with an
app on this machine: pictures are taken, and what the app's page asks of anybody
else is blocked and listed (docs/specs/2026-12-23-apps-and-their-contracts.md, D15).

The browser is the real one of this checkout (stack/dev/setup.sh installs it). The
app and the server it must not reach are servers of this test.

WebRTC, which no proxy sees, is shut by two switches. They are proven by what the
browser does with them and without them, everything else the same: with them its
gathering ends by itself with no candidate and no packet reaches a UDP listener on
the machine's own address, and without them it does not end so. Where the second run
sends a packet, that the switches hold a packet back is shown too. On Linux in our
test container Chromium sends none either way, most likely because it may not open
the netlink socket it lists the networks with, as its log says; there the gathering
is the proof."""

import json
import socket
import subprocess
import threading
import time
import warnings
from collections.abc import Iterator
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import bootstrap_prepare
import pytest
from e2e_support import CORE_ROOT, MB, local, run, running_stack
from playwright.sync_api import sync_playwright

from metrics_book.app_backends.preview import browser_args, target
from metrics_book.app_backends.preview_proxy import Gate, Proxy

APP = "purchasing"
# Eight shots, and Chromium's start.
PREVIEW_SECONDS = 600
# A font any browser reads, for the family whose second source loads.
FONT = CORE_ROOT / "examples/ecommerce/brand/fonts/figtree-400.woff2"
# How long a browser is watched, and the switch both watched runs add: with
# Chromium's local network checks on, gathering on our test container had not ended
# after 3 s with the WebRTC switches either, so the two runs could not be told
# apart. It takes the place of Playwright's own --disable-features list, in both.
WATCHED_SECONDS = 10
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


def own_address() -> str:
    """This machine's address that is not loopback, which a browser does send to."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        # Choosing a route sends nothing.
        probe.connect(("192.0.2.1", 9))
        address: str = probe.getsockname()[0]
    return address


def listener() -> socket.socket:
    heard = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    heard.bind(("0.0.0.0", 0))
    return heard


def reached(heard: socket.socket) -> bool:
    heard.setblocking(False)
    try:
        heard.recvfrom(2048)
    except BlockingIOError:
        return False
    return True


class Tried(ThreadingHTTPServer):
    """A page on loopback that does one thing: try WebRTC. A page with an origin of
    its own, since a browser may refuse a blank one the local network."""

    def __init__(self, heard: socket.socket) -> None:
        super().__init__(("127.0.0.1", 0), Trying)
        stun = STUN.replace("STUNHOST", own_address())
        stun = stun.replace("STUNPORT", str(heard.getsockname()[1]))
        self.page = f"<!doctype html><script>{stun}</script>".encode()


class Trying(BaseHTTPRequestHandler):
    server: Tried

    def log_message(self, *_: object) -> None:
        pass

    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(self.server.page)))
        self.end_headers()
        self.wfile.write(self.server.page)


def hears_itself() -> bool:
    """Whether the listener gets a plain packet sent to this machine's address."""
    with listener() as heard, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as out:
        out.sendto(b"x", (own_address(), heard.getsockname()[1]))
        heard.settimeout(5)
        try:
            heard.recvfrom(2048)
        except TimeoutError:
            return False
        return True


@dataclass(frozen=True)
class Gathered:
    """What a page's WebRTC had come to when the watch ended."""

    state: str
    candidates: list[str]
    sent: bool


def gathers(*, locked: bool) -> Gathered:
    """A page tries WebRTC in a browser started as the preview starts it, or the
    same but for the two WebRTC switches: nothing else differs, so nothing else can
    be what tells the two apart."""
    with listener() as heard:
        server = Tried(heard)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            with Proxy(Gate([target(origin)])) as proxy, sync_playwright() as driver:
                arguments = [
                    each
                    for each in browser_args(proxy.port)
                    if locked or "webrtc" not in each
                ]
                browser = driver.chromium.launch(
                    headless=True, args=[*arguments, NO_LOCAL_CHECKS]
                )
                try:
                    page = browser.new_page()
                    page.goto(origin)
                    # The page did try: else nothing gathered would prove nothing.
                    page.wait_for_function("document.title === 'tried'")
                    sent = False
                    until = time.monotonic() + WATCHED_SECONDS
                    while time.monotonic() < until:
                        page.wait_for_timeout(100)
                        sent = reached(heard) or sent
                    return Gathered(
                        page.evaluate("peer.iceGatheringState"),
                        page.evaluate("window.candidates"),
                        sent,
                    )
                finally:
                    browser.close()
        finally:
            server.shutdown()
            server.server_close()


def test_the_switches_shut_webrtc_which_is_open_without_them() -> None:
    assert sum("webrtc" in each for each in browser_args(9)) == 2
    # A deaf listener would make every "no packet" below empty.
    assert hears_itself(), "the listener did not get a packet of this machine's own"

    locked = gathers(locked=True)
    unlocked = gathers(locked=False)

    assert not locked.sent, locked
    assert (locked.state, locked.candidates) == ("complete", []), locked
    assert (unlocked.state, unlocked.candidates) != ("complete", []), (
        "without the WebRTC switches gathering ends just as with them, so nothing "
        f"here shows that they do anything: {unlocked}"
    )
    # A browser that names a candidate has something to send from, so it sent.
    assert unlocked.sent or not unlocked.candidates, unlocked
    if unlocked.sent:
        print("WebRTC proof on this host: gathering and the packet")
    else:
        warnings.warn(
            "WebRTC proof on this host: gathering alone, since its browser sends "
            "no packet with or without the switches",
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
    # packet. On a host whose browser cannot gather at all, our test container
    # among them, both of the last two hold with any switches and say nothing
    # about ours: there the proof is the gathering test above.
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
