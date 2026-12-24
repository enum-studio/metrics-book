"""mb apps preview: pictures of an app in the real shell of this checkout's
development stack, at four sizes in the modes the project offers
(docs/specs/2026-12-23-apps-and-their-contracts.md, D13 and D15).

The browser is one on the developer's machine, started for the run with nothing of
anybody's own profile, and it reaches the stack and the app through preview_proxy
alone. It signs in as a dev person through the dev sign-in; the session lives in
this process and the browser, and is never printed or written. The findings are
the page preview's (metrics_book.kit.render), from the same measuring script."""

import difflib
import importlib
import json
import os
import re
import shlex
import signal
import sys
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass, field
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Literal
from urllib.parse import urlsplit

import httpx

from metrics_book.app_backends.local_delivery import marked_stack
from metrics_book.app_backends.preview_proxy import Gate, Proxy, Target
from metrics_book.app_backends.try_operation import local_address
from metrics_book.assets import ASSETS
from metrics_book.dev.process import Executor
from metrics_book.dev.workspace import SOURCE_ROOTS, Workspace, is_trusted_core
from metrics_book.kit.css import sheet_declarations
from metrics_book.kit.render import (
    PROJECT,
    SIZES,
    UNMEASURED,
    Measurement,
    Roles,
    layout_findings,
    size_name,
    text_findings,
)
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.palettes import Palette
from metrics_book.palettes.reports import FUNCTION, HEX, NAMED, VARIABLE, nearest_role
from metrics_book.palettes.resolve import resolve_project
from metrics_book.project import parse_yaml
from metrics_book.project.app_files import AppFile
from metrics_book.project.app_origins import development_stack

if TYPE_CHECKING:
    from playwright.sync_api import (
        Browser,
        Frame,
        Page,
        Playwright,
        Request,
        Response,
    )

# The extra `preview` of apps/cli/pyproject.toml pins the same one.
PLAYWRIGHT: Final = "1.64.1"
ADMIN: Final = "dev@metrics-book.test"
FOLDER: Final = Path(".metrics_book/state/app-preview")
_PICTURE: Final = re.compile(r"\d+x\d+-(light|dark)\.png")
# How long the shell may take to draw the app's frame, and then the app to be
# greeted. The shell itself says an app is silent after 10 seconds.
_FRAME_SECONDS: Final = 12.0
_HELLO_SECONDS: Final = 15.0
# A page has settled when nothing was asked for this long, or after the most.
_QUIET_SECONDS: Final = 0.5
_SETTLE_SECONDS: Final = 10.0
# What an app's page can put into the answer, which an agent reads: each text is
# cut and holds no control character, and each list has a most.
_CONSOLE_LINES: Final = 50
_CONSOLE_CHARS: Final = 500
_CUT_FIRST: Final = 4000
_URL_CHARS: Final = 300
_FONTS: Final = 50
_CLASS_NAMES: Final = 200
_FINDINGS: Final = 200
_FINDING_CHARS: Final = 600
# The most facts of one kind the measuring script reports, and the most grounds
# one text can stand on: each text is compared with every ground under it.
_FACTS: Final = 1500
_LAYERS: Final = 100
_CLASS: Final = re.compile(r"mb-[a-z0-9-]{1,60}")
# The most one picture may take: a page stuck in a loop answers nothing, and no
# call into it gives up by itself.
_SHOT_SECONDS: Final = 120
# And the most closing the browser may take, which waits on the same driver.
_CLOSE_SECONDS: Final = 30
_QUERY: Final = re.compile(r"((?:https?|wss?)://[^\s?#'\"]+)[?#][^\s'\")]*")
_TOKEN: Final = re.compile(r"eyJ[\w-]+\.[\w-]+\.[\w-]*")
# The mode of a shot, over whatever the dev person had chosen: the shell's own
# page reads its profile with it, and nothing is stored or sent. It touches the
# shell's window alone, so nothing of the profile reaches the app's frame, and the
# browser still asks the stack every question itself.
_THEMED: Final = """
if (window === window.top && location.origin === %s) {
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const answer = await real(input, init);
    const asked = new URL(input instanceof Request ? input.url : input, location.href);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (!answer.ok || method.toUpperCase() !== "GET" ||
        asked.origin !== location.origin || asked.pathname !== "/api/v1/me")
      return answer;
    const profile = await answer.json();
    return new Response(JSON.stringify({ ...profile, theme: %s }),
      { status: answer.status, headers: answer.headers });
  };
}
"""
# Told in the app's frame: the shell took its hello and gave it a port.
_GREETED: Final = """
addEventListener("message", (event) => {
  if (window !== window.top && event.origin === %s &&
      event.data && event.data.type === "mb.port")
    window.__mbPreviewGreeted = true;
});
"""
# A face is failed only when no source of it loaded: the browser tries the next
# one by itself, and refuses a file that is no font.
_FAILED_FACES: Final = """
() => [...document.fonts].filter((face) => face.status === "error")
  .map((face) => face.family).slice(0, 50)
"""
# The page's own rules and style attributes. A sheet of another site, app.css
# among them, cannot be read and is not the app's typing.
_OWN_CSS: Final = """
() => {
  const texts = [];
  let left = 200000;
  const take = (text) => {
    if (left <= 0) return;
    const cut = text.slice(0, left);
    texts.push(cut);
    left -= cut.length + 1;
  };
  for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) {
    let rules;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) take(rule.cssText);
  }
  for (const element of [...document.querySelectorAll("[style]")].slice(0, 500))
    take(`[style] { ${element.getAttribute("style")} }`);
  return texts.join("\\n");
}
"""
_CSS_CHARS: Final = 200_000
_VALUE_CHARS: Final = 500
_TYPED: Final = 100
# The most the hints may take: they refuse nothing, so they end no run.
_HINT_SECONDS: Final = 20
_URL: Final = re.compile(r"url\([^)]*\)")
_RGB: Final = re.compile(
    r"rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)"
)
# Where a colour's name is a colour and not, say, a grid area's.
_COLOURED: Final = re.compile(
    r"color|^(?:background|border|outline|box-shadow|text-shadow|fill|stroke|--)"
)
_CLASSES: Final = """
() => [...new Set([...document.querySelectorAll("[class]")].flatMap((element) =>
  [...element.classList].filter((name) => /^mb-[a-z0-9-]{1,60}$/.test(name))
))].slice(0, 200)
"""

