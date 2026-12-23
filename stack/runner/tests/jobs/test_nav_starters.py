"""The two navigations mb copies into a project, through the rules of
mb shell preview, in a real browser.

The page stands in for the app: a column beside the screen or a menu behind the
bar's button, and in it the frame of a frame a project's drawing gets. What runs in
that frame before the script is the app's own code, read from the web app's
nav-frame/mount.ts, as are the document, the kit and a brand's tokens. The host's
side, what a press may ask for and the bundle are not the app's: this host answers
each ask, and its presses are not counted.
"""

import json
import re
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from playwright.sync_api import Browser, sync_playwright

from metrics_book.kit.nav_render import OWN, WIDE, Shot, nav_findings
from metrics_book.kit.render import PROJECT, Measurement
from metrics_book.project.parts import nav_definition
from metrics_book_runner.jobs.kit_preview import SCRIPT
from metrics_book_runner.nav_preview import NavDrawing

ROOT = Path(__file__).resolve().parents[4]
STARTERS = ROOT / "apps/cli/src/metrics_book/assets/shell"
MOUNT = (ROOT / "apps/web/src/shell/nav-frame/mount.ts").read_text()
TOKENS = json.loads(
    (ROOT / "apps/web/src/pages/blocks/custom/look.fixture.json").read_text()
)["tokens"]
KIT = (ROOT / "packages/kit/kit.css").read_text()
ORIGIN = "http://core.example"
SIZES = {1280: 800, 375: 812}

NAV: dict[str, Any] = {
    "contract": "trial-1",
    "brand": {"name": "Acme", "href": "/"},
    "teams": [],
    "team": "",
    "no_team": "All teams",
    "compact": False,
    "settings": {"place": "side", "size": 256, "hide": [], "order": []},
    "tools": [
        {
            "id": "search",
            "label": "Search",
            "icon": "search",
            "href": "/search",
            "shortcut": "/",
        },
        {
            "id": "help",
            "label": "Help",
            "icon": "circle-question-mark",
            "href": "/pages/guides/start",
        },
    ],
    "entries": [
        {
            "id": "home",
            "kind": "home",
            "label": "Home",
            "icon": "house",
            "href": "/",
            "current": "page",
        },
        {
            "id": "group:sales",
            "kind": "group",
            "label": "Sales",
            "open": True,
            "entries": [
                {
                    "id": "page:sales/orders",
                    "kind": "page",
                    "label": "Orders",
                    "href": "/pages/sales/orders",
                    "count": {
                        "value": 12,
                        "short": "12",
                        "full": "12",
                        "says": "orders waiting for a decision",
                    },
                },
                {
                    "id": "page:sales/returns",
                    "kind": "page",
                    "label": "Returns and exchanges by warehouse and carrier",
                    "href": "/pages/sales/returns",
                },
            ],
        },
        {
            "id": "resources",
            "kind": "group",
            "label": "Resources",
            "open": True,
            "entries": [
                {
                    "id": "catalog",
                    "kind": "resource",
                    "label": "Catalog",
                    "href": "/catalog",
                }
            ],
        },
    ],
}

# What the SDK gives the frame's setup, over postMessage. A press is not counted.
SHIM = """
const listeners = {}, waiting = new Map();
let asked = 0;
addEventListener("message", ({ data }) => {
  if (data?.changed) listeners.changed?.(data.changed);
  if (data?.answered) waiting.get(data.answered)?.(true);
});
__anfraPlugin.default({
  window,
  emit: (name, value) => parent.parent.postMessage({ told: name, value }, "*"),
  provide: (nav) => { window.Anfra = { nav }; },
  on: (name, run) => { listeners[name] = run; },
  call: (name, request) => new Promise((resolve) => {
    asked += 1;
    waiting.set(asked, resolve);
    parent.parent.postMessage({ asked, name, request }, "*");
  }),
  sdk: { theme: { scheme: SCHEME, subscribe() {} } },
});
"""

