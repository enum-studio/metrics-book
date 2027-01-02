"""The probe and the keyboard of mb shell preview, in a real browser.

A page stands in for the app: the box the navigation is in, the host's frame and the
project's sandboxed one inside it. Each rule of packages/parts/nav.yml that a browser
decides gets a drawing that fails it and one that passes.
"""

import html
import json
import time
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest
from playwright.sync_api import Browser, Page, sync_playwright

from metrics_book.kit.nav_render import OWN, Shot, nav_findings
from metrics_book_runner.jobs.kit_preview import SCRIPT, carried, measure_frames
from metrics_book_runner.nav_preview import BESIDE, PROBE, Asked, NavDrawing

ORIGIN = "http://core.example"
COLOURS = {"page": "#ffffff", "surface": "#ffffff", "ink": "#171b1e"}
NAV = {
    "tools": [{"id": "search", "label": "Search", "href": "/search"}],
    "entries": [
        {"id": "home", "label": "Home", "href": "/", "current": "page"},
        {"id": "orders", "label": "Orders", "href": "/orders"},
        {
            "id": "stock",
            "label": "Stock",
            "open": False,
            "entries": [{"id": "returns", "label": "Returns", "href": "/returns"}],
        },
    ],
}
LINK = "display:block;min-height:44px;color:#171b1e"
DRAWN = f"""
<button style="{LINK}" onclick="go('/search')">Search</button>
<a style="{LINK}" data-mb-entry="home" aria-current="page" href="/">Home</a>
<a style="{LINK}" data-mb-entry="orders" href="/orders">Orders</a>
"""


FAINT = f'<a style="{LINK}" data-mb-entry="orders"'


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    with sync_playwright() as playwright:
        launched = playwright.chromium.launch()
        try:
            yield launched
        finally:
            launched.close()


def policy() -> Any:
    """What NavDrawing reads of the shot's requests, where none are asked."""
    return SimpleNamespace(own=True, shelled=True, answered=0.0)


def host(drawing: str, ground: str = "#ffffff", nav: object = NAV) -> str:
    """The app: a drawing's click goes to the top page as a message, as the host's
    does, and changes the address. The column's ground is behind both frames."""
    script = (
        f"var Anfra = {{nav: {json.dumps(nav)}}};"
        "function go(href) { parent.parent.postMessage(href, '*'); }"
        "document.addEventListener('click', (event) => {"
        "  const link = event.target.closest('a[href]');"
        "  if (link) { event.preventDefault(); go(link.getAttribute('href')); }"
        "});"
    )
    inner = f"<body style='margin:0'><script>{script}</script>{drawing}</body>"
    outer = (
        "<body><iframe sandbox='allow-scripts' width='240' height='600' "
        f'srcdoc="{html.escape(inner)}"></iframe>'
    )
    filled = json.dumps(outer).replace("</", "<\\/")
    return f"""<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation" style="background:{ground}">
<iframe data-nav-frame width="260" height="640"></iframe></aside>
<main><a href="/elsewhere">Elsewhere</a></main>
<script>
addEventListener("message", (event) => history.pushState(null, "", event.data));
document.querySelector("iframe").srcdoc = {filled};
</script></body>"""


def opened(browser: Browser, body: str, *, has_touch: bool = False) -> Page:
    page = browser.new_context(
        viewport={"width": 1280, "height": 800}, has_touch=has_touch
    ).new_page()
    page.route(
        ORIGIN + "/**",
        lambda route: route.fulfill(content_type="text/html", body=body),
    )
    page.goto(ORIGIN + "/")
    return page


def shot_of(
    browser: Browser, drawing: str, ground: str = "#ffffff", nav: object = NAV
) -> tuple[dict[str, Any], list[str]]:
    """The facts of a drawing with the keys pressed, and the codes found."""
    page = opened(browser, host(drawing, ground, nav))
    try:
        page.frame_locator("iframe").frame_locator("iframe").locator("body").wait_for()
        shot = NavDrawing({"scene": OWN, "theme": "light", "width": 1280, "keys": True})
        shot.policy = policy()
        shot.drawn = "own"
        facts = shot.measure(page, SCRIPT.read_text())
    finally:
        page.context.close()
    found = nav_findings(
        Shot(OWN, 1280, 800, "light", COLOURS, "shell/rail.js"),
        facts["nav"],
        facts["frames"],
    )
    return facts, [each.code for each in found if each.owner == "project"]


def test_a_drawing_that_does_it_all_has_no_finding(browser: Browser) -> None:
    facts, codes = shot_of(browser, DRAWN)
    assert codes == []
    nav = facts["nav"]
    # What is folded is not asked for.
    assert [each["id"] for each in nav["wanted"]] == ["search", "home", "orders"]
    assert [each["stands"] for each in nav["stops"]] == [[0], [1], [2]]
    assert nav["opened"] == [True, True, True]
    assert nav["unfinished"] == 0