State = Literal["hello", "silent", "no_frame"]


def _unread(api: Any) -> tuple[type[Exception], ...]:
    """What reading a page's own answer can raise: the page chooses the value, and
    Playwright reads a date, a number or a deep object in Python."""
    return (
        api.Error,
        LookupError,
        OverflowError,
        RecursionError,
        TypeError,
        ValueError,
    )


def _shown(text: str, most: int) -> str:
    return "".join(each if each.isprintable() else " " for each in text[:most])


class _TooLongError(Exception):
    """What the deadline raises: one string builds it, as Playwright does again
    with an error it kept for the next call."""


@contextmanager
def _within(seconds: int, origin: str) -> Iterator[None]:
    """Gives up after seconds. The timer goes on ringing: a signal that arrives
    while Playwright handles an event is kept for later, and the call that waits
    would wait for ever."""
    rang = False

    def over(*_: object) -> None:
        nonlocal rang
        rang = True
        raise _TooLongError("the picture took too long")

    earlier = signal.signal(signal.SIGALRM, over)
    signal.setitimer(signal.ITIMER_REAL, seconds, 0.5)
    try:
        yield
    except Exception:
        if not rang:
            raise
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, earlier)
    if rang:
        raise refuse(
            codes.APPS_NOT_ANSWERING,
            f"the page with the app in it did not finish within {seconds} seconds",
            field="app",
            value=origin,
            suggestion="Look for a script in the app's page that never ends, then "
            "run the preview again.",
        )


def install_command() -> str:
    """The one command that puts the browser beside this mb. It is run by whoever
    reads the refusal: mb downloads nothing itself."""
    if SOURCE_ROOTS and is_trusted_core(SOURCE_ROOTS[0]):
        # A checkout's own environment has the package, and uv run makes it first.
        root = shlex.quote(str(SOURCE_ROOTS[0]))
        return f"uv --directory {root} run playwright install --only-shell chromium"
    python = shlex.quote(sys.executable)
    return (
        f"uv pip install --python {python} playwright=={PLAYWRIGHT} && "
        f"{python} -m playwright install --only-shell chromium"
    )


def _not_installed(what: str) -> RefusalError:
    return refuse(
        codes.APPS_PREVIEW_NOT_INSTALLED,
        f"mb apps preview takes its pictures with a browser on this machine, and "
        f"{what}. The command below installs it, a download of about 200 MB; mb "
        "downloads nothing itself",
        field="playwright",
        value="not installed",
        suggestion=install_command(),
    )


def _playwright() -> Any:
    try:
        return importlib.import_module("playwright.sync_api")
    except ImportError:
        raise _not_installed("Playwright is not installed") from None


def app_path(name: str, path: str | None) -> str:
    """The shell's address of the app's screen: /apps/<app> and --path."""
    if path is None:
        return f"/apps/{name}"
    plain = path.partition("?")[0]
    if (
        not re.fullmatch(r"/[\x21-\x7e]*", path)
        or path.startswith("//")
        or any(mark in path for mark in ("#", "\\"))
        or any(part in (".", "..") for part in plain.split("/"))
    ):
        raise refuse(
            codes.USAGE_CONFLICT,
            "--path is an address inside the app: it starts with one /, and has no "
            "space, #, backslash or .. part",
            field="--path",
            suggestion=f"mb apps preview {name} --path /",
            exit_code=2,
        )
    return f"/apps/{name}{path}"


