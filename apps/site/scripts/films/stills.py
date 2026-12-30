"""Draw the still each film shows before play, wide and tall, into public/films.

    uv run python apps/site/scripts/films/stills.py [film ...]

A still is drawn for its size instead of taken from the film: a frame is full of
small text, and the play button covers it. It has one idea and only figures and
words that the film shows. A story's still has its hook on it; the page's own
headline stands above.
"""

import io
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from films import HERE, OUT, SIZES, sheet, style
from PIL import Image
from playwright.sync_api import sync_playwright
from shots import FILMS
from stories import names, still

EQUALS = (
    '<svg viewBox="0 0 24 24" stroke="#fff" stroke-width="3.4"'
    ' stroke-linecap="round"><path d="M4 8.5h16M4 15.5h16"/></svg>'
)
DIFFERS = EQUALS.replace("M4 15.5h16", "M4 15.5h16M17.5 4L6.5 20")
# October to November: start and end of each bar, in thousands of euros.
MOVES = [
    ("October", "", 0, 283.1, "€283,072"),
    ("More orders", "up", 283.1, 482.1, "+€199,054"),
    ("Smaller baskets", "down", 453.9, 482.1, "&minus;€28,195"),
    ("Refunds", "down", 442.6, 453.9, "&minus;€11,288"),
    ("November", "", 0, 442.6, "€442,643"),
]


def moves(cut: str) -> str:
    # The longest bar leaves room for its amount beside it.
    scale = (76 if cut == "wide" else 66) / 482.1
    rows = ""
    for name, kind, start, end, amount in MOVES:
        left, width = start * scale, (end - start) * scale
        bar = f'<i style="left:{left:.2f}%;width:{width:.2f}%"></i>'
        beside = f"left:calc({left + width:.2f}% + 14px)"
        rows += (
            f'<section class="{kind}"><span>{name}</span>'
            f'<div>{bar}<em style="{beside}">{amount}</em></div></section>'
        )
    return rows


# The way from the goal that is behind to where the miss starts, as the Goals page
# paces them, in percent of the budget or target to date.
BEHIND = [("Profit", 77), ("Net sales", 91), ("Orders", 93), ("Visits", 92)]


def slipping() -> str:
    rows = ""
    for step, (name, pace) in enumerate(BEHIND):
        last = step == len(BEHIND) - 1
        rows += (
            f'<section class="{"last" if last else ""}" style="--step:{step}">'
            f"<span>{name}</span><div><i style='width:{pace}%'></i></div>"
            f"<b>{pace}%</b></section>"
        )
    return rows


def bars(heading: str, rows: list[tuple[str, str, float, str]]) -> str:
    """Two or three amounts beside each other. A kind colours the bar."""
    lines = "".join(
        f'<section class="{kind}"><span>{name}</span>'
        f"<div><i style='width:{width}%'></i></div><b>{amount}</b></section>"
        for name, kind, width, amount in rows
    )
    return f'<div class="card bars"><small>{heading}</small>{lines}</div>'


# Returning customers a month in 2026 and 2025, from the demo's table.
CUSTOMERS = [1260, 951, 1118, 1035, 1165, 1135, 805, 1043, 1060, 1086, 1398, 1399]
YEAR_BEFORE = [1326, 953, 1107, 1075, 1195, 1057, 744, 1062, 1061, 1101, 1404, 1425]


def customers() -> str:
    before, now = (
        " ".join(
            f"{index * 60},{(1450 - value) * 0.28:.0f}"
            for index, value in enumerate(year)
        )
        for year in (YEAR_BEFORE, CUSTOMERS)
    )
    return (
        '<svg viewBox="-8 0 676 210" fill="none" stroke-width="9"'
        ' stroke-linecap="round" stroke-linejoin="round">'
        f'<polyline class="before" points="{before}"/>'
        f'<polyline points="{now}"/></svg>'
    )


