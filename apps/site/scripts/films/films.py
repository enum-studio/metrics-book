"""Draws the site's films into apps/site/public/films.

A film is a list of shots of the public demo or of a terminal: captions, where
the view moves, what is marked and where the pointer clicks. Every frame is
drawn by film.js in a browser and joined by ffmpeg, so the text stays sharp and
a film can be made again when a screen changes. Each has a wide cut and a tall
one for phones, and no sound.

Everything shown is real: the screens are the demo's, and what an agent or
`mb` says is from a real run, shortened. The terminal's window and the pointer
are drawn. A film's page says what was left out.

    uv run python apps/site/scripts/films/films.py <captures> [film ...] --stills 1.5,8

<captures> holds the pictures that captures.py takes of the demo. A place in a
shot is in the capture's own pixels: look at the stills after new captures.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

from PIL import Image
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
TOKENS = ROOT / "packages/tokens"
OUT = ROOT / "apps/site/public/films"
FPS = 30
SIZES = {"wide": (1280, 800), "tall": (720, 900)}
WORKERS = 4

Shot = dict[str, Any]


def fonts() -> str:
    base = TOKENS / "node_modules"
    inter = base / "@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2"
    plex = base / "@fontsource/ibm-plex-mono/files"
    if not inter.is_file():
        raise SystemExit(f"{inter.relative_to(ROOT)} is missing: pnpm install")
    faces = [f'"Inter Variable"; font-weight: 100 900; src: url("{inter.as_uri()}")']
    for weight in (400, 600):
        file = plex / f"ibm-plex-mono-latin-{weight}-normal.woff2"
        faces.append(
            f'"IBM Plex Mono"; font-weight: {weight}; src: url("{file.as_uri()}")'
        )
    return "".join(f"@font-face {{ font-family: {face}; }}\n" for face in faces)


def style() -> str:
    site = (ROOT / "apps/site/src/styles/site.css").read_text()
    glow = re.search(
        r":where\(\[data-glow\]\) \{.*?\n\}\n\[data-glow\] \{.*?\n\}", site, re.S
    )
    if glow is None:
        raise SystemExit("site.css has no [data-glow] rule")
    reset = "* { box-sizing: border-box; margin: 0; }"
    tokens = (TOKENS / "tokens.css").read_text()
    return "\n".join(
        [fonts(), tokens, glow.group(0), reset, (HERE / "film.css").read_text()]
    )


def terminal(title: str, body: str, size: str = "") -> str:
    dots = "<span></span>" * 3
    return (
        f'<div class="bar">{dots}<em>{title}</em></div>'
        f'<div class="body {size}">{body}</div>'
    )


def end(heading: str, address: str, line: str) -> str:
    return f"<h2>{heading}</h2><div>{address}</div><p>{line}</p>"


def typed(text: str, start: float, stop: float) -> str:
    return f'<div class="ask" data-type="{start} {stop}">{text}</div>'


def rows(table: list[tuple[str, ...]], start: float, step: float) -> str:
    lines = [
        f'<tr data-at="{start + step * index:.2f}">'
        + "".join(f"<td>{cell}</td>" for cell in row)
        + "</tr>"
        for index, row in enumerate(table)
    ]
    return f"<table>{''.join(lines)}</table>"


DEMO = "demo.metricsbook.io"
OPEN = "Open to everyone, no sign-up. Sample data."


def two(wide: str, tall: str, cut: str) -> str:
    return wide if cut == "wide" else tall


def say(text: str, start: float, stop: float, cut: str) -> list[str | float]:
    """A caption. The slash is where it breaks in the tall cut."""
    return [text.replace(" / ", two(" ", "<br>", cut)), start, stop]


def check_a_number(cut: str) -> Shot:
    """An agent's number, the same number in the report, and its definition."""
    wide = cut == "wide"
    channels = [
        ("Channel", "Net sales (\u20ac)", "Share"),
        ("No tracked visit", "106,249", "24.0%"),
        ("Direct", "89,526", "20.2%"),
        ("Paid search", "57,877", "13.1%"),
        ("Email", "56,891", "12.9%"),
        ("Organic search", "51,239", "11.6%"),
        ("Paid social", "50,088", "11.3%"),
        ("Affiliate", "17,700", "4.0%"),
        ("Referral", "13,075", "3.0%"),
    ]
    metric = two("total_net_sales_excl_vat", "net sales", cut)
    calls = [
        ("search", '"net sales by channel"', "total_net_sales_excl_vat"),
        ("get_metric", metric, "definition, caveats, who may see it"),
        ("query", "net sales by channel, 1 to 30 November", "8 rows"),
    ]
    body = typed("What were our net sales last month, by channel?", 0.35, 2.6)
    for index, (name, argument, result) in enumerate(calls):
        body += (
            f'<div class="call" data-at="{3.2 + index * 0.7:.1f}"><b>{name}</b> '
            f"{argument} <q>\u2192 {result}</q></div>"
        )
    body += (
        '<p data-at="5.5">Net sales excl. VAT for last month (November 2026) were '
        '<b class="mark" data-mark="7.7">\u20ac442,643</b>. Here they are by '
        "marketing channel:</p>"
    )
    body += rows(channels, 5.85, 0.13)
    tile = [313, 147, 260, 96] if wide else [31.6, 199.4, 259.4, 96]
    report = {
        "from": 9.4,
        "to": 17.1,
        "size": [1520, 950] if wide else [620, 775],
        "images": [[f"check-{cut}-report.png", 0]],
        "view": [
            [0, 0, 0, 0, 0.758 if wide else 1.045],
            [11.4, 13.0, *([285, 124, 2.05] if wide else [5, 178, 1.85])],
        ],
        "marks": [
            {
                "kind": "spot",
                "box": tile,
                "pad": 13,
                "from": 13,
                "pill": "Claude Code said <b>\u20ac442,643</b>",
            }
        ],
        "clicks": [[16.8, tile[0] + tile[2] * 0.52, tile[1] + 53]],
    }
    definition = {
        "from": 16.6,
        "to": 26.9,
        "size": [1520, 950] if wide else [430, 1500],
        "images": [[f"check-{cut}-definition.png", 0]],
        "view": (
            [
                [0, 0, 0, 0, 0.758],
                [18.7, 20.2, 275, 25, 1.25],
                [22.4, 23.9, 275, 441, 1.25],
            ]
            if wide
            else [[0, 0, 0, 0, 1.507], [22.4, 24.0, 0, 745, 1.507]]
        ),
        "marks": [
            {
                "kind": "hl",
                "box": [304, 258, 448, 26] if wide else [12, 331, 392, 45],
                "from": 20.0 if wide else 19.2,
            },
            {
                "kind": "hl",
                "box": [304, 713, 566, 26] if wide else [12, 919, 392, 45],
                "from": 23.9,
            },
        ],
    }
    title = "Claude Code, connected to Metrics Book"
    return {
        "length": 31,
        "still": 14.6,
        "ends": 27.1,
        "end": end("Check one yourself", DEMO, OPEN),
        "captions": [
            say("Ask your agent / for a number", 0, 7.4, cut),
            say("Is it right? / Check it.", 7.7, 9.8, cut),
            say("The report has / the same number", 10.1, 15.0, cut),
            say("Click it to see / how it's counted", 15.3, 17.2, cut),
            say("One definition, / in plain words", 17.6, 22.2, cut),
            say("Your report and your / agent both use it", 22.5, 26.8, cut),
        ],
        "windows": [
            {"from": 0, "to": 9.9, "html": terminal(title, body)},
            report,
            definition,
        ],
    }