def started_origin(name: str, app_origins: str) -> str:
    """Where the running stack was told the app is, held to this machine."""
    given = dict(
        entry.strip().partition("=")[::2]
        for entry in app_origins.split(",")
        if entry.strip()
    )
    example = f"http://{name.replace('_', '-')}.localhost:5174"
    kept = [
        f"--app {other}={origin}"
        for other, origin in given.items()
        if other != name
        and re.fullmatch(r"[a-z0-9_]+", other)
        and local_address(origin)
    ]
    command = " ".join(["mb dev up", *kept, f"--app {name}={example}"])
    if name not in given:
        raise refuse(
            codes.APPS_PREVIEW_NO_ADDRESS,
            f"the running stack was not started with an address of {name} on this "
            "machine",
            field=name,
            suggestion=command,
        )
    origin = given[name]
    if local_address(origin) is None:
        # Never the address itself: a pasted one can hold a password.
        raise refuse(
            codes.APPS_PREVIEW_NOT_LOCAL,
            "mb apps preview opens an app on this machine alone: http on localhost, "
            "127.0.0.1, [::1] or a name under .localhost",
            field="APP_ORIGINS",
            suggestion=command,
        )
    return origin


def stack_addresses(
    name: str, workspace: Workspace, executor: Executor
) -> tuple[str, str]:
    """The stack's own address and the app's, or a refusal."""
    configured = os.environ.get("PUBLIC_BASE_URL", "").rstrip("/")
    if configured and not development_stack(configured):
        raise refuse(
            codes.APPS_PREVIEW_NOT_LOCAL,
            "PUBLIC_BASE_URL names a deployed stack, and mb apps preview is for a "
            "development stack alone",
            field="PUBLIC_BASE_URL",
            suggestion="Run it where mb dev up runs, with PUBLIC_BASE_URL unset.",
        )
    host = name.replace("_", "-")
    stack = marked_stack(
        workspace,
        executor,
        not_local=codes.APPS_PREVIEW_NOT_LOCAL,
        unanswered="Read mb dev logs api, then run the preview again.",
        stopped=f"mb dev up --app {name}=http://{host}.localhost:5174",
    )
    if local_address(stack.url) is None:
        raise refuse(
            codes.APPS_PREVIEW_NOT_LOCAL,
            "the running stack's address is not one of this machine",
            field="stack",
            suggestion="Start it with mb dev up.",
        )
    origin = started_origin(name, stack.app_origins)
    # A browser sends a host's cookies to every port of it.
    if urlsplit(origin).hostname == urlsplit(stack.url).hostname:
        raise refuse(
            codes.APPS_PREVIEW_NOT_LOCAL,
            "the app is on the stack's own host, where the browser would send it "
            "the session cookie: give it a name of its own under .localhost",
            field="APP_ORIGINS",
            suggestion=f"mb dev up --app {name}=http://{host}.localhost:5174",
        )
    return stack.url, origin


def target(origin: str) -> Target:
    address = local_address(origin)
    assert address is not None
    host = urlsplit(origin).hostname
    assert host is not None
    return Target(host, address.port, address.hosts)


def _stack_refused(what: str) -> RefusalError:
    return refuse(
        codes.DEV_REFUSED,
        f"The development stack did not {what}.",
        field="stack",
        suggestion="Read mb dev logs api, then run the preview again.",
    )


def sign_in(url: str, email: str) -> httpx.Client:
    """A dev person's session, through the dev sign-in of a development stack."""
    client = httpx.Client(
        base_url=url,
        headers={"Origin": url},
        timeout=30,
        trust_env=False,
        # The api closes an idle connection after a second.
        limits=httpx.Limits(keepalive_expiry=0.5),
    )
    try:
        answer = client.post("/api/auth/dev/sign-in", json={"email": email})
    except httpx.HTTPError:
        client.close()
        raise _stack_refused("answer the dev sign-in") from None
    if answer.status_code != 200:
        client.close()
        raise _stack_refused(f"sign {email} in, and answered {answer.status_code}")
    return client


def _read(client: httpx.Client, path: str, **parameters: str) -> dict[str, Any]:
    try:
        answer = client.get(path, params=parameters)
        answer.raise_for_status()
        found: dict[str, Any] = answer.json()
    except (httpx.HTTPError, ValueError):
        raise _stack_refused(f"answer {path}") from None
    return found