# The app around the drawing (nav.tsx, nav-frame/own.tsx, nav-frame/frame.tsx).
HOST = """({ setup, page, nav, script, head, shim, scheme, wide, noPrefetch }) => {
  const json = (value) => JSON.stringify(value).replaceAll("<", "\\\\u003c");
  const ARIA_CURRENT = { page: "page", section: "page", parent: "true" };
  const HEARD_PRESSES = "let heard = Promise.resolve();";
  const fill = (literal, names) =>
    new Function(...Object.keys(names), "return " + literal)(
      ...Object.values(names),
    );
  const written = () => {
    const first = { nav, icons: {} };
    const runtime = fill(setup, { json, ARIA_CURRENT, HEARD_PRESSES, first });
    const drawing = fill(page, {
      json,
      NO_PREFETCH: noPrefetch,
      script,
      look: {},
      policy: () =>
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
      frameHead: () => head,
    });
    return drawing.replace("</head>", () =>
      `<script>${runtime}${shim.replace("SCHEME", json(scheme))}</script></head>`);
  };
  const box = document.querySelector(wide ? ".navigation-sidebar" : "dialog");
  let failed = false;
  const inner = () =>
    box.querySelector("iframe")?.contentDocument?.querySelector("iframe");
  const ours = () => {
    failed = true;
    sessionStorage.removeItem("mb-nav-starting");
    box.querySelector("iframe")?.remove();
    const link = document.createElement("a");
    link.href = "/";
    link.textContent = "Home";
    box.append(link);
  };
  const stand = () => {
    if (failed) return ours();
    const outer = document.createElement("iframe");
    outer.dataset.navFrame = "";
    outer.src = "/nav-frame";
    outer.style.colorScheme = scheme;
    outer.onload = () => {
      const doc = outer.contentDocument;
      doc.documentElement.style.cssText = "height:100%;margin:0;color-scheme:" + scheme;
      doc.body.style.cssText = "height:100%;margin:0";
      sessionStorage.setItem("mb-nav-starting", "1");
      const frame = doc.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.style.cssText = "display:block;width:100%;height:100%;border:0";
      frame.srcdoc = written();
      doc.body.append(frame);
    };
    box.append(outer);
  };
  const walk = (entries) =>
    entries.flatMap((each) => [each, ...walk(each.entries ?? [])]);
  const close = () => { if (!wide) { box.close(); box.replaceChildren(); } };
  const go = (href) => {
    document.getElementById("main").focus();
    history.pushState(null, "", href);
    for (const each of [...nav.tools, ...walk(nav.entries)])
      if (each.href === href) each.current = "page";
      else delete each.current;
    inner()?.contentWindow.postMessage({ changed: { nav, icons: {} } }, "*");
    close();
  };
  addEventListener("message", ({ data, source }) => {
    if (data?.told === "drawn") sessionStorage.removeItem("mb-nav-starting");
    if (data?.told === "failure") ours();
    if (!data?.asked) return;
    source.postMessage({ answered: data.asked }, "*");
    const { do: what, id } = data.request;
    const from = { go: walk(nav.entries), tool: nav.tools }[what] ?? [];
    const href = from.find((each) => each.id === id)?.href;
    if (href) go(href);
  });
  if (wide) return stand();
  document.querySelector("header button").onclick = () => {
    const edge = document.createElement("button");
    edge.textContent = "Close";
    edge.onclick = close;
    box.replaceChildren(edge);
    stand();
    box.showModal();
  };
}"""


def between(start: str, end: str) -> str:
    """One template literal of mount.ts, its backticks included."""
    found = re.search(re.escape(start) + r"(`.*?" + end + ")", MOUNT, re.DOTALL)
    assert found is not None, start
    return found[1]


# What runs before the script, and the document both stand in.
SETUP = between("first: FrameContent,\n) => ", r"\}\};`")
PAGE = between("  return ", r"</html>`").strip()
LOOK = (ROOT / "apps/web/src/pages/blocks/custom/look.ts").read_text()
FOUND = re.search(r"export const NO_PREFETCH =\s*'([^']*)';", LOOK)
assert FOUND is not None
# The document names it; the host fills it in as look.ts writes it.
NO_PREFETCH = FOUND[1]
# Every name HOST fills the document with.
FILLED = frozenset({"json", "NO_PREFETCH", "script", "look", "policy", "frameHead"})


