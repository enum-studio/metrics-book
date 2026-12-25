"""The navigation in the kit render (`mb shell preview`), in the render child.

docs/specs/2026-12-23-parts-and-templates.md, D8. The child opens the app's own
front page at PUBLIC_BASE_URL with the preview account's credential, opens the
drawer below 1024 px, and asks what the navigation was given, where Tab goes and
what Enter opens. The worker decides (metrics_book.kit.nav_render).

The project's script is untrusted. It runs in the sandboxed frame the app gives
it, under that frame's policy, and what the page around it may ask is a list of
its own here (AppRequests): the app's static files, the public brand files, the
shell answer, and the counts the shell names. Everything else of this origin is
left unanswered and never reaches the api; another origin fails the shot.
"""

import json
import os
import re
import signal
import threading
import time
from collections.abc import Callable, Mapping
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from playwright.sync_api import Error as BrowserError
from playwright.sync_api import Page, Request, Route

from metrics_book.kit.nav_render import (
    COUNT_ANSWER,
    COUNT_DATASET,
    COUNT_DEFINITION,
    COUNT_METRIC,
    MANY,
    OWN,
    SCENES,
    WIDE,
    badges,
    scene_shell,
    wanted,
)
from metrics_book_runner.jobs.kit_preview import Worlds, measure_frames, settle
from metrics_book_runner.jobs.report_previews import (
    ACCOUNT,
    BRAND_FONT,
    BrowserRequests,
    font_refused,
    public_origin,
    wait_for_fonts,
)

# Ships in this package, so it is the image's own copy.
PROBE = Path(__file__).resolve().parent / "nav_measure.js"
# Where the navigation is drawn (apps/web/src/shell/nav.tsx, nav-none.tsx and
# nav-frame/own.tsx): the column or the bar, and the drawer below 1024 px.
BESIDE = (
    'aside.navigation-sidebar[aria-label="Navigation"], '
    'header.navigation-sidebar[aria-label="Navigation"]'
)
DRAWER = 'dialog[open][aria-label="Navigation"]'
MENU_BUTTON = "Open the navigation"
# What the host shows of a drawing: its frame, and that the script has drawn. The
# host keeps a note while a script starts (nav-frame/hang.ts).
STATE = """within => {
    const box = document.querySelector(within);
    const outer = box?.querySelector("iframe[data-nav-frame]") ?? null;
    const inner = outer?.contentDocument?.querySelector("iframe") ?? null;
    return {
        box: box !== null,
        frame: outer !== null,
        drawn: inner !== null && sessionStorage.getItem("mb-nav-starting") === null,
        controls: box?.querySelectorAll("a[href], button").length ?? 0,
    };
}"""
GIVEN = "JSON.stringify({entries: Anfra.nav.entries, tools: Anfra.nav.tools})"
# The app counts 20 s for the frame to load, 10 for the script to start and 2 to
# draw; a slow machine gets as long again.
DRAWS_WITHIN_SECONDS = 60
QUIET_SECONDS = 0.5
KEYS_SECONDS = 90
OPENS_WITHIN_SECONDS = 2.5
# After an entry has opened, its screen may take the focus this long.
RESTS_WITHIN_SECONDS = 3
# How long the navigation may stand without a frame before it is ours: while the
# app's code loads, and where it stood before (a drawer that opens again).
COMES_WITHIN_SECONDS = 8
RETURNS_WITHIN_SECONDS = 2
TABS_IN = 40
UNTRIED = "untried"
# A script that never returns holds the whole page in this browser: no call into
# it comes back and its timers stop. So a world of the preview's own, which no
# script of the page can see or call, beats twice a second, and a page silent for
# the limit has its browser ended, which releases the call.
WATCH_WORLD = "mb-watch"
BEAT_NAME = "mbBeat"
BEAT = f"if (window === top) setInterval(() => {BEAT_NAME}(''), 500)"
# How long the page may be silent, where the worker sends no other limit.
SCRIPT_SECONDS = 5

ASSET = re.compile(r"/assets/[A-Za-z0-9_.-]+\.(?:js|css|woff2|woff|svg|png)")
BRAND = re.compile(
    r"/brand/(?:brand\.json|look\.css|palette\.css"
    r"|[A-Za-z0-9_-]+\.(?:svg|png|webp|jpg|jpeg|ico))"
)
METRIC = re.compile(r"/api/v1/metrics/([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)")
UNANSWERED = object()