def holder(admin: httpx.Client, role: str, url: str) -> str:
    """A dev person whom an assignment already gives the role. Nothing here changes
    access: where nobody holds it, the refusal names the command that would."""
    held: list[str] = []
    parameters = {"limit": "200"}
    while True:
        page = _read(admin, "/api/v1/admin/access/assignments", **parameters)
        held += [
            row["email"]
            for row in page["assignments"]
            if row["provider"] == "dev"
            and row["state"] == "active"
            and row["email"]
            and role in row["roles"]
        ]
        if page["next_cursor"] is None:
            break
        parameters["cursor"] = page["next_cursor"]
    if held:
        return min(held, key=lambda email: (email != ADMIN, email))
    listed = _read(admin, "/api/v1/admin/access/roles")
    known = [each["role"] for each in listed["roles"]]
    near = [] if role in known else difflib.get_close_matches(role, known, n=1)
    if near:
        # A misspelt role is never turned into an assignment of its own.
        raise refuse(
            codes.APPS_PREVIEW_NO_HOLDER,
            "nobody on the development stack holds the role, and the project names "
            "no such role",
            field="--role",
            value=role,
            suggestion=f"--role {shlex.quote(near[0])}",
        )
    local = re.sub(r"[^a-z0-9]+", "-", role.lower()).strip("-") or "preview"
    raise refuse(
        codes.APPS_PREVIEW_NO_HOLDER,
        "nobody on the development stack holds the role. A person, or an agent a "
        "person told to, gives it to a dev person with the command below, after "
        f"mb login --scopes access:write --url {url}",
        field="--role",
        value=role,
        suggestion="mb access assignments create --provider dev --email "
        f"{local}@metrics-book.test --role {shlex.quote(role)} --url {url}",
    )


@dataclass(frozen=True)
class Shot:
    width: int
    height: int
    mode: str
    state: State
    png: bytes
    # The shell's facts, then the app frame's and its own frames'.
    shell: Mapping[str, object] | None
    app: tuple[Mapping[str, object] | None, ...]
    classes: tuple[str, ...]
    # The files of fonts the app's frame asked for and did not get, each with why.
    fonts: Mapping[str, str] = field(default_factory=dict)
    # The font families no source of which the app's frame could load.
    faces: tuple[str, ...] = ()
    # The CSS the app's own frames draw with.
    css: str = ""


@dataclass
class Heard:
    """What the pages said on the console, each line once."""

    lines: dict[str, None] = field(default_factory=dict)

    def add(self, text: str, url: str = "") -> None:
        # A page can log without end, and each line costs a search.
        if len(self.lines) >= _CONSOLE_LINES:
            return
        # Cut before it is searched: the search is slow on a very long line.
        line = f"{text[:_CUT_FIRST]} ({url[:_CUT_FIRST]})" if url else text[:_CUT_FIRST]
        line = _shown(_TOKEN.sub("[token]", _QUERY.sub(r"\1", line)), _CONSOLE_CHARS)
        if len(self.lines) < _CONSOLE_LINES:
            self.lines[line] = None


def browser_args(proxy_port: int) -> list[str]:
    """Chromium's switches: every request goes to the proxy, loopback ones too, no
    name is looked up beside it, and nothing leaves by UDP."""
    return [
        f"--proxy-server=http://127.0.0.1:{proxy_port}",
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-background-networking",
        "--dns-prefetch-disable",
    ]


def _launch(api: Any, playwright: "Playwright", proxy_port: int) -> "Browser":
    try:
        return playwright.chromium.launch(headless=True, args=browser_args(proxy_port))
    except api.Error as error:
        said = str(error)
        if "Executable doesn't exist" in said:
            raise _not_installed("its Chromium is not downloaded") from None
        raise _not_installed(f"its Chromium did not start: {said[:300]}") from None


def _closed(api: Any, playwright: Any, browser: "Browser | None", origin: str) -> None:
    """Closes the browser and its driver under a limit of their own: each waits on
    the driver, which the app's page may have broken."""
    with _within(_CLOSE_SECONDS, origin):
        try:
            if browser is not None:
                with suppress(api.Error):
                    browser.close()
        finally:
            if playwright is not None:
                playwright.stop()


def _wait_for_app(api: Any, page: "Page") -> State:
    deadline = time.monotonic() + _FRAME_SECONDS
    while page.query_selector("iframe.app-frame") is None:
        if time.monotonic() > deadline:
            return "no_frame"
        page.wait_for_timeout(100)
    deadline = time.monotonic() + _HELLO_SECONDS
    while time.monotonic() < deadline:
        if page.query_selector("iframe.app-frame[data-silent]") is not None:
            return "silent"
        element = page.query_selector("iframe.app-frame")
        frame = None if element is None else element.content_frame()
        if frame is not None:
            # A frame between two documents has nothing to ask.
            with suppress(api.Error):
                if frame.evaluate("window.__mbPreviewGreeted === true"):
                    return "hello"
        page.wait_for_timeout(100)
    return "silent"


def _settle(api: Any, page: "Page", asked: "set[Request]") -> None:
    started = quiet = time.monotonic()
    while (now := time.monotonic()) - started < _SETTLE_SECONDS:
        if asked:
            quiet = now
        elif now - quiet >= _QUIET_SECONDS:
            break
        page.wait_for_timeout(100)
    for frame in page.frames:
        with suppress(*_unread(api)):
            frame.evaluate("document.fonts.ready.then(() => true)")
    page.wait_for_timeout(200)