def test_the_host_fills_every_name_of_the_frame_s_document() -> None:
    """A name the document uses and HOST leaves out ends its script, and then
    neither a drawing nor ours is ever put up."""
    assert set(re.findall(r"\$\{\s*([A-Za-z_]+)", PAGE)) <= FILLED


def variables(mode: str) -> str:
    return ";".join(f"{name}:{value}" for name, value in TOKENS[mode].items())


HEAD = (
    f"<style>:root{{{variables('light')}}} .dark{{{variables('dark')}}}</style>"
    f"<style>{KIT}</style>"
)


def app_page(scheme: str, *, wide: bool, top: bool = False) -> str:
    dark = " class='dark'" if scheme == "dark" else ""
    place = "header" if top else "aside"
    box = (
        f'<{place} class="navigation-sidebar" aria-label="Navigation"></{place}>'
        if wide
        else '<header><button aria-label="Open the navigation">Menu</button></header>'
        '<dialog aria-label="Navigation"></dialog>'
    )
    return f"""<!doctype html><html{dark}><head>{HEAD}<style>
html {{ color-scheme: {scheme}; }}
body {{ margin: 0; }}
aside, dialog {{ box-sizing: border-box; background: var(--mb-page); }}
aside {{ position: fixed; inset: 0 auto 0 0; width: 256px; }}
dialog {{ margin: 0; padding: 0; border: 0; width: 288px; height: 100vh; }}
dialog {{ max-height: none; }}
aside iframe {{ display: block; width: 100%; height: 100%; border: 0; }}
header.navigation-sidebar {{ height: 56px; }}
header.navigation-sidebar iframe {{ display: block; width: 100%; height: 100%; }}
header.navigation-sidebar iframe {{ border: 0; }}
dialog iframe {{ display: block; width: 100%; height: 640px; border: 0; }}
</style></head><body>{box}<main id="main" tabindex="-1"></main></body></html>"""


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as playwright:
        launched = playwright.chromium.launch()
        try:
            yield launched
        finally:
            launched.close()


def shot(
    browser: Browser,
    script: str,
    width: int,
    scheme: str = "light",
    place: str = "side",
    reads: str = "",
) -> tuple[dict[str, Any], list[Measurement]]:
    """The navigation's facts and the project's findings, drawn, used and judged by
    the job's own code."""
    height = SIZES[width]
    nav = NavDrawing({"scene": OWN, "theme": scheme, "width": width, "keys": True})
    nav.policy = SimpleNamespace(  # type: ignore[assignment]
        own=True, shelled=True, answered=0.0
    )
    context = browser.new_context(
        viewport={"width": width, "height": height}, has_touch=nav.touch
    )
    try:
        page = context.new_page()
        page.on("pageerror", lambda error: nav.thrown.append(str(error)))
        body = app_page(scheme, wide=nav.wide, top=place == "top")
        page.route(
            ORIGIN + "/**",
            lambda route: route.fulfill(
                content_type="text/html",
                body="<!doctype html><title>Navigation</title>"
                if route.request.url.endswith("/nav-frame")
                else body,
            ),
        )
        page.goto(ORIGIN + "/")
        page.evaluate(
            HOST,
            {
                "setup": SETUP,
                "page": PAGE,
                "noPrefetch": NO_PREFETCH,
                "nav": {
                    **NAV,
                    "place": place if width >= WIDE else "menu",
                    "settings": {**NAV["settings"], "place": place},
                },
                "script": script,
                "head": HEAD,
                "shim": SHIM,
                "scheme": scheme,
                "wide": nav.wide,
            },
        )
        nav.draw(page, float)
        assert nav.drawn == "own", nav.thrown
        # The words of one entry, read before the keys open it.
        drawing = page.frame_locator("iframe[data-nav-frame]").frame_locator("iframe")
        read = drawing.locator(reads).first.inner_text() if reads and nav.wide else ""
        facts = nav.measure(page, SCRIPT.read_text())
    finally:
        context.close()
    colours = {
        name.removeprefix("--mb-"): value
        for name, value in TOKENS[scheme].items()
        if re.fullmatch(r"#[0-9a-fA-F]{6}", value)
    }
    found = nav_findings(
        Shot(OWN, width, height, scheme, colours, "shell/rail.js"),
        facts["nav"],
        facts["frames"],
        thrown=nav.thrown,
    )
    return {**facts["nav"], "read": read}, [
        each for each in found if each.owner == PROJECT
    ]


