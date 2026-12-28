"""Draws the README's pictures into docs/assets/readme, from the public demo.

cover-<theme>.webp is the demo's map with an agent's answer on top of it,
card-<name>-<theme>.webp are the six cards, each a crop of one demo screen or
a terminal, and ask.gif plays one agent session. The colours, the fonts and the
soft green panel are the site's own (packages/tokens, src/styles/site.css).

Everything shown is real. The screens are the demo's, and the two sessions are
Claude Code's answers to the demo over MCP on 26 December 2026, with the lines
in between left out. The cover puts an answer beside the screen it matches, so
ask CITIES again on the day you take new captures, and check that both show the
same amounts. The refusal is what `mb check` says about a metric named
net_sales in a project with the e-commerce template.

    uv run python apps/site/scripts/readme-pictures.py <folder> [--keep]
        [--card name ...]

<folder> takes the captures; --keep draws from the ones already there. --card
draws only the cards you name, after a change of their screens alone.
"""

from __future__ import annotations

import argparse
import io
import re
from concurrent.futures import ThreadPoolExecutor
from html import escape
from pathlib import Path

from PIL import Image
from playwright.sync_api import Page, sync_playwright

ROOT = Path(__file__).resolve().parents[3]
TOKENS = ROOT / "packages/tokens"
OUT = ROOT / "docs/assets/readme"
DEMO = "https://demo.metricsbook.io"
THEMES = ("light", "dark")

YEAR = "?period=year_to_date&compare=prior_year"
# Name: the demo's path and the window it is taken in. The narrow window gives
# the app's one-column layout, whose text stays readable in a small card.
WIDE, NARROW = (1280, 860), (660, 1100)
CAPTURES = {
    "map": (f"/pages/management/areas{YEAR}", WIDE),
    # Last year's months are all over. The running month's plan counts today,
    # whose sales come in tomorrow, so its bar reads low beside ask.gif.
    "read": ("/pages/management/overview?period=last_year", NARROW),
    "tools": ("/pages/products/reorder", NARROW),
    "goals": ("/goals", NARROW),
    "metric": ("/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat", NARROW),
    "access": ("/catalog/datasets/ecommerce_customers?tab=access", NARROW),
}
SCALE = 3
MAP_LEFT = 215

CITIES = {
    "question": "Which cities grew the most this year?",
    "calls": ("search", "get_metric", "query"),
    "lead": "Gothenburg is the standout: it's among the top four in euros added "
    "and grew more than twice as fast as the other three.",
    "rows": (
        ("City", "2026", "Added", "Growth"),
        ("Stockholm", "\u20ac462,199", "+\u20ac19,047", "+4.3%"),
        ("Aarhus", "\u20ac386,601", "+\u20ac15,644", "+4.2%"),
        ("Copenhagen", "\u20ac742,289", "+\u20ac14,677", "+2.0%"),
        ("Gothenburg", "\u20ac132,299", "+\u20ac12,353", "+10.3%"),
    ),
}

SALES_QUESTION = "Why are our net sales up this month?"
# Each step of the session as it is drawn: the tool, its argument, its result.
SALES_CALLS = (
    ("search", '"net sales"', "total_net_sales_excl_vat"),
    ("get_metric", "total_net_sales_excl_vat", "definition, caveats, who may see it"),
    ("query", "sales, refunds, orders and plan by month", "3 rows"),
    ("query", "sales and orders by month and channel", "32 rows"),
)
# The agent's own words, in full.
SALES_ANSWER = (
    "<b>Against November (1\u201325 Dec vs 1\u201325 Nov), net sales are up 47%, "
    "\u20ac285k \u2192 \u20ac420k, mainly from more orders:</b> 2,133 \u2192 3,030 "
    "(+42%), with average order value down 1%.",
    "The rise is broad: every channel grew, led by untracked visits (+\u20ac36k) "
    "and direct (+\u20ac34k).",
    "It looks largely seasonal, as the same step last year was about +38%; the "
    "data I checked doesn't show what caused the rest.",
    "<b>Against December last year it's only +2.4%, and that isn't real growth "
    "yet:</b> orders are down 5%, and sales before refunds are down 2.4%.",
    "Recent refunds are still arriving (\u20ac13k so far vs \u20ac34k), so this "
    "month will likely read lower later; it's now 1% above plan.",
)

CHECK = """<p><i>$</i> mb check</p>
<p class="bad">FAIL <s>semantic_rules</s></p>
<p>metric net_sales: a money metric's name must end in <b>_excl_vat</b> or
<b>_incl_vat</b></p>
<p class="gap"><u></u>Your agent renames it and runs the check again.</p>
<p><i>$</i> mb check</p>
<p class="good">pass <s>semantic_rules</s></p>"""