def _held(found: object) -> dict[str, Any] | None:
    """A frame's facts, each list cut to what the measuring script would send. The
    script runs in the page's own world, which can answer anything, and what is
    behind a frame is the shell's to say."""
    if not isinstance(found, dict):
        return None
    found.pop("ground_layers", None)
    for name, value in found.items():
        if isinstance(value, list):
            found[name] = value[:_FACTS]
            for fact in found[name]:
                if isinstance(fact, dict):
                    for inner, each in fact.items():
                        if isinstance(each, list):
                            fact[inner] = each[:_LAYERS]
                        elif isinstance(each, dict) and isinstance(
                            each.get("layers"), list
                        ):
                            each["layers"] = each["layers"][:_LAYERS]
    return found


@dataclass(frozen=True)
class _Read:
    """What the frames of one shot answered."""

    # The measuring script's facts of the shell and of the app's frames, None where
    # it could not run.
    shell: Mapping[str, object] | None
    app: tuple[Mapping[str, object] | None, ...] = ()
    classes: tuple[str, ...] = ()
    faces: tuple[str, ...] = ()
    css: str = ""


def _measure(api: Any, page: "Page", script: str, state: State) -> _Read:
    """Asks the shell and the app's frames what they drew."""

    def facts(frame: "Page | Frame") -> dict[str, Any] | None:
        try:
            return _held(frame.evaluate(script, {"op": "measure"}))
        except _unread(api):
            return None

    shell = facts(page)
    element = page.query_selector("iframe.app-frame")
    frame = None if element is None else element.content_frame()
    if state != "hello" or element is None or frame is None:
        return _Read(shell)
    framed: list[Mapping[str, object] | None] = []
    classes: dict[str, None] = {}
    faces: dict[str, None] = {}
    css = ""
    pending = [frame]
    while pending:
        current = pending.pop(0)
        found = facts(current)
        if found is not None and current is frame:
            # What the shell paints behind the frame, where the app paints nothing.
            with suppress(*_unread(api)):
                ground = page.evaluate(script, {"op": "ground", "element": element})
                found["ground_layers"] = ground["layers"][:_LAYERS]
        framed.append(found)
        with suppress(*_unread(api)):
            names = current.evaluate(_CLASSES)
            for name in names if isinstance(names, list) else ():
                if (
                    len(classes) < _CLASS_NAMES
                    and isinstance(name, str)
                    and _CLASS.fullmatch(name)
                ):
                    classes[name] = None
        with suppress(*_unread(api)):
            failed = current.evaluate(_FAILED_FACES)
            for family in failed[:_FONTS] if isinstance(failed, list) else ():
                if len(faces) < _FONTS and isinstance(family, str):
                    faces[_shown(family[:_URL_CHARS].strip("\"'"), 100)] = None
        with suppress(*_unread(api)):
            own = current.evaluate(_OWN_CSS)
            if isinstance(own, str) and len(css) < _CSS_CHARS:
                # A page can put half a character into its CSS, which nothing
                # after this can encode.
                cut = own[: _CSS_CHARS - len(css)]
                css += cut.encode("utf-8", "replace").decode() + "\n"
        pending += current.child_frames
    return _Read(shell, tuple(framed), tuple(classes), tuple(faces), css)


@dataclass(frozen=True)
class _Visit:
    """What every shot of a run shares."""

    api: Any
    browser: "Browser"
    stack: str
    app_origin: str
    address: str
    # As Playwright takes them.
    cookies: list[Any]
    script: str
    gate: Gate
    heard: Heard

    def shot(self, width: int, height: int, mode: Literal["light", "dark"]) -> Shot:
        context = self.browser.new_context(
            viewport={"width": width, "height": height},
            color_scheme=mode,
            reduced_motion="reduce",
            service_workers="block",
            accept_downloads=False,
        )
        try:
            context.add_cookies(self.cookies)
            context.add_init_script(_GREETED % json.dumps(self.stack))

            context.add_init_script(
                _THEMED % (json.dumps(self.stack), json.dumps(mode))
            )
            asked: set[Request] = set()

            def requested(request: "Request") -> None:
                asked.add(request)
                self.gate.seen(request.url)

            def ended(request: "Request") -> None:
                # A function of its own: Playwright writes on a handler, which a
                # set's own method does not take.
                asked.discard(request)

            context.on("request", requested)
            context.on("requestfinished", ended)
            context.on("requestfailed", ended)
            page = context.new_page()
            fonts: dict[str, str] = {}

            def lost(request: "Request", why: str) -> None:
                # A browser draws another font and says nothing, so say it here.
                # The shell's own fonts are not the app's to fix.
                if (
                    len(fonts) < _FONTS
                    and request.resource_type == "font"
                    and request.frame != page.main_frame
                ):
                    address = _QUERY.sub(r"\1", request.url[:_CUT_FIRST])
                    fonts.setdefault(
                        _shown(address, _URL_CHARS), _shown(why, _URL_CHARS)
                    )

            def failed(request: "Request") -> None:
                lost(request, request.failure or "the request failed")

            def answered(response: "Response") -> None:
                if response.status >= 400:
                    lost(response.request, f"HTTP {response.status}")

            page.on("requestfailed", failed)
            page.on("response", answered)
            page.on("websocket", lambda socket: self.gate.seen(socket.url))
            page.on(
                "console",
                lambda said: (
                    self.heard.add(said.text, str(said.location.get("url", "")))
                    if said.type == "error"
                    else None
                ),
            )
            page.on("pageerror", lambda error: self.heard.add(str(error)))
            try:
                page.goto(self.stack + self.address, timeout=30_000)
                state = _wait_for_app(self.api, page)
                _settle(self.api, page, asked)
                png = page.screenshot(animations="disabled")
            except self.api.Error as error:
                raise _stack_refused(
                    f"show the page at {size_name(width, height)} {mode}: "
                    f"{_shown(str(error).partition(chr(10))[0], 200)}"
                ) from None
            read = _measure(self.api, page, self.script, state)
            return Shot(
                width,
                height,
                mode,
                state,
                png,
                read.shell,
                read.app,
                read.classes,
                fonts,
                read.faces,
                read.css,
            )
        finally:
            # A driver the deadline cut off has closed it already.
            with suppress(self.api.Error):
                context.close()