@pytest.mark.parametrize("scheme", ["light", "dark"])
@pytest.mark.parametrize("width", SIZES)
@pytest.mark.parametrize("name", ["new", "side"])
def test_an_unchanged_starter_has_no_finding(
    browser: Browser, name: str, width: int, scheme: str
) -> None:
    nav, found = shot(browser, (STARTERS / f"{name}.js").read_text(), width, scheme)
    assert found == []
    # What the rules were asked of was there: a drawing nothing was asked of passes.
    assert [each["id"] for each in nav["wanted"]] == [
        "search",
        "help",
        "home",
        "page:sales/orders",
        "page:sales/returns",
        "catalog",
    ]
    held = [each["found"] for each in nav["standing"]]
    # In the menu side.js leaves help to the host's bar.
    assert held == [True, not (name == "side" and width < WIDE), *[True] * 4]
    # Home is where the first key is pressed; it opens again once another is open.
    assert nav["opened"] == [True if each else None for each in held]
    assert nav["touch"] is (True if width < WIDE else None)


@pytest.mark.parametrize("scheme", ["light", "dark"])
@pytest.mark.parametrize("width", SIZES)
def test_the_help_s_drawing_on_top_has_no_finding(
    browser: Browser, width: int, scheme: str
) -> None:
    script = nav_definition()["top_example"]
    orders = '[data-mb-entry="page:sales/orders"]'
    nav, found = shot(browser, script, width, scheme, place="top", reads=orders)
    assert found == []
    if width >= WIDE:
        assert nav["read"] == "Orders: 12 orders waiting for a decision"
    assert [each["found"] for each in nav["standing"]] == [True] * 6


LINKS = """
const list = document.body.appendChild(document.createElement("nav"));
const draw = (nav) => list.replaceChildren(
  ...nav.entries.flatMap((entry) => entry.entries ?? [entry]).map((entry) => {
    const link = document.createElement("a");
    link.dataset.mbEntry = entry.id;
    link.style = "display:block;min-height:44px;color:var(--mb-ink)";
    link.textContent = entry.label;
    return link;
  }),
);
"""
SECOND = """
let first;
mb.onNav((nav) => {
  // Not the frame's first resize, which draws the same again.
  first ??= JSON.stringify(nav);
  if (JSON.stringify(nav) !== first) throw new Error("no second drawing");
  draw(nav);
});
"""
ON_FOCUS = """
mb.onNav(draw);
let focused = 0;
addEventListener("focusin", () => {
  focused += 1;
  if (focused === 2) throw new Error("no second focus");
});
"""


@pytest.mark.parametrize(
    ("width", "breaks", "value"),
    [
        # The runtime catches what a second drawing throws, and says nothing.
        (1280, SECOND, "stopped while it was used"),
        (1280, ON_FOCUS, "no second focus"),
        (375, ON_FOCUS, "no second focus"),
    ],
)
def test_a_drawing_that_throws_while_it_is_used_falls_back(
    browser: Browser, width: int, breaks: str, value: str
) -> None:
    nav, (finding,) = shot(browser, LINKS + breaks, width)
    assert nav["drawn"] == "ours"
    assert finding.code == "nav.falls_back"
    assert value in str(finding.value)