# Name: the heading, the capture, and the crop's left, top and zoom.
CARDS = {
    "build": ("Your agent builds it.<br>Checks send mistakes back.", None, (0, 0, 1)),
    "read": (
        "Your team reads it:<br>last year's sales against plan.",
        "read",
        (12, 487, 1.15),
    ),
    "tools": ("Small tools work on<br>the same numbers.", "tools", (12, 108, 1.15)),
    "goals": (
        "Goals show what is<br>off track, and by how much.",
        "goals",
        (12, 106, 1.15),
    ),
    "metric": ("Every number has<br>one definition.", "metric", (12, 94, 1.15)),
    "access": ("Each person sees<br>what they may see.", "access", (12, 386, 1.15)),
}


def css() -> str:
    fonts = TOKENS / "node_modules"
    inter = fonts / "@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2"
    plex = fonts / "@fontsource/ibm-plex-mono/files"
    site = (ROOT / "apps/site/src/styles/site.css").read_text()
    glow = re.search(
        r":where\(\[data-glow\]\) \{.*?\n\}\n\[data-glow\] \{.*?\n\}", site, re.S
    )
    if not inter.is_file():
        raise SystemExit(f"{inter.relative_to(ROOT)} is missing: pnpm install")
    if glow is None:
        raise SystemExit("site.css has no [data-glow] rule")
    faces = f"""
@font-face {{ font-family: "Inter Variable"; font-weight: 100 900;
  src: url("{inter.as_uri()}"); }}
@font-face {{ font-family: "IBM Plex Mono"; font-weight: 400;
  src: url("{(plex / "ibm-plex-mono-latin-400-normal.woff2").as_uri()}"); }}
@font-face {{ font-family: "IBM Plex Mono"; font-weight: 600;
  src: url("{(plex / "ibm-plex-mono-latin-600-normal.woff2").as_uri()}"); }}
"""
    return faces + (TOKENS / "tokens.css").read_text() + glow.group(0) + STYLE


STYLE = """
* { box-sizing: border-box; margin: 0; }
body { width: max-content; background: transparent; }
.scene { position: relative; overflow: hidden; border-radius: 20px;
  color: var(--ink); font-family: var(--font-text); }
.window { position: absolute; overflow: hidden; border-radius: 14px;
  background-color: var(--surface); background-repeat: no-repeat;
  box-shadow: 0 0 0 1px var(--line-strong), 0 18px 50px rgba(23, 27, 30, 0.16); }
.term { color: #edf0f2; background: #171b1e;
  box-shadow: 0 0 0 1px #3d484f, 0 24px 60px rgba(0, 0, 0, 0.34); }
.bar { display: flex; align-items: center; gap: 7px; padding: 14px 18px;
  border-bottom: 1px solid #2d353b; color: #99a4ac; }
.bar span { width: 11px; height: 11px; border-radius: 50%; background: #3d484f; }
.bar em { margin-left: 8px; font-style: normal; }
.ask { border-radius: 10px; background: #21332b; color: #edf0f2; }
.call { color: #b0bac1; font-family: var(--font-mono); }
.call::before { content: ""; display: inline-block; width: 8px; height: 8px;
  margin-right: 10px; border-radius: 50%; background: #8fc1a6;
  vertical-align: 0.08em; }
.call b { color: #edf0f2; font-weight: 600; }

.cover { width: 1200px; height: 700px; }
.cover .map { left: 44px; top: 44px; width: 1012px; height: 720px; }
.cover .term { right: 28px; bottom: 36px; width: 500px; font-size: 16px;
  line-height: 1.5; }
.cover .bar { font-size: 14px; }
.cover .body { padding: 18px 20px 20px; }
.cover .ask { padding: 9px 14px; }
.cover .calls { display: flex; gap: 20px; margin: 14px 0 12px; font-size: 14px; }
.cover table { width: 100%; margin-top: 12px; border-collapse: collapse;
  font-variant-numeric: tabular-nums; }
.cover td { padding: 5px 0; border-top: 1px solid #2d353b; text-align: right; }
.cover td:first-child { text-align: left; }
.cover tr:first-child td { border: 0; color: #99a4ac; font-size: 14px; }
.cover tr:last-child td { color: #a3cfb6; font-weight: 600; }

.card { width: 820px; height: 600px; }
.card h2 { position: absolute; left: 44px; top: 36px; font-size: 38px;
  font-weight: 600; line-height: 1.18; letter-spacing: -0.02em; }
.card .window { left: 44px; top: 156px; width: 732px; height: 470px; }
.card .term { padding: 28px 32px; font: 23px/1.42 var(--font-mono); }
.card .term p + p { margin-top: 10px; }
.card .term i { color: #8fc1a6; font-style: normal; }
.card .term b { color: #a3cfb6; font-weight: 600; }
.card .term s { color: #99a4ac; text-decoration: none; }
.card .bad { color: #d98a80; }
.card .good { color: #8fc1a6; }
.card .gap { margin: 20px 0 !important; color: #b0bac1;
  font: 21px/1.4 var(--font-text); }
.card .gap u { display: inline-block; width: 11px; height: 11px;
  margin-right: 12px; border-radius: 50%; background: #d97757; }

.play { width: 838px; height: 560px; border-radius: 14px; background: #171b1e;
  font-size: 17px; line-height: 1.5; color: #edf0f2; }
.play .bar { font-size: 14px; }
.play .body { padding: 20px 24px; }
.play .ask { padding: 9px 14px; min-height: 44px; }
.play .ask::after { content: ""; display: inline-block; width: 9px; height: 19px;
  margin-left: 2px; background: #8fc1a6; vertical-align: -0.2em; }
.play .ask.sent::after { display: none; }
.play .call { margin-top: 9px; font-size: 14.5px; }
.play .call q { color: #99a4ac; quotes: none; }
.play .body > p { margin-top: 11px; }
.play .call + p { margin-top: 18px; }
"""