def why_it_moved(cut: str) -> Shot:
    """A month 56% up, what moved it, and where it came from."""
    wide = cut == "wide"
    tile = [313, 147, 180, 96] if wide else [29, 199.4, 167, 96]
    bars = (
        [[322, 888, 830, 40], [322, 949, 830, 40], [322, 1010, 830, 40]]
        if wide
        else [[34, 1157, 362, 50], [34, 1218, 362, 50], [34, 1279, 362, 50]]
    )
    cards = [[29, 1679, 226, 26], [29, 1887, 226, 26]]
    channels = [[571, 1298, 72, 278]] if wide else cards
    countries = [[571, 1298, 72, 138]] if wide else cards
    view = (
        [
            [0, 0, 0, 0, 0.96],
            [1.5, 3.0, 285, 124, 2.05],
            [5.6, 7.2, 290, 724, 1.3],
            [14.2, 15.6, 290, 1166, 1.3],
        ]
        if wide
        else [
            [0, 0, 0, 0, 1.507],
            [1.5, 2.8, 6, 180, 2.0],
            [5.6, 7.2, 0, 955, 1.507],
            [14.2, 15.6, 0, 1490, 1.507],
        ]
    )
    marks: list[Shot] = [
        {"kind": "spot", "box": tile, "pad": 13, "from": 3.0, "to": 5.4},
        {"kind": "hl", "box": bars[0], "from": 7.7, "to": 10.4},
        {"kind": "hl", "box": bars[1], "from": 10.7, "to": 13.9},
        {"kind": "hl", "box": bars[2], "from": 11.5, "to": 13.9},
        *({"kind": "hl", "box": box, "from": 15.9, "to": 18.9} for box in channels),
        *({"kind": "hl", "box": box, "from": 20.2} for box in countries),
    ]
    return {
        "length": 27,
        "still": 9.6,
        "ends": 23.3,
        "end": end("Look around yourself", DEMO, OPEN),
        "captions": [
            say("Sales are up 56%. / Why?", 0, 5.6, cut),
            say("Mostly more orders: / \u20ac199,054", 6.2, 10.3, cut),
            say("Smaller baskets and / refunds took some back", 10.6, 14.2, cut),
            say("Every channel / grew", 14.6, 18.0, cut),
            say("And every country, / one click away", 18.3, 23.0, cut),
        ],
        "windows": [
            {
                "from": 0,
                "to": 23.1,
                "size": [1200, 1900] if wide else [430, 3000],
                "images": [[f"why-{cut}-1.png", 0], [f"why-{cut}-2.png", 19.3]],
                "view": view,
                "marks": marks,
                "clicks": [[19.2, 410, 1224] if wide else [19.2, 126, 1526]],
            }
        ],
    }