@cache
def promised_classes() -> frozenset[str]:
    """The kit classes /brand/app.css promises an app (packages/kit/promise.yml)."""
    path = ASSETS / "kit/promise.yml"
    document: Any = parse_yaml(path.name, path.read_text(encoding="utf-8"))
    return frozenset(document["classes"])


def findings(
    shots: Sequence[Shot],
    colours: Mapping[str, Mapping[str, str]],
    label: str,
    origin: str,
) -> list[dict[str, object]]:
    """What the shots show, in the page preview's words and codes. The app's own are
    errors, the shell's are information, and a class is a warning."""
    found: dict[tuple[object, ...], dict[str, object]] = {}

    def add(each: Measurement, *key: object, severity: str | None = None) -> None:
        line = {
            name: _shown(value, _FINDING_CHARS) if isinstance(value, str) else value
            for name, value in each.to_json().items()
        }
        if severity is not None:
            line["severity"] = severity
        found.setdefault(key or (each.size, each.mode, each.code, each.field), line)

    for shot in shots:
        size = size_name(shot.width, shot.height)
        roles = Roles(colours[shot.mode])
        for index, facts in enumerate((shot.shell, *shot.app)):
            measured: list[Measurement] | None = None
            if facts is not None:
                # A page can hand back facts no page of ours would.
                with suppress(
                    ArithmeticError, AttributeError, LookupError, TypeError, ValueError
                ):
                    measured = [
                        *(
                            each
                            for each in text_findings(facts, roles, size, shot.mode)
                            if each.code == codes.KIT_RENDER_CONTRAST
                        ),
                        *(
                            each
                            for each in layout_findings(
                                facts, shot.width, size, shot.mode
                            )
                            if each.code == codes.KIT_RENDER_OVERFLOW
                        ),
                    ]
            if measured is None:
                name = "the shell" if index == 0 else f"the app's frame {index}"
                add(
                    Measurement(
                        codes.KIT_RENDER_ERROR,
                        size,
                        shot.mode,
                        name,
                        UNMEASURED,
                        f"The measuring script could not run in {name} at {size} "
                        f"{shot.mode}; nothing in it was checked.",
                        "Run it again; a frame that navigated away during the shot "
                        "is the usual cause.",
                        PROJECT,
                    )
                )
                continue
            for each in measured:
                add(each)
        if shot.state == "silent":
            add(
                Measurement(
                    codes.APPS_NOT_ANSWERING,
                    size,
                    shot.mode,
                    "app",
                    origin,
                    f"{label} isn't answering: no hello in 10 seconds.",
                    f"Run the app at {origin}. Its page says hello before its load "
                    "ends, and its frame-ancestors names this stack.",
                    PROJECT,
                ),
                "silent",
            )
        if shot.state == "no_frame":
            add(
                Measurement(
                    codes.APPS_PREVIEW_NO_FRAME,
                    size,
                    shot.mode,
                    "app",
                    None,
                    "The shell drew no frame of the app.",
                    f"Read {size}-{shot.mode}.png: it shows what the shell said, "
                    "such as no access or a paused app.",
                    PROJECT,
                ),
                "no_frame",
            )
        lost = ", ".join(
            f"{file} ({why})" for file, why in list(shot.fonts.items())[:3]
        )
        for family in shot.faces:
            add(
                Measurement(
                    codes.APPS_PREVIEW_FONT_MISSING,
                    size,
                    shot.mode,
                    "font",
                    family,
                    f"The font {family} did not load in the app's frame, so the "
                    "browser drew another one without saying. "
                    + (
                        f"Font files that failed in this frame: {lost}. "
                        if lost
                        else ""
                    )
                    + "A file that is no font the browser reads counts too.",
                    "Let the page's Content-Security-Policy load fonts from where "
                    "they are. The project's fonts answer the origin the stack was "
                    f"started with, {origin}.",
                    PROJECT,
                ),
                "font",
                family,
            )
        promised = promised_classes()
        for name in shot.classes:
            if name in promised:
                continue
            near = difflib.get_close_matches(name, promised, n=1, cutoff=0)
            add(
                Measurement(
                    codes.STYLES_CLASS_UNKNOWN,
                    size,
                    shot.mode,
                    f".{name}",
                    name,
                    "/brand/app.css does not promise this class, so it may draw "
                    "nothing in the project's colours.",
                    f".{near[0]}",
                    PROJECT,
                ),
                "class",
                name,
                severity="warning",
            )
    told = list(found.values())
    if len(told) > _FINDINGS:
        told = sorted(told, key=lambda each: each["severity"] != "error")[:_FINDINGS]
    return told