class AppRequests(BrowserRequests):
    """What the app's front page may ask, and who answers.

    The account is the preview's own: no session exists, so the child answers who
    it is and that it views as nobody. In the scene with 40 entries it also
    answers their count, which is no project's.
    """

    def __init__(
        self, origin: str, token: str, assets: Path, public: str, scene: str, theme: str
    ) -> None:
        super().__init__(origin, token, assets, (), "nav")
        if scene not in SCENES:
            raise ValueError("preview_render_failed")
        self.public = public_origin(public)
        self.scene = scene
        self.theme = theme
        # The dataset and metric of each count the shell names.
        self.counts: set[tuple[str, str]] = set()
        self.own = False
        self.shelled = False
        self.answered = time.monotonic()

    def superseded(self, method: str, value: str, failure: str | None) -> bool:
        """The app cancels a read it no longer needs; a refused route fails as
        net::ERR_FAILED."""
        url = urlsplit(value)
        return (
            failure == "net::ERR_ABORTED"
            and url.scheme + "://" + url.netloc == self.public
        )

    def handle(self, route: Route) -> None:
        try:
            self._handle(route)
        finally:
            self.answered = time.monotonic()

    def _handle(self, route: Route) -> None:
        request = route.request
        url = urlsplit(request.url)
        if request.url in self.lock:
            super().handle(route)
            return
        if not self.public or url.scheme + "://" + url.netloc != self.public:
            self.block(request.url)
            route.abort()
            return
        answer = self.answer(request, url.path)
        if answer is not UNANSWERED:
            route.fulfill(
                status=200, content_type="application/json", body=json.dumps(answer)
            )
            return
        source = self.source(request, url.path, url.query)
        if source is None:
            # Left open: the screen beside the navigation shows it is loading.
            return
        response = self.fetch(route, request, url=self.origin + source)
        required = source.startswith("/app-preview") or source == "/api/v1/shell"
        if (
            300 <= response.status < 400
            or font_refused(url.path, response)
            or (required and response.status != 200)
        ):
            self.block(request.url)
            response.dispose()
            route.abort()
            return
        if source == "/api/v1/shell":
            shell = scene_shell(response.json(), self.scene)
            self.counts = badges(shell)
            nav = (shell.get("parts") or {}).get("nav") or {}
            self.own = isinstance(nav.get("code"), dict)
            self.shelled = True
            route.fulfill(
                status=200,
                headers={
                    name: value
                    for name, value in response.headers.items()
                    if name.startswith("x-")
                }
                | {"content-type": "application/json", "cache-control": "no-store"},
                body=json.dumps(shell),
            )
        else:
            route.fulfill(response=response)
        response.dispose()

    def answer(self, request: Request, path: str) -> object:
        """What the child answers itself, or UNANSWERED."""
        if request.method == "GET" and path == "/api/v1/me":
            return {
                "kind": "service_account",
                "id": ACCOUNT,
                "name": "Preview",
                "email": "",
                "theme": self.theme,
                "may_admin": False,
                "may_open_secrets": False,
                "access_version": "preview",
            }
        if request.method == "GET" and path == "/api/auth/impersonation/context":
            return None
        if self.scene == MANY:
            if (
                request.method == "GET"
                and path == f"/api/v1/metrics/{COUNT_DATASET}.{COUNT_METRIC}"
            ):
                return COUNT_DEFINITION
            if (
                request.method == "POST"
                and path == "/api/v1/query"
                and queried(request) == COUNT_DATASET
            ):
                return COUNT_ANSWER
        return UNANSWERED

    def source(self, request: Request, path: str, query: str) -> str | None:
        """The api's path for a request on the list, or None. Every path is plain:
        an encoded form, a dot segment or a query is a look-alike."""
        if path != unquote(path) or ".." in path or "\\" in path or query:
            return None
        if request.method == "POST":
            return (
                path
                if path == "/api/v1/query"
                and queried(request) in {dataset for dataset, _ in self.counts}
                else None
            )
        if request.method != "GET":
            return None
        if path == "/":
            return "/app-preview"
        if path == "/nav-frame":
            return "/app-preview/nav-frame"
        if ASSET.fullmatch(path):
            return "/app-preview" + path
        metric = METRIC.fullmatch(path)
        if (
            path == "/api/v1/shell"
            or BRAND.fullmatch(path)
            or re.fullmatch(BRAND_FONT, path)
            or (metric is not None and (metric[1], metric[2]) in self.counts)
        ):
            return path
        return None


def queried(request: Request) -> str | None:
    """The dataset a query names, from its body."""
    try:
        body = json.loads(request.post_data or "null")
    except (ValueError, RecursionError):
        return None
    dataset = body.get("dataset") if isinstance(body, dict) else None
    return dataset if isinstance(dataset, str) else None