def test_a_foot_under_a_list_that_scrolls_is_no_step_back(browser: Browser) -> None:
    search, home, orders = DRAWN.strip().splitlines()
    drawing = (
        f"{search}<div style='height:200px;overflow:auto'>{home}"
        f"<div style='height:600px'></div>{orders}</div>"
        f"<button style='{LINK}'>Theme</button>"
    )
    facts, codes = shot_of(browser, drawing)
    assert codes == []
    last, foot = facts["nav"]["stops"][-2:]
    assert (last["stands"], foot["stands"]) == ([2], [])
    # Further down in its list than the foot stands on the screen.
    assert last["top"] > foot["bottom"]
    assert [each["bottom"] <= foot["top"] for each in last["lists"]] == [True]


FOLDERED = {
    "tools": NAV["tools"],
    "entries": [
        *NAV["entries"][:2],
        {
            "id": "group:Sales",
            "label": "Sales",
            "open": True,
            "folders": [{"id": "folder:Sales/Late", "label": "Late", "open": False}],
            "entries": [
                {"id": name, "label": name, "href": f"/{name}", "folder": folder}
                for name, folder in (
                    ("returns", "folder:Sales/Late"),
                    ("refunds", "folder:Sales/Late"),
                )
            ],
        },
    ],
}
RETURNS, REFUNDS = (
    f'<a style="{LINK}" data-mb-entry="{name}" href="/{name}">{name}</a>'
    for name in ("returns", "refunds")
)


@pytest.mark.parametrize(
    ("more", "missed"),
    [
        # A control with its name, whatever else it says.
        (f'<button style="{LINK}" aria-expanded="false">Late, 3</button>', False),
        # A drawing without folders: each of its pages.
        (RETURNS + REFUNDS, False),
        # Its pages are lost, or one of them.
        ("", True),
        (RETURNS, True),
        # A name that nobody can press.
        ("<p>Late</p>", True),
    ],
)
def test_a_closed_folder_has_a_control_or_shows_its_pages(
    browser: Browser, more: str, missed: bool
) -> None:
    facts, codes = shot_of(browser, DRAWN + more, nav=FOLDERED)
    assert [each["kind"] for each in facts["nav"]["wanted"]][-1] == "folder"
    assert codes == (["nav.every_entry_reachable"] if missed else [])


@pytest.mark.parametrize(
    ("before", "after", "code"),
    [
        # An entry the keyboard cannot reach.
        (
            'data-mb-entry="orders" href="/orders"',
            'data-mb-entry="orders" tabindex="-1" href="/orders"',
            "nav.every_entry_reachable",
        ),
        # A tool that Enter does nothing on.
        ("onclick=\"go('/search')\"", "", "nav.every_entry_reachable"),
        # Tab goes to the last one first.
        (
            'data-mb-entry="orders"',
            'tabindex="1" data-mb-entry="orders"',
            "nav.every_entry_reachable",
        ),
        ('aria-current="page"', "", "nav.current_marked"),
        # Faint on the column's own ground, two frames up: a link has none.
        (FAINT, FAINT.replace("#171b1e", "#dddddd"), "nav.readable"),
        ("min-height:44px", "height:12px;font-size:9px", "nav.readable"),
    ],
)
def test_each_rule_finds_the_drawing_that_breaks_it(
    browser: Browser, before: str, after: str, code: str
) -> None:
    assert before in DRAWN
    _, codes = shot_of(browser, DRAWN.replace(before, after))
    assert codes == [code]


def test_text_is_read_against_the_column_the_drawing_stands_in(
    browser: Browser,
) -> None:
    dark = "#171b1e"
    light = LINK.replace("#171b1e", "#ffffff")
    light_links = DRAWN.replace(f'<a style="{LINK}"', f'<a style="{light}"')
    facts, codes = shot_of(browser, light_links, dark)
    assert codes == []
    assert facts["frames"][-1]["ground_layers"] == ["#171b1eff"]
    # Dark links on the dark column. On a white ground they would pass.
    _, codes = shot_of(browser, DRAWN, dark)
    assert codes == ["nav.readable"]


def test_a_kit_preview_reads_the_nearest_parent_alone(browser: Browser) -> None:
    page = opened(browser, host(DRAWN, "#171b1e"))
    try:
        page.frame_locator("iframe").frame_locator("iframe").locator("body").wait_for()
        frames = measure_frames(page, SCRIPT.read_text())
        assert [each.get("ground_layers") for each in frames] == [
            None,
            ["#171b1eff"],
            [],
        ]
    finally:
        page.context.close()


def test_an_entry_whose_first_key_was_lost_is_tried_again(browser: Browser) -> None:
    # As when a screen that came late took the focus at that moment.
    # Enter alone: the walk before it presses Tab, which must not use this up.
    once = (
        "if (event.key === 'Enter' && !window.lost) "
        "{ window.lost = true; event.preventDefault(); }"
    )
    lost = DRAWN.replace(FAINT, f'{FAINT} onkeydown="{once}"')
    assert lost != DRAWN
    facts, codes = shot_of(browser, lost)
    assert facts["nav"]["opened"] == [True, True, True]
    assert codes == []