def order_in_an_app(cut: str) -> Shot:
    """A purchase order from the list to the supplier, and what is shown first."""
    wide = cut == "wide"
    steps = ["1list", "2new", "3line", "4units", "5panel", "6busy", "7after", "8list"]
    moments = [0, 3.6, 5.9, 7.6, 9.9, 14.9, 15.9, 19.5]
    view = (
        [
            [0, 0, 0, 0, 1.0473],
            [0.9, 2.3, 274, 60, 1.4],
            [8.0, 8.9, 274, 246, 1.4],
            [9.8, 9.95, 139, 8, 1.4],
            [15.0, 15.9, 274, 60, 1.4],
        ]
        if wide
        else [
            [0, 0, 0, 0, 1.507],
            [4.0, 4.8, 0, 62, 1.507],
            [8.0, 8.9, 0, 469, 1.507],
            [9.8, 9.95, 0, 0, 1.507],
            [15.0, 15.9, 0, 60, 1.507],
            [19.5, 20.0, 0, 42, 1.507],
        ]
    )
    marks: list[Shot] = [
        {
            "kind": "hl",
            "box": [306, 103, 338, 24] if wide else [29, 103, 336, 24],
            "from": 11.5,
            "to": 14.7,
        },
        {
            "kind": "hl",
            "box": [314, 450, 124, 42] if wide else [46, 442, 118, 40],
            "from": 16.8,
            "to": 19.2,
        },
        {
            "kind": "hl",
            "box": [293, 424, 774, 50] if wide else [22, 429, 386, 48],
            "from": 20.3,
        },
    ]
    clicks = (
        [
            [3.5, 1030, 123],
            [5.8, 680, 254],
            [7.4, 345, 306],
            [9.7, 1003, 658],
            [14.8, 349, 408],
            [19.4, 310, 84],
        ]
        if wide
        else [
            [3.5, 364, 120],
            [5.8, 215, 325],
            [7.4, 77, 377],
            [9.7, 337, 898],
            [14.8, 75, 416],
            [19.4, 54, 77],
        ]
    )
    line = "Open to everyone. The supplier is pretend."
    return {
        "length": 27,
        "still": 12.9,
        "ends": 23.3,
        "end": end("Place one yourself", DEMO, line),
        "captions": [
            say("An app for one job: / ordering stock", 0, 3.6, cut),
            say("Pick a product / and how many", 4.0, 9.8, cut),
            say("See what is sent, / before it's sent", 10.1, 14.9, cut),
            say("Sent, with your access / and on the log", 15.4, 19.4, cut),
            say("And it's / on the list", 19.7, 23.0, cut),
        ],
        "windows": [
            {
                "from": 0,
                "to": 23.1,
                "size": [1100, 700] if wide else [430, 932],
                "images": [
                    [f"app-{cut}-{step}.png", at]
                    for step, at in zip(steps, moments, strict=True)
                ],
                "view": view,
                "marks": marks,
                "clicks": clicks,
            }
        ],
    }