def typed_colours(shots: Sequence[Shot], palette: Palette) -> list[dict[str, object]]:
    """Each colour the app's CSS holds by hand, with the token nearest it: a hint,
    since the look of an app is its maker's. It will not follow the project's."""
    found: dict[tuple[str, str, str], dict[str, object]] = {}
    for css in dict.fromkeys(shot.css for shot in shots):
        for each in sheet_declarations(css[:_CSS_CHARS]):
            # A token's fallback is what a token is for, and a function that holds
            # a token is no colour typed by hand. Cut first: the patterns are slow
            # on a long value.
            value = _URL.sub("", each.value[:_VALUE_CHARS])
            value = VARIABLE.sub("\x00", value)
            colours = [
                match.group()
                for pattern in (HEX, FUNCTION)
                for match in pattern.finditer(value)
                if "\x00" not in match.group()
            ]
            if _COLOURED.search(each.property):
                colours += NAMED.findall(value.lower())
            for written_as in colours:
                colour = written_as
                opaque = True
                if rgb := _RGB.fullmatch(written_as):
                    red, green, blue = (
                        min(int(part), 255) for part in rgb.groups()[:3]
                    )
                    alpha = rgb.group(4)
                    if alpha is not None and alpha.strip("0.") == "":
                        continue
                    opaque = alpha is None or alpha.strip("0.") == "1"
                    colour = f"#{red:02x}{green:02x}{blue:02x}"
                selector = _shown(each.selector, 200)
                name = _shown(each.property, 60)
                if len(found) < _TYPED:
                    found[(selector, name, colour)] = {
                        "selector": selector,
                        "property": name,
                        "value": _shown(colour, 100),
                        "token": nearest_role(palette, colour)
                        if palette and opaque
                        else None,
                    }
    return list(found.values())


def refusals(found: Sequence[Mapping[str, object]]) -> tuple[Refusal, ...]:
    """The errors among the findings, each once."""
    refused: dict[tuple[object, ...], Refusal] = {}
    for each in found:
        if each["severity"] != "error":
            continue
        value = each["value"]
        refused.setdefault(
            (each["code"], each["field"], value),
            Refusal(
                str(each["code"]),
                str(each["field"]),
                value if isinstance(value, str | float | int) else None,
                str(each["rule"]),
                None if each["suggestion"] is None else str(each["suggestion"]),
            ),
        )
    return tuple(refused.values())


def _folder(root: Path, app: str) -> int:
    """The app's folder of pictures as a descriptor, emptied of earlier ones. No
    step follows a link, and the two folders are kept to their owner."""
    current = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for index, part in enumerate((*FOLDER.parts, app)):
            with suppress(FileExistsError):
                os.mkdir(part, dir_fd=current)
            try:
                inside = os.open(
                    part,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=current,
                )
            except OSError:
                shown = "/".join((*FOLDER.parts, app)[: index + 1])
                raise refuse(
                    codes.FILESYSTEM,
                    "a step to the pictures is a link or no folder",
                    field=shown,
                    suggestion=f"rm {shown}",
                ) from None
            os.close(current)
            current = inside
            if index >= len(FOLDER.parts) - 1:
                os.fchmod(current, 0o700)
        for entry in os.listdir(current):
            if _PICTURE.fullmatch(entry):
                os.unlink(entry, dir_fd=current)
    except BaseException:
        os.close(current)
        raise
    return current


def _written(folder: int, name: str, data: bytes) -> None:
    # A new file only: a link put under the name since the folder was emptied is
    # refused, never written through.
    descriptor = os.open(
        name,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
        dir_fd=folder,
    )
    with os.fdopen(descriptor, "wb") as file:
        file.write(data)


@dataclass(frozen=True)
class Preview:
    url: str
    stack: str
    origin: str
    signed_in_as: str
    pictures: list[dict[str, object]]
    findings: list[dict[str, object]]
    console_errors: list[str]
    blocked: list[dict[str, object]]
    # Hints only: they refuse nothing.
    # None where they could not be read.
    typed_colours: list[dict[str, object]] | None

    def details(self) -> dict[str, object]:
        return asdict(self)


