"""A navigation script that never returns, through mb shell preview's render child.

The child is the real one, with the browser it launches: a small server stands in for
the api, and its front page puts the script in a sandboxed frame as the app does. In
this browser such a script holds the whole page, so no call into it comes back.
"""

import json
import os
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from metrics_book.kit.nav_render import OWN, Shot, nav_findings
from metrics_book.output import codes
from metrics_book_runner import nav_preview
from metrics_book_runner.jobs import kit_preview

PUBLIC = "http://core.example"
SECONDS = 2
COLOURS = {"page": "#ffffff", "surface": "#ffffff", "ink": "#171b1e"}
NAV = (
    "var Anfra = {nav: {tools: [], entries: [{id: 'home', label: 'Home', href: '/'}]}};"
)
LINK = (
    'document.body.innerHTML = \'<a data-mb-entry="home" href="/" '
    'style="display:block;min-height:44px">Home</a>\';'
)
DRAWN = "parent.parent.postMessage('drawn', '*');"
LOOPS = "for (;;) {}"
# It draws, and then never returns from the first key.
LOOPS_ON_A_KEY = (
    NAV + LINK + DRAWN + "addEventListener('keydown', () => { for (;;) {} });"
)
DRAWS = NAV + LINK + DRAWN

# The app's front page as far as the preview reads it: the shell answer, the
# navigation's frame and the note a start keeps until it has drawn.
FRONT = """<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation"></aside><main></main>
<script>
addEventListener("message", () => sessionStorage.removeItem("mb-nav-starting"));
fetch("/api/v1/shell").then((answer) => answer.json()).then((shell) => {
  const outer = document.createElement("iframe");
  outer.setAttribute("data-nav-frame", "");
  outer.src = "/nav-frame";
  outer.onload = () => {
    const inner = outer.contentDocument.createElement("iframe");
    inner.setAttribute("sandbox", "allow-scripts");
    inner.srcdoc = "<!doctype html><body style='margin:0'><script>" +
      shell.parts.nav.code.text + "<\\/script></body>";
    sessionStorage.setItem("mb-nav-starting", "started");
    outer.contentDocument.body.append(inner);
  };
  document.querySelector("aside").append(outer);
});
</script></body>"""