def caught_by_a_check(cut: str) -> Shot:
    """A metric whose name hides whether VAT is in it, refused and fixed."""

    def line(at: float, text: str, kind: str = "") -> str:
        return f'<p class="{kind}" data-at="{at}">{text}</p>'

    check = '<b class="good">$</b> mb check --only semantic_rules'
    body = typed(
        "Add a metric called net_sales_per_customer: net sales divided by the"
        " customers who ordered.",
        0.35,
        3.6,
    )
    body += (
        '<div class="call" data-at="4.2"><b>Edit</b> ecommerce_sales.dataset.aml</div>'
    )
    body += line(5.0, check, "mono")
    body += line(
        5.8,
        '<b class="bad">FAIL</b> metric net_sales_per_customer: a money metric\'s'
        ' name must end in <b class="bad">_excl_vat</b> or'
        ' <b class="bad">_incl_vat</b>',
        "mono",
    )
    body += (
        '<div class="call" data-at="11.0"><b>Edit</b> ecommerce_sales.dataset.aml</div>'
    )
    body += line(
        11.6,
        "metric average_net_sales_per_customer"
        '<b class="mark tight" data-mark="15.6">_excl_vat</b>',
        "mono",
    )
    body += line(12.6, check, "mono")
    body += line(13.4, '<b class="good">pass</b> 1 check: 1 passed', "mono")
    title = "Claude Code, in a Metrics Book project"
    return {
        "length": 23,
        "still": 9.6,
        "ends": 19.6,
        "end": end(
            "See what it checks",
            "metricsbook.io",
            "Open source, and it runs where your agent works.",
        ),
        "captions": [
            say("Ask your agent / for a new metric", 0, 5.4, cut),
            say("With VAT or without? / The check asks.", 5.7, 10.5, cut),
            say("The agent / fixes the name", 10.8, 15.0, cut),
            say("Now everyone can read / what it counts", 15.3, 19.3, cut),
        ],
        "windows": [{"from": 0, "to": 19.4, "html": terminal(title, body, "large")}],
    }


FILMS = {
    "check-a-number": check_a_number,
    "why-it-moved": why_it_moved,
    "order-in-an-app": order_in_an_app,
    "caught-by-a-check": caught_by_a_check,
}


def sheet(film: Shot, cut: str, captures: Path, folder: Path) -> Path:
    for window in film["windows"]:
        for image in window.get("images", []):
            file = captures / image[0]
            if not file.is_file():
                raise SystemExit(f"{file} is missing: run captures.py")
            image[0] = file.as_uri()
    page = folder / "film.html"
    page.write_text(
        f'<!doctype html><meta charset="utf-8"><style>{style()}</style>'
        f'<div class="film {cut}" data-glow="home"></div>'
        f"<script>const FILM = {json.dumps(film)};\n"
        f"{(HERE / 'film.js').read_text()}</script>"
    )
    return page