def bar(title: str) -> str:
    return (
        '<div class="bar"><span></span><span></span><span></span>'
        f"<em>{escape(title)}</em></div>"
    )


def crop(capture: Path, width: int, left: float, top: float, zoom: float) -> str:
    return (
        f"background-image: url('{capture.as_uri()}');"
        f"background-size: {width * zoom}px auto;"
        f"background-position: {-left * zoom}px {-top * zoom}px"
    )


def cover(folder: Path, theme: str) -> str:
    # The app's side menu ends at 268 pixels; the map starts there.
    image = crop(folder / f"map-{theme}.png", WIDE[0], 268, 0, 1)
    calls = "".join(f'<span class="call">{name}</span>' for name in CITIES["calls"])
    rows = "".join(
        "<tr>" + "".join(f"<td>{escape(cell)}</td>" for cell in row) + "</tr>"
        for row in CITIES["rows"]
    )
    return f"""<div class="scene cover" data-glow="home">
<div class="window map" style="{image}"></div>
<div class="window term">{bar("Claude Code, connected to Metrics Book")}
<div class="body"><div class="ask">{CITIES["question"]}</div>
<div class="calls">{calls}</div><p>{escape(str(CITIES["lead"]))}</p>
<table>{rows}</table></div></div></div>"""


def card(folder: Path, theme: str, name: str) -> str:
    heading, capture, (left, top, zoom) = CARDS[name]
    if capture is None:
        window = f'<div class="window term">{CHECK}</div>'
    else:
        style = crop(folder / f"{capture}-{theme}.png", NARROW[0], left, top, zoom)
        window = f'<div class="window" style="{style}"></div>'
    return f'<div class="scene card" data-glow="home"><h2>{heading}</h2>{window}</div>'


def capture(folder: Path, base: str, theme: str, names: list[str]) -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for name in names:
            path, (width, height) = CAPTURES[name]
            page = browser.new_page(
                viewport={"width": width, "height": height},
                device_scale_factor=SCALE,
                color_scheme=theme,  # type: ignore[arg-type]
                reduced_motion="reduce",
            )
            page.goto(base + path, wait_until="networkidle")
            page.wait_for_function(
                "!document.querySelector('[aria-busy=true], .skeleton, [data-loading]')"
            )
            page.wait_for_timeout(1200)
            if "demo is busy" in page.inner_text("body"):
                raise SystemExit(f"the demo is busy, try again in a minute: {path}")
            if name == "map":
                # The cover's terminal hides the right half, so bring the
                # cities out from under it.
                page.mouse.move(1000, 640)
                page.mouse.down()
                page.mouse.move(1000 - MAP_LEFT, 640, steps=12)
                page.mouse.up()
                page.wait_for_timeout(1500)
            page.screenshot(path=folder / f"{name}-{theme}.png")
            page.close()
        browser.close()


def show(page: Page, folder: Path, body: str) -> None:
    # A file, not set_content: a blank page may not load file:// images.
    sheet = folder / "scene.html"
    sheet.write_text(
        f'<!doctype html><meta charset="utf-8"><style>{css()}</style>{body}'
    )
    page.goto(sheet.as_uri())
    page.evaluate("document.fonts.ready")