@pytest.fixture
def api() -> Iterator[Any]:
    """The stand-in api; set `.script` to the navigation it serves."""

    class Answers(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            code = {"sha256": "a" * 64, "text": server.script}  # type: ignore[attr-defined]
            pages = {
                "/app-preview": ("text/html", FRONT),
                "/app-preview/nav-frame": ("text/html", "<!doctype html>"),
                "/api/v1/shell": (
                    "application/json",
                    json.dumps({"groups": [], "parts": {"nav": {"code": code}}}),
                ),
            }
            found = pages.get(self.path)
            self.send_response(200 if found else 404)
            self.send_header("content-type", found[0] if found else "text/plain")
            self.end_headers()
            self.wfile.write(found[1].encode() if found else b"")

        def log_message(self, *arguments: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Answers)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


def browsers(marker: Path) -> set[int]:
    """The process groups of the running browsers whose profile is under marker."""
    groups = set()
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            command = (entry / "cmdline").read_bytes()
            state, _, group = (entry / "stat").read_text().rsplit(")", 1)[1].split()[:3]
        except OSError:
            continue  # It ended meanwhile.
        main = str(marker).encode() in command and b"--type=" not in command
        if main and state != "Z":
            groups.add(int(group))
    return groups


def members(groups: set[int]) -> list[int]:
    """The processes still running in these groups, renderers too."""
    found = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            state, _, group = (entry / "stat").read_text().rsplit(")", 1)[1].split()[:3]
        except OSError:
            continue  # It ended meanwhile.
        if state != "Z" and int(group) in groups:
            found.append(int(entry.name))
    return found


class Child:
    """The render child at work on the same navigation twice."""

    def __init__(self, server: Any, root: Path, *, keys: bool) -> None:
        (root / "lock.json").write_text("[]")
        self.home = root / "home"
        self.home.mkdir()
        target = {
            "path": "/",
            "kind": "nav",
            "datasets": [],
            "alert_rules": [],
            "width": 1280,
            "height": 800,
            "theme": "light",
            "public": PUBLIC,
            "scene": OWN,
            "keys": keys,
            "script_seconds": SECONDS,
        }
        self.api = f"http://127.0.0.1:{server.server_address[1]}"
        self.assets = root
        payload = {
            "api": self.api,
            "token": "preview-token",
            "assets": str(root),
            "targets": [target, target],
        }
        self.process = subprocess.Popen(
            [sys.executable, "-m", "metrics_book_runner.jobs.kit_preview"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env={**os.environ, "TMPDIR": str(self.home)},
        )
        self.send(json.dumps(payload).encode() + b"\n")

    def send(self, data: bytes) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(data)
        self.process.stdin.flush()

    def frame(self) -> bytes:
        assert self.process.stdout is not None
        length = int.from_bytes(self.process.stdout.read(4), "big")
        return self.process.stdout.read(length)


def refused_as(child: Child, frame: bytes) -> list[tuple[str, object]]:
    """The finding the worker makes of the child's frame."""
    error = kit_preview.parsed_frame("preview-token", child.api, child.assets)(frame)
    assert isinstance(error, Exception), "the shot was taken"
    shot = Shot(OWN, 1280, 800, "light", COLOURS, "shell/loop.js")
    return [
        (found.code, found.value)
        for found in kit_preview.unfinished_findings(error, shot, SECONDS)
    ]


@pytest.mark.parametrize(
    ("script", "keys"),
    [(LOOPS, False), (LOOPS_ON_A_KEY, True)],
    ids=["while it draws", "on a key"],
)
def test_a_script_that_never_returns_is_refused_and_its_browser_ended(
    api: Any, tmp_path: Path, script: str, keys: bool
) -> None:
    api.script = script
    started = time.monotonic()
    child = Child(api, tmp_path, keys=keys)
    seen: set[int] = set()
    answered = threading.Event()

    def watched() -> None:
        while not answered.wait(0.1):
            seen.update(browsers(child.home))

    looking = threading.Thread(target=watched)
    looking.start()
    # A preview that hangs is killed here rather than waited for.
    limit = threading.Timer(120, child.process.kill)
    limit.start()
    try:
        first = child.frame()
        answered.set()
        looking.join()
        now = browsers(child.home)
        ended = seen - now
        # The child waits for us here: the browser the loop held is gone, with its
        # renderers, and one fresh browser stands for the next shot.
        assert len(ended) == 1 and members(ended) == []
        assert len(now) == 1
        child.send(b"\n")
        second = child.frame()
        assert child.process.wait(timeout=30) == 0
    finally:
        answered.set()
        limit.cancel()
        child.process.kill()
    assert time.monotonic() - started < 90
    assert browsers(child.home) == set()
    for frame in (first, second):
        assert refused_as(child, frame) == [
            (
                codes.NAV_FALLS_BACK,
                f"the script did not finish within {SECONDS} seconds",
            )
        ]


def test_a_script_that_returns_keeps_its_browser_and_is_not_refused(
    api: Any, tmp_path: Path
) -> None:
    api.script = DRAWS
    child = Child(api, tmp_path, keys=True)
    seen: set[int] = set()
    answered = threading.Event()

    def watched() -> None:
        while not answered.wait(0.1):
            seen.update(browsers(child.home))

    looking = threading.Thread(target=watched)
    looking.start()
    limit = threading.Timer(120, child.process.kill)
    limit.start()
    try:
        first = child.frame()
        answered.set()
        looking.join()
        # One browser from the start: none was ended and none took its place.
        assert len(seen) == 1 and browsers(child.home) == seen
        child.send(b"\n")
        second = child.frame()
        assert child.process.wait(timeout=30) == 0
    finally:
        answered.set()
        limit.cancel()
        child.process.kill()
    shot = Shot(OWN, 1280, 800, "light", COLOURS, "shell/loop.js")
    for frame in (first, second):
        assert frame[4:8] == b"\x89PNG", frame[:600]
        _, facts = kit_preview.shot_parts(frame, (1280, 800))
        found = nav_findings(shot, facts["nav"], facts["frames"])
        assert codes.NAV_FALLS_BACK not in [each.code for each in found]


@pytest.mark.parametrize("value", ["1", "61", "0", "-3", "2.5", "ten"])
def test_a_limit_outside_2_to_60_is_refused(value: str) -> None:
    with pytest.raises(ValueError, match="kit_preview_script_seconds_invalid"):
        kit_preview.script_seconds({"KIT_PREVIEW_SCRIPT_SECONDS": value})


def test_the_limit_is_5_seconds_unless_set() -> None:
    assert kit_preview.script_seconds({}) == 5
    assert kit_preview.script_seconds({"KIT_PREVIEW_SCRIPT_SECONDS": "60"}) == 60


def test_a_shot_that_never_settles_says_what_it_saw(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(nav_preview, "DRAWS_WITHIN_SECONDS", 0.05)
    nothing = {"box": True, "frame": False, "drawn": False, "controls": 0}
    page: Any = SimpleNamespace(
        evaluate=lambda *_: nothing, wait_for_timeout=lambda *_: None
    )
    drawing = nav_preview.NavDrawing(
        {"scene": nav_preview.OWN, "theme": "light", "width": 1280, "keys": False}
    )
    drawing.policy = SimpleNamespace(own=True, blocked=[])  # type: ignore[assignment]
    drawing.thrown.append("ReferenceError: nothing is not defined")
    # `match` would read the note as well, and the code must stand alone.
    with pytest.raises(ValueError) as raised:
        drawing.settled(page, float)
    assert str(raised.value) == "preview_did_not_settle"
    saw = drawing.thrown[0]
    assert "a drawing's frame absent; 0 links and buttons" in saw
    assert "the project drawing expected; 1 script errors" in saw
    assert "ReferenceError" in "".join(raised.value.__notes__)