def draw(job: tuple[Path, str, list[tuple[int, float]], Path]) -> None:
    page, cut, moments, folder = job
    width, height = SIZES[cut]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        tab = browser.new_page(
            viewport={"width": width, "height": height}, device_scale_factor=1.5
        )
        tab.goto(page.as_uri())
        tab.evaluate(
            "document.fonts.ready.then(() =>"
            " Promise.all([...document.images].map(image => image.decode())))"
        )
        for number, moment in moments:
            tab.evaluate("t => render(t)", moment)
            tab.screenshot(path=folder / f"{number:05d}.jpg", type="jpeg", quality=96)
        browser.close()


def join(frames: Path, name: str, cut: str) -> list[Path]:
    """The film twice: AV1, less than half the size at the same sharpness, and
    H.264 for a browser that can't play AV1."""
    # The frames are JPEGs, whose colours are stored another way than a
    # video's: without the conversion every green comes out stronger.
    colours = (
        "scale=in_color_matrix=bt601:in_range=pc:out_range=tv:out_color_matrix=bt709"
        ":flags=accurate_rnd+full_chroma_int,format="
    )
    tags = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"]
    # The index first, so a film plays before all of it has arrived.
    tags += ["-g", "300", "-movflags", "+faststart"]
    source = ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS)]
    source += ["-i", str(frames / "%05d.jpg"), "-vf"]
    av1 = [colours + "yuv420p10le", "-c:v", "libsvtav1", "-preset", "3", "-crf", "50"]
    h264 = [colours + "yuv420p", "-c:v", "libx264", "-preset", "veryslow"]
    h264 += ["-crf", "27", "-tune", "animation"]
    if cut == "tall":
        # Keeps the film at level 4.0, which an old phone's chip plays.
        h264 += ["-refs", "4"]
    written = []
    for kind, codec in (("av1.mp4", av1), ("mp4", h264)):
        out = OUT / f"{name}-{cut}.{kind}"
        quiet = {**os.environ, "SVT_LOG": "1"}
        subprocess.run([*source, *codec, *tags, str(out)], check=True, env=quiet)
        written.append(out)
    return written


def poster(frame: Path, out: Path) -> None:
    """The still before play. The page puts its play button on it."""
    picture = Image.open(frame).convert("RGB")
    width = 1600 if picture.width > picture.height else 1000
    height = round(picture.height * width / picture.width)
    small = picture.resize((width, height), Image.Resampling.LANCZOS)
    small.save(out, "WEBP", quality=82, method=6)


def make(name: str, cut: str, captures: Path, stills: list[float]) -> list[Path]:
    film = FILMS[name](cut)
    with tempfile.TemporaryDirectory() as scratch:
        folder = Path(scratch)
        page = sheet(film, cut, captures, folder)
        if stills:
            kept = captures / "stills" / f"{name}-{cut}"
            kept.mkdir(parents=True, exist_ok=True)
            for old in kept.glob("*.jpg"):
                old.unlink()
            draw((page, cut, list(enumerate(stills)), kept))
            return [kept]
        moments = [(n, n / FPS) for n in range(round(film["length"] * FPS))]
        size = len(moments) // WORKERS + 1
        jobs = [
            (page, cut, moments[start : start + size], folder)
            for start in range(0, len(moments), size)
        ]
        with ProcessPoolExecutor(WORKERS) as pool:
            list(pool.map(draw, jobs))
        still = OUT / f"{name}-{cut}.webp"
        poster(folder / f"{round(film['still'] * FPS):05d}.jpg", still)
        return [*join(folder, name, cut), still]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("captures", type=Path, help="the folder captures.py filled")
    parser.add_argument("films", nargs="*", help=f"any of {', '.join(FILMS)}")
    parser.add_argument("--cut", choices=SIZES, help="one cut only")
    parser.add_argument("--stills", help="draw only these seconds, to look at")
    arguments = parser.parse_args()
    captures = arguments.captures.resolve()
    stills = [float(second) for second in (arguments.stills or "").split(",") if second]
    OUT.mkdir(parents=True, exist_ok=True)
    for name in arguments.films or FILMS:
        for cut in [arguments.cut] if arguments.cut else SIZES:
            for path in make(name, cut, captures, stills):
                size = f" {path.stat().st_size // 1024} KB" if path.is_file() else ""
                print(f"{path}{size}")


if __name__ == "__main__":
    main()