def end_browser(browser: int) -> None:
    """Kills the browser with its renderers, which share its process group."""
    # It may have gone by itself meanwhile.
    with suppress(ProcessLookupError):
        group = os.getpgid(browser)
        if group == os.getpgid(0):
            os.kill(browser, signal.SIGKILL)
        else:
            os.killpg(group, signal.SIGKILL)


class Watch:
    """Ends the browser of a page that has stopped answering while armed: while
    the project's own script is what draws."""

    def __init__(self, page: Page, seconds: float, armed: Callable[[], bool]) -> None:
        browser = page.context.browser
        if browser is None:
            raise ValueError("preview_render_failed")
        processes = browser.new_browser_cdp_session()
        listed = processes.send("SystemInfo.getProcessInfo")["processInfo"]
        processes.detach()
        self.browser = next(
            int(each["id"]) for each in listed if each["type"] == "browser"
        )
        session = page.context.new_cdp_session(page)
        session.on("Runtime.bindingCalled", self.heard)
        session.send("Runtime.enable")
        session.send(
            "Runtime.addBinding",
            {"name": BEAT_NAME, "executionContextName": WATCH_WORLD},
        )
        session.send("Page.enable")
        session.send(
            "Page.addScriptToEvaluateOnNewDocument",
            {"source": BEAT, "worldName": WATCH_WORLD},
        )
        self.seconds = seconds
        self.armed = armed
        self.ended = False
        self.last = time.monotonic()
        self.done = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def heard(self, event: dict[str, Any]) -> None:
        if event.get("name") == BEAT_NAME:
            self.last = time.monotonic()

    def run(self) -> None:
        while not self.done.wait(0.25):
            if not self.armed():
                self.last = time.monotonic()
            elif time.monotonic() - self.last > self.seconds:
                self.ended = True
                end_browser(self.browser)
                return

    def stop(self) -> None:
        self.done.set()
        self.thread.join()