def _broke_off(origin: str, error: Exception) -> RefusalError:
    """The page chooses what reaches the driver, and a driver it has broken fails
    wherever it is called next, the closing included. Never the message, which can
    hold the page's own text."""
    return refuse(
        codes.APPS_NOT_ANSWERING,
        "the browser run broke off while it showed the app's page "
        f"({type(error).__name__})",
        field="app",
        value=origin,
        suggestion="Run it again. If it breaks off again, look in the app's page "
        "for a script that floods the console or returns very deep values.",
    )


def _hints(
    shots: Sequence[Shot], palette: Palette, origin: str
) -> list[dict[str, object]] | None:
    """The colours typed by hand, or None where the app's CSS could not be read in
    time: a hint ends no run."""
    try:
        with _within(_HINT_SECONDS, origin):
            return typed_colours(shots, palette)
    except Exception:
        return None


def preview(
    root: Path,
    declared: AppFile,
    workspace: Workspace,
    executor: Executor,
    *,
    role: str | None = None,
    path: str | None = None,
) -> Preview:
    api = _playwright()
    address = app_path(declared.name, path)
    stack, origin = stack_addresses(declared.name, workspace, executor)
    _, palette = resolve_project(root)
    colours: dict[str, Mapping[str, str]] = dict(palette)
    script = (ASSETS / "kit/kit_measure.js").read_text(encoding="utf-8")
    gate = Gate([target(stack), target(origin)])
    heard = Heard()
    admin = sign_in(stack, ADMIN)
    person = admin
    try:
        email = ADMIN if role is None else holder(admin, role, stack)
        if email != ADMIN:
            person = sign_in(stack, email)
        cookies = [
            {
                "name": cookie.name,
                "value": cookie.value,
                "url": stack,
                "httpOnly": True,
                "sameSite": "Lax",
            }
            for cookie in person.cookies.jar
        ]
        try:
            with Proxy(gate) as proxy:
                playwright, browser = None, None
                try:
                    playwright = api.sync_playwright().start()
                    browser = _launch(api, playwright, proxy.port)
                    visit = _Visit(
                        api,
                        browser,
                        stack,
                        origin,
                        address,
                        cookies,
                        script,
                        gate,
                        heard,
                    )
                    folder = _folder(root, declared.name)
                    try:
                        shots: list[Shot] = []
                        pictures: list[dict[str, object]] = []
                        for width, height in SIZES:
                            for mode in ("light", "dark"):
                                # A project that offers one mode draws that one alone.
                                if mode not in colours:
                                    continue
                                with _within(_SHOT_SECONDS, origin):
                                    shot = visit.shot(width, height, mode)
                                file = f"{size_name(width, height)}-{mode}.png"
                                _written(folder, file, shot.png)
                                shots.append(shot)
                                pictures.append(
                                    {
                                        "file": (
                                            FOLDER / declared.name / file
                                        ).as_posix(),
                                        "size": size_name(width, height),
                                        "mode": mode,
                                        "app": shot.state,
                                    }
                                )
                    finally:
                        os.close(folder)
                finally:
                    _closed(api, playwright, browser, origin)
        except RefusalError:
            raise
        except Exception as error:
            raise _broke_off(origin, error) from None
    finally:
        # The session ends with the run.
        for client in {admin, person}:
            with suppress(httpx.HTTPError):
                client.post("/api/auth/sign-out", json={})
            client.close()
    # What a page sent is compared here, so it is under a deadline too.
    try:
        with _within(_SHOT_SECONDS, origin):
            found = findings(shots, colours, str(declared.document["label"]), origin)
    except RefusalError:
        raise
    except Exception as error:
        raise _broke_off(origin, error) from None
    typed = _hints(shots, palette, origin)
    return Preview(
        stack + address,
        stack,
        origin,
        email,
        pictures,
        found,
        list(heard.lines),
        [asdict(each) for each in gate.blocked()],
        typed,
    )


def text(made: Preview) -> str:
    """The same answer for a person, a line for each thing."""
    lines = [f"Pictures of {made.url}, signed in as {made.signed_in_as}:"]
    lines += [f"  {each['file']}" for each in made.pictures]
    if made.findings:
        lines.append("Findings:")
        lines += [
            f"  {each['severity']} {each['code']} {each['size']}-{each['mode']} "
            f"{each['field']}: {each['rule']} {each['suggestion'] or ''}".rstrip()
            for each in made.findings
        ]
    if made.blocked:
        lines.append("Blocked, so the pictures were taken without:")
        lines += [
            f"  {each['scheme']} {each['host']}:{each['port']}{each['path']}"
            for each in made.blocked
        ]
    if made.typed_colours is None:
        lines.append("The app's CSS could not be read for colours typed by hand.")
    elif made.typed_colours:
        lines.append("Colours typed by hand, which will not follow the project's:")
        lines += [
            f"  {each['selector']} {each['property']}: {each['value']}"
            + (f" (nearest {each['token']})" if each["token"] else "")
            for each in made.typed_colours
        ]
    if made.console_errors:
        lines.append("Console errors:")
        lines += [f"  {line}" for line in made.console_errors]
    return "\n".join(lines)