def picture(film: str, cut: str) -> str:
    return {
        "where-a-miss-starts": (
            f'<div class="card slip">{slipping()}<p>It starts here</p></div>'
        ),
        "emails-stay-masked": (
            '<div class="card dark names codes"><small><i></i>Give me their email'
            " addresses</small><p>h_6955e8982a961f67</p><p>h_50516225a8e64b5d</p>"
            "<p>h_aef2d5beb0a9cad0</p></div>"
        ),
        "what-to-reorder": (
            '<div class="card order plan"><small>Stock to hold</small>'
            "<footer><b>4 weeks</b><b>8 weeks</b></footer>"
            "<small>What to buy</small><h2>\u20ac17,468</h2>"
            "<s>\u20ac100,487</s></div>"
        ),
        "a-number-in-the-terminal": (
            '<div class="card dark names lines"><p><em>$</em> mb query</p>'
            "<div><span>Denmark</span><b>\u20ac201k</b></div>"
            "<div><span>Sweden</span><b>\u20ac114k</b></div>"
            "<div><span>Germany</span><b>\u20ac76.7k</b></div>"
            "<div><span>Netherlands</span><b>\u20ac51.6k</b></div></div>"
        ),
        "a-project-in-three-commands": (
            '<div class="card dark names lines"><p><em>$</em> mb init shop</p>'
            "<p><em>$</em> mb templates install <br><u></u>ecommerce</p>"
            "<p><em>$</em> mb check</p>"
            '<div class="done"><span>20 checks</span><b>20 passed</b></div></div>'
        ),
        "the-tour": (
            '<div class="tour"><div class="card dark"><small><i></i>Ask</small>'
            "<b>\u20ac442,643</b></div>"
            '<div class="card"><small>See why</small><b class="good">+56%</b></div>'
            '<div class="card"><small>Act</small><b class="press">Confirm</b></div>'
            "</div>"
        ),
        "check-a-number": (
            '<div class="same">'
            '<div class="card dark"><small><i></i>Claude Code says</small>'
            "<b>€442,643</b></div>"
            '<div class="card"><small>The report says</small><b>€442,643.11</b></div>'
            f'<div class="equals">{EQUALS}</div></div>'
        ),
        "why-it-moved": (
            '<div class="card moved"><h1><b class="good">+56%</b>'
            f"<span>net sales in a month</span></h1>{moves(cut)}</div>"
        ),
        "order-in-an-app": (
            '<div class="card order"><h1>Send order</h1>'
            "<p><span>Supplier</span><b>Nordic Knit</b></p>"
            "<p><span>Units</span><b>40</b></p>"
            '<p class="sum"><span>Amount</span><b>6,000 DKK</b></p>'
            "<footer><b>Confirm</b><b>Cancel</b></footer></div>"
        ),
        "caught-by-a-check": (
            '<div class="card dark names">'
            "<small><b>Refused</b>With VAT or without?</small>"
            "<p><s>net_sales_per_customer</s></p>"
            '<small class="ok"><b>Passed</b></small>'
            "<p>average_net_sales_<br>per_customer<mark>_excl_vat</mark></p></div>"
        ),
        "connect-your-agent": (
            '<div class="card dark names lines"><p><em>$</em> claude mcp add</p>'
            "<div><span>Copenhagen</span><b>98,941</b></div>"
            "<div><span>Stockholm</span><b>58,371</b></div>"
            "<div><span>Aarhus</span><b>49,866</b></div></div>"
        ),
        "where-shoppers-leave": bars(
            "Checkouts that end in a purchase",
            [("Phone", "", 72.6, "72.6%"), ("Computer", "low", 44.8, "44.8%")],
        ),
        "two-return-rates": (
            '<div class="same">'
            '<div class="card"><small>Items sent back</small><b>7.4%</b></div>'
            '<div class="card"><small>Money paid back</small><b>6.3%</b></div>'
            f'<div class="equals">{DIFFERS}</div></div>'
        ),
        "ask-for-a-change": (
            '<div class="card dark names chat"><small><i></i>Change our net sales'
            " metric</small><p>I haven't changed anything.</p>"
            "<div><span>Pages that use it</span><b>10</b></div></div>"
        ),
        "where-each-euro-goes": bars(
            "Out of each euro of sales",
            [
                ("Goods", "low", 40, "40 cents"),
                ("Marketing", "low", 27, "27 cents"),
                ("Left", "", 23, "23 cents"),
            ],
        ),
        "what-ads-really-return": bars(
            "Sales from ads in November",
            [
                ("Ads claim", "low", 100, "\u20ac174k"),
                ("Orders show", "", 62.1, "\u20ac108k"),
            ],
        ),
        "ask-in-search": (
            '<div class="card asked"><h2>Are more customers coming back?</h2>'
            f"{customers()}</div>"
        ),
    }[film]


def main() -> None:
    css = style() + (HERE / "stills.css").read_text()
    with TemporaryDirectory() as folder, sync_playwright() as playwright:
        # A file, not set_content: only a file may load the fonts beside it.
        page = Path(folder) / "still.html"
        browser = playwright.chromium.launch()
        for cut, (width, height) in SIZES.items():
            tab = browser.new_page(
                viewport={"width": width, "height": height}, device_scale_factor=1.5
            )
            for film in sys.argv[1:] or [*FILMS, *names()]:
                if film in FILMS:
                    page.write_text(
                        f'<!doctype html><meta charset="utf-8"><style>{css}</style>'
                        f'<div class="film {cut}" data-glow="home">'
                        f'<div class="still">{picture(film, cut)}</div></div>'
                    )
                    tab.goto(page.as_uri())
                    tab.evaluate("document.fonts.ready.then(() => null)")
                else:
                    held = sheet(film, still(film, cut), cut, page.parent, page.parent)
                    tab.goto(held.as_uri())
                    tab.evaluate("document.fonts.ready.then(() => null)")
                    if wrong := tab.evaluate("fit()"):
                        raise SystemExit(f"{film} {cut} still: {'; '.join(wrong)}")
                    tab.evaluate("render(800)")
                # A story's still is square on a phone, so that it and its button
                # stand on the first screen.
                square = film not in FILMS and cut == "tall"
                clip = {
                    "x": 0,
                    "y": 0,
                    "width": width,
                    "height": width if square else height,
                }
                shot = Image.open(io.BytesIO(tab.screenshot(clip=clip))).convert("RGB")
                shot.save(OUT / f"{film}-{cut}.webp", "WEBP", quality=86, method=6)
        browser.close()


if __name__ == "__main__":
    main()