def test_the_focus_that_left_the_drawing_is_not_in_it(browser: Browser) -> None:
    page = opened(browser, host(DRAWN))
    asked = None
    try:
        page.frame_locator("iframe").frame_locator("iframe").locator("body").wait_for()
        asked = Asked(page, PROBE.read_text(), own=True, within=BESIDE)
        assert asked.active([]) == {}
        page.keyboard.press("Tab")
        assert asked.active([]) != {}
        page.locator("main a").focus()
        assert asked.active([]) == {}
    finally:
        if asked is not None:
            asked.close()
        page.context.close()


@pytest.mark.parametrize("touch", [True, False])
def test_the_drawings_frame_is_a_touch_screen_where_the_shot_is(
    browser: Browser, touch: bool
) -> None:
    page = opened(browser, host(DRAWN), has_touch=touch)
    asked = None
    try:
        page.frame_locator("iframe").frame_locator("iframe").locator("body").wait_for()
        # The session the measuring script had, gone again, changes nothing.
        measure_frames(page, SCRIPT.read_text(), through=True)
        asked = Asked(page, PROBE.read_text(), own=True, within=BESIDE)
        assert asked.run("touch") is touch
    finally:
        if asked is not None:
            asked.close()
        page.context.close()


def test_a_drawer_that_opens_again_has_time_to_mount(browser: Browser) -> None:
    body = """<!doctype html><body><dialog aria-label="Navigation">
<button>Close</button></dialog><script>
document.querySelector("dialog").showModal();
setTimeout(() => {
  const outer = document.createElement("iframe");
  outer.dataset.navFrame = "";
  outer.srcdoc = "<iframe></iframe>";
  document.querySelector("dialog").append(outer);
}, 600);
</script>"""
    page = opened(browser, body)
    try:
        nav = NavDrawing({"scene": OWN, "theme": "light", "width": 375})
        nav.policy = policy()
        nav.drawn = "own"
        assert nav.settled(page, float) == "own"
    finally:
        page.context.close()


def test_what_is_behind_a_frame_is_carried_up_to_a_solid_ground() -> None:
    parents = {"main": None, "outer": "main", "drawing": "outer"}
    see_through = {"layers": ["#00000080"], "open": True}
    solid = {"layers": ["#171b1eff"], "open": False}
    assert carried("drawing", parents, {"drawing": see_through, "outer": solid}) == [
        "#00000080",
        "#171b1eff",
    ]
    assert carried("outer", parents, {"outer": solid}) == ["#171b1eff"]
    # A picture behind it, a parent nobody could ask, and the page itself.
    picture = {"layers": None, "open": False}
    assert carried("drawing", parents, {"drawing": see_through, "outer": picture}) is (
        None
    )
    assert carried("drawing", parents, {"drawing": see_through}) is None
    assert carried("main", parents, {"main": None}) is None


def test_ours_is_asked_for_its_links_and_the_screen_beside_it_is_not(
    browser: Browser,
) -> None:
    body = """<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation">
<a href="/" aria-current="page">Home</a><br><a href="/orders">Orders</a>
<a href="/settings" data-settings-link>Account</a></aside>
<main><a href="/elsewhere" style="font-size:9px;color:#eee">Elsewhere</a></main>"""
    page = opened(browser, body)
    asked = Asked(page, PROBE.read_text(), own=False, within=BESIDE)
    try:
        items = asked.items()
        assert [each["href"] for each in items] == ["/", "/orders"]
        assert items[0]["current"] == "page"
        stops = asked.walk(items)
        assert [each["stands"] for each in stops] == [[0], [1], []]
        (frame,) = measure_frames(page, SCRIPT.read_text(), within=BESIDE)
        assert "Elsewhere" not in json.dumps(frame["texts"])
        assert len(frame["texts"]) == 3
    finally:
        asked.close()
        page.context.close()


def test_a_drawing_that_goes_away_is_seen_as_ours(browser: Browser) -> None:
    body = """<!doctype html><body>
<aside class="navigation-sidebar" aria-label="Navigation">
<iframe data-nav-frame></iframe></aside><script>
sessionStorage.setItem("mb-nav-starting", "1");
setTimeout(() => {
  document.querySelector("aside").innerHTML = '<a href="/">Home</a>';
}, 400);
</script>"""
    page = opened(browser, body)
    try:
        nav = NavDrawing({"scene": OWN, "theme": "light", "width": 1280})
        nav.policy = policy()
        started = time.monotonic()
        assert nav.settled(page, float) == "ours"
        assert time.monotonic() - started < 30
    finally:
        page.context.close()