class NavDrawing:
    """One shot of the navigation: how it is drawn, and what is asked of it."""

    def __init__(self, target: dict[str, Any]) -> None:
        self.scene = str(target["scene"])
        self.theme = str(target["theme"])
        self.wide = int(target["width"]) >= WIDE
        self.touch = not self.wide
        self.keys = target.get("keys") is True
        self.within = BESIDE if self.wide else DRAWER
        # What a script threw and nothing caught, wherever it ran.
        self.thrown: list[str] = []
        self.drawn = ""
        self.policy: AppRequests | None = None
        self.seconds = float(target.get("script_seconds", SCRIPT_SECONDS))
        self.watch: Watch | None = None
        self.closed = False

    def opened(self, page: Page) -> None:
        """Before the app is asked for: the watch is in every document from it."""
        # A page that closed beats no more; one that cannot close is still watched.
        page.on("close", self.gone)
        self.watch = Watch(
            page,
            self.seconds,
            lambda: not self.closed and self.policy is not None and self.policy.own,
        )

    def gone(self, page: Page) -> None:
        self.closed = True

    @property
    def unfinished(self) -> bool:
        """Whether the script held the page so long that its browser was ended."""
        return self.watch is not None and self.watch.ended

    def close(self) -> None:
        if self.watch is not None:
            self.watch.stop()

    def requests(
        self, api: str, token: str, assets: Path, public: str
    ) -> BrowserRequests:
        self.policy = AppRequests(api, token, assets, public, self.scene, self.theme)
        return self.policy

    def draw(self, page: Page, remaining: Callable[[int], float]) -> None:
        """Waits until the navigation is drawn, the project's or ours."""
        self.quiet(page, remaining)
        if not self.wide:
            self.open_drawer(page, remaining)
        self.drawn = self.settled(page, remaining)
        self.quiet(page, remaining)
        wait_for_fonts(page, remaining(30000))
        settle(page)
        # A script may draw and then throw.
        self.drawn = self.settled(page, remaining)

    def open_drawer(self, page: Page, remaining: Callable[[int], float]) -> None:
        page.get_by_role("button", name=MENU_BUTTON).click(timeout=remaining(30000))

    def quiet(self, page: Page, remaining: Callable[[int], float]) -> None:
        """Until the shell has answered and nothing was asked for half a second."""
        policy = self.policy
        assert policy is not None
        while not policy.shelled or time.monotonic() - policy.answered < QUIET_SECONDS:
            page.wait_for_timeout(min(100, remaining(100)))

    def settled(self, page: Page, remaining: Callable[[int], float]) -> str:
        assert self.policy is not None
        started = time.monotonic()
        seen = False
        comes = RETURNS_WITHIN_SECONDS if self.drawn else COMES_WITHIN_SECONDS
        while time.monotonic() - started < DRAWS_WITHIN_SECONDS:
            state = page.evaluate(STATE, self.within)
            if self.policy.own:
                if state["drawn"]:
                    return "own"
                seen = seen or state["frame"]
                # Ours after the frame has gone, or where none ever came.
                gone = not state["frame"] and (
                    seen or time.monotonic() - started > comes
                )
                if gone and state["controls"] > 0:
                    return "ours"
            elif state["controls"] > 0:
                return "ours"
            page.wait_for_timeout(min(100, remaining(100)))
        raise self.not_settled(state)

    def not_settled(self, state: Mapping[str, Any]) -> ValueError:
        """The failure with what the preview saw. The line goes first among the
        console's, which travel to the finding, and into a note on the error."""
        assert self.policy is not None
        saw = (
            f"The preview waited {DRAWS_WITHIN_SECONDS} s and saw: the navigation's "
            f"place {'there' if state.get('box') else 'missing'}; a drawing's frame "
            f"{'there' if state.get('frame') else 'absent'}; "
            f"{state.get('controls', 0)} links and buttons; "
            f"{'the project drawing' if self.policy.own else 'our navigation'} "
            f"expected; {len(self.thrown)} script errors; "
            f"{len(getattr(self.policy, 'blocked', []))} requests refused"
        )
        self.thrown.insert(0, saw)
        error = ValueError("preview_did_not_settle")
        error.add_note("\n".join(self.thrown))
        return error

    def measure(self, page: Page, script: str) -> dict[str, Any]:
        """The facts of the shot, after its picture is taken."""
        assert self.policy is not None
        own = self.policy.own
        nav: dict[str, Any] = {"drawn": self.drawn, "thrown": self.thrown}
        facts: dict[str, Any] = {"frames": [], "nav": nav}
        try:
            facts["frames"] = measure_frames(
                page, script, within=self.within, through=True
            )
            if own and self.drawn != "own":
                return facts
            self.use(page, nav)
        except BrowserError:
            # A script that throws while it is used takes its frame with it.
            if not own or not self.fell(page):
                raise
            nav.update(drawn="ours", stopped=True)
            return facts
        if own and self.fell(page):
            nav.update(drawn="ours", stopped=True)
        return facts

    def fell(self, page: Page) -> bool:
        """Whether ours stands now where the project's drawing stood."""
        try:
            page.wait_for_timeout(200)
            if not self.wide and page.locator(DRAWER).count() == 0:
                self.open_drawer(page, float)
            return self.settled(page, float) == "ours"
        except (BrowserError, ValueError):
            return False

    def use(self, page: Page, nav: dict[str, Any]) -> None:
        """What the navigation was given, and what the keyboard does in it."""
        deadline = time.monotonic() + KEYS_SECONDS
        asked = Asked(
            page, PROBE.read_text(), own=self.drawn == "own", within=self.within
        )
        try:
            nav["touch"] = asked.run("touch") is True if self.touch else None
            items = asked.items(menu=not self.wide)
            nav["wanted"] = items
            nav["standing"] = asked.run("standing", wanted=items)
            if self.scene == OWN:
                nav["stops"] = asked.walk(items)
                if self.keys:
                    nav["opened"], nav["unfinished"] = self.press(
                        page, asked, items, deadline
                    )
        finally:
            asked.close()

    def press(
        self,
        page: Page,
        asked: "Asked",
        items: list[dict[str, Any]],
        deadline: float,
    ) -> tuple[list[bool | None], int]:
        """Whether Enter opens each item: a person's own key, on the element that
        stands for it. None where it could not be tried: it has no address, it is
        not drawn any more, or it was open already."""
        opened: list[bool | None] = [None] * len(items)
        left = 0
        # What is open now goes last: by then something else is.
        order = sorted(
            range(len(items)), key=lambda index: bool(items[index]["current"])
        )
        for index in order:
            item = items[index]
            if not item["href"]:
                continue
            if time.monotonic() > deadline:
                left += 1
                continue
            before = page.url
            answer = self.opens(page, asked, item)
            if answer is False:
                # A screen that came late may have taken the focus, and the key.
                answer = page.url != before or self.opens(page, asked, item) or False
            if answer == UNTRIED:
                left += 1
            elif answer is None or isinstance(answer, bool):
                opened[index] = answer
        return opened, left

    def opens(
        self, page: Page, asked: "Asked", item: dict[str, Any]
    ) -> bool | str | None:
        """Whether Enter opens this item: None where there is nothing to press, and
        UNTRIED where the keyboard did not get into the navigation."""
        if not self.wide and page.locator(DRAWER).count() == 0:
            self.open_drawer(page, float)
            self.settled(page, float)
            asked.renew()
        before = page.url
        if unquote(urlsplit(before).path) == unquote(urlsplit(item["href"]).path):
            return None
        if not asked.enter(back=self.wide):
            return UNTRIED
        if asked.run("focus", item=item) is not True:
            return None
        page.keyboard.press("Enter")
        until = time.monotonic() + OPENS_WITHIN_SECONDS
        while page.url == before and time.monotonic() < until:
            page.wait_for_timeout(50)
        opened = page.url != before
        self.rest(page)
        return opened

    def rest(self, page: Page) -> None:
        """Until the host has sent the navigation again, the script has drawn it,
        and the screen that opened has asked for nothing for half a second. A
        screen that never rests holds up no key."""
        assert self.policy is not None
        until = time.monotonic() + RESTS_WITHIN_SECONDS
        page.wait_for_timeout(150)
        while (
            time.monotonic() - self.policy.answered < QUIET_SECONDS
            and time.monotonic() < until
        ):
            page.wait_for_timeout(50)