def stills(folder: Path, cards: list[str]) -> list[Path]:
    written = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for theme in THEMES:
            scenes = {} if cards else {"cover": cover(folder, theme)}
            for name in cards or CARDS:
                scenes[f"card-{name}"] = card(folder, theme, name)
            page = browser.new_page(
                viewport={"width": 1300, "height": 800},
                device_scale_factor=2,
                color_scheme=theme,  # type: ignore[arg-type]
            )
            for name, body in scenes.items():
                show(page, folder, body)
                shot = page.locator(".scene").screenshot(omit_background=True)
                picture = Image.open(io.BytesIO(shot))
                # GitHub shows the cover 838 pixels wide and a card 410, so
                # these stay sharp on a screen with two pixels to each.
                width = 2000 if name == "cover" else 1000
                height = round(width * picture.height / picture.width)
                picture = picture.resize((width, height), Image.Resampling.LANCZOS)
                written.append(OUT / f"{name}-{theme}.webp")
                picture.save(written[-1], "WEBP", quality=86, method=6)
        browser.close()
    return written


def session(typed: str, calls: int, lines: int) -> str:
    sent = " sent" if calls or lines else ""
    steps = "".join(
        f'<div class="call"><b>{name}</b> {escape(argument)}'
        f" <q>\u2192 {escape(result)}</q></div>"
        for name, argument, result in SALES_CALLS[:calls]
    )
    answer = "".join(f"<p>{line}</p>" for line in SALES_ANSWER[:lines])
    return (
        f'<div class="scene play">{bar("Claude Code, connected to Metrics Book")}'
        f'<div class="body"><div class="ask{sent}">{typed}</div>'
        f"{steps}{answer}</div></div>"
    )


def film(folder: Path) -> Path:
    # The scene and how many milliseconds it stays.
    frames = [(session("", 0, 0), 700)]
    question = SALES_QUESTION
    frames += [
        (session(question[:end], 0, 0), 60) for end in range(2, len(question), 2)
    ]
    frames += [(session(question, 0, 0), 500)]
    frames += [(session(question, n, 0), 750) for n in range(1, len(SALES_CALLS) + 1)]
    for n in range(1, len(SALES_ANSWER) + 1):
        frames.append((session(question, len(SALES_CALLS), n), 1500))
    frames[-1] = (frames[-1][0], 6000)
    # The whole answer comes first too: a reader who has turned animations off
    # sees only the first frame, and an empty terminal looks broken.
    frames.insert(0, (frames[-1][0], 4000))
    pictures = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(
            viewport={"width": 900, "height": 640}, device_scale_factor=2
        )
        show(page, folder, frames[0][0])
        for body, _ in frames:
            page.evaluate(
                "html => { document.querySelector('.scene').outerHTML = html }", body
            )
            shot = page.locator(".scene").screenshot(omit_background=True)
            sheet = Image.new("RGB", Image.open(io.BytesIO(shot)).size, "#171b1e")
            layer = Image.open(io.BytesIO(shot)).convert("RGBA")
            sheet.paste(layer, mask=layer.getchannel("A"))
            pictures.append(sheet)
        browser.close()
    # One palette for all, from the frame with every colour in it.
    palette = pictures[-1].quantize(48, dither=Image.Dither.NONE)
    flat = [p.quantize(palette=palette, dither=Image.Dither.NONE) for p in pictures]
    out = OUT / "ask.gif"
    flat[0].save(
        out,
        save_all=True,
        append_images=flat[1:],
        duration=[stay for _, stay in frames],
        loop=0,
        optimize=False,
    )
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("folder", type=Path, help="where the captures go")
    parser.add_argument("--keep", action="store_true", help="use the captures in it")
    parser.add_argument("--card", nargs="+", default=[], choices=CARDS, metavar="name")
    parser.add_argument("--base", default=DEMO, help=f"the demo (default {DEMO})")
    arguments = parser.parse_args()
    folder = arguments.folder.resolve()
    folder.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    if not arguments.keep:
        base = arguments.base.rstrip("/")
        with ThreadPoolExecutor(2) as pool:
            screens = [CARDS[name][1] for name in arguments.card] or [*CAPTURES]
            names = [name for name in screens if name]
            list(pool.map(lambda theme: capture(folder, base, theme, names), THEMES))
    drawn = stills(folder, arguments.card)
    for path in drawn if arguments.card else [*drawn, film(folder)]:
        print(f"{path.relative_to(ROOT)} {path.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