class Asked:
    """The probe, in the frame the navigation is drawn in."""

    def __init__(self, page: Page, probe: str, *, own: bool, within: str) -> None:
        self.page = page
        self.probe = probe
        self.own = own
        self.around = within
        self.within = "" if own else within
        self.worlds = Worlds(page)

    @property
    def frame(self) -> str:
        """The app's page, the frame the host fills and, last, the drawing's."""
        order = self.worlds.order
        if not self.own:
            return order[0]
        if len(order) < 3:
            raise BrowserError("the drawing has no frame")
        return order[-1]

    def run(self, op: str, **options: Any) -> Any:
        return self.worlds.run(
            self.frame, self.probe, {"op": op, "within": self.within, **options}
        )

    def renew(self) -> None:
        """A drawer that opens again holds frames of its own."""
        self.close()
        self.worlds = Worlds(self.page)

    def close(self) -> None:
        self.worlds.detach()

    def items(self, *, menu: bool = False) -> list[dict[str, Any]]:
        """What the navigation holds: the object the drawing was given, read in the
        script's own world, or the links of ours."""
        if not self.own:
            links = self.run("links")
            return links if isinstance(links, list) else []
        session, _ = self.worlds.worlds[self.frame]
        answer = self.worlds.value(
            session.send(
                "Runtime.evaluate",
                {
                    "expression": GIVEN,
                    "contextId": self.worlds.defaults[self.frame],
                    "returnByValue": True,
                },
            )
        )
        return wanted(json.loads(answer), menu=menu)

    def holds(self) -> bool:
        """Whether the focus is in the drawing. Its own document cannot say so: it
        keeps its active element after the focus has left, so the documents around
        it are asked, the nearest first. One that is gone raises."""
        if not self.own:
            return True
        within = self.around
        first, outer = self.worlds.order[0], self.worlds.parents.get(self.frame)
        around = [(first, within)]
        if outer is not None and outer != first:
            around.insert(0, (outer, ""))
        return all(
            self.worlds.run(frame, self.probe, {"op": "holds", "within": box}) is True
            for frame, box in around
        )

    def active(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        """Where the focus is. It crosses into another frame a moment after the
        key, so a miss is asked again."""
        for wait in (0, 30, 60):
            if wait:
                self.page.wait_for_timeout(wait)
            spot = self.run("active", wanted=items)
            if isinstance(spot, dict) and spot.get("inside") is True and self.holds():
                return spot
        return {}

    def walk(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Every stop Tab makes in the navigation, once around."""
        stops: list[dict[str, Any]] = []
        for turn in range(3 * len(items) + TABS_IN):
            # The drawer may have the focus on its first control already.
            if turn:
                self.page.keyboard.press("Tab")
            spot = self.active(items)
            if not spot:
                if stops:
                    break
                continue
            if stops and spot["at"] == stops[0]["at"]:
                break
            stops.append(spot)
        return stops

    def enter(self, *, back: bool) -> bool:
        """Puts the focus in the navigation with Tab, as a person does: the host
        counts a key in the drawing only from someone who came in that way
        (apps/web/src/pages/blocks/custom/bridge.ts, hearPresses)."""
        if not self.own:
            return True
        if self.active([]):
            return True
        for _ in range(TABS_IN):
            self.page.keyboard.press("Shift+Tab" if back else "Tab")
            if self.active([]):
                return True
        return False
