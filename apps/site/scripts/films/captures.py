"""Takes the pictures of the public demo that films.py makes its films from.

    uv run python apps/site/scripts/films/captures.py <captures> [film ...]

It prints where the things a film points at sit, in the capture's own pixels:
compare them with the shots in films.py after a change of a screen.
`order-in-an-app` sends one order to the demo's pretend supplier for each cut.
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from playwright.sync_api import Browser, Locator, Page, sync_playwright

DEMO = "https://demo.metricsbook.io"
OVERVIEW = f"{DEMO}/pages/management/overview?period=last_month"
NET_SALES = "main a[href$='/total_net_sales_excl_vat']"


def tab(browser: Browser, width: int, height: int, scale: float) -> Page:
    context = browser.new_context(
        viewport={"width": width, "height": height},
        device_scale_factor=scale,
        color_scheme="light",
        reduced_motion="reduce",
    )
    return context.new_page()


def settle(page: Page) -> None:
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(2500)
    if "demo is busy" in page.inner_text("body"):
        raise SystemExit("the demo is busy, try again in a minute")


def tell(name: str, **places: Locator) -> None:
    for thing, locator in places.items():
        box = locator.first.bounding_box() or {}
        print(name, thing, json.dumps([round(value) for value in box.values()]))


def check_a_number(browser: Browser, cut: str, folder: Path) -> None:
    wide = cut == "wide"
    page = tab(browser, *((1520, 950, 3) if wide else (620, 775, 3)))
    page.goto(OVERVIEW)
    settle(page)
    page.locator(NET_SALES).first.hover()
    page.wait_for_timeout(500)
    page.screenshot(path=folder / f"check-{cut}-report.png")
    tell(f"check {cut}", tile=page.locator(NET_SALES))
    page = tab(browser, *((1520, 950, 3) if wide else (430, 1500, 3)))
    page.goto(f"{DEMO}/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat")
    settle(page)
    page.screenshot(path=folder / f"check-{cut}-definition.png")
    tell(
        f"check {cut}",
        measures=page.get_by_text("What customers paid for items, after"),
        adds_up=page.get_by_text("How it adds up", exact=True),
        left_out=page.get_by_text("Left out:"),
    )


def why_it_moved(browser: Browser, cut: str, folder: Path) -> None:
    page = tab(browser, *((1200, 1900, 3) if cut == "wide" else (430, 3000, 3)))
    page.goto(OVERVIEW)
    settle(page)
    page.screenshot(path=folder / f"why-{cut}-1.png")
    country = page.get_by_text("Country", exact=True)
    tell(
        f"why {cut}",
        tile=page.locator(NET_SALES),
        moved=page.get_by_text("What moved net sales", exact=True),
        where=page.get_by_text("Where sales grow and fall", exact=True),
        country=country,
        growth=page.get_by_text("36.9%"),
        last=page.get_by_text("22.3%"),
    )
    country.first.click()
    settle(page)
    page.mouse.move(2, 2)
    page.screenshot(path=folder / f"why-{cut}-2.png")


def order_in_an_app(browser: Browser, cut: str, folder: Path) -> None:
    page = tab(browser, *((1100, 700, 3) if cut == "wide" else (430, 932, 3)))
    page.goto(f"{DEMO}/apps/app_starter/orders")
    settle(page)
    app = next(frame for frame in page.frames if "orders-demo" in frame.url)
    name = f"app {cut}"

    def keep(step: str) -> None:
        page.wait_for_timeout(1200)
        page.screenshot(path=folder / f"app-{cut}-{step}.png")

    new = app.get_by_text("New order")
    tell(name, new=new)
    keep("1list")
    new.first.click()
    add = app.locator("select").nth(1)
    keep("2new")
    tell(name, add=add)
    add.select_option(index=1)
    units = app.locator("input[type=number]")
    keep("3line")
    tell(name, units=units)
    units.first.fill("40")
    app.evaluate("document.activeElement.blur()")
    send = app.locator("button", has_text="Send to")
    keep("4units")
    tell(name, send=send)
    send.first.click()
    confirm = page.get_by_role("button", name="Confirm", exact=True)
    keep("5panel")
    tell(
        name,
        confirm=confirm,
        logged=page.get_by_text("with your access and is logged"),
        panel=page.locator("dialog[open]"),
    )
    confirm.last.click()
    page.wait_for_timeout(350)
    page.screenshot(path=folder / f"app-{cut}-6busy.png")
    app.get_by_text("Expected").first.wait_for()
    keep("7after")
    back = app.get_by_text("\u2039 Orders")
    tell(name, sent=app.get_by_text("Sent").last, back=back)
    back.first.click()
    app.get_by_text("New order").first.wait_for()
    keep("8list")
    tell(name, row=app.locator("a", has_text="Nordic Knit").last)


def where_a_miss_starts(browser: Browser, cut: str, folder: Path) -> None:
    wide = cut == "wide"
    page = tab(browser, *((1500, 1150, 3) if wide else (430, 2600, 3)))
    page.goto(f"{DEMO}/goals?view={'map' if wide else 'list'}")
    settle(page)
    page.screenshot(path=folder / f"goals-{cut}.png")
    goals = {
        "profit": "Total expected contribution profit excl VAT",
        "sales": "Total net sales excl VAT",
        "orders": "Number of orders",
        "sessions": "Number of sessions",
        "conversion": "Conversion rate",
    }
    main = page.locator("main")
    tell(
        f"goals {cut}",
        **{key: main.get_by_text(name, exact=True) for key, name in goals.items()},
    )


def emails_stay_masked(browser: Browser, cut: str, folder: Path) -> None:
    page = tab(browser, *((1200, 700, 3) if cut == "wide" else (430, 932, 3)))
    page.goto(f"{DEMO}/catalog/policy-tags")
    settle(page)
    page.screenshot(path=folder / f"tags-{cut}.png")
    tell(f"tags {cut}", hash=page.get_by_text("A hash", exact=True))


def what_to_reorder(browser: Browser, cut: str, folder: Path) -> None:
    page = tab(browser, *((1440, 900, 3) if cut == "wide" else (430, 932, 3)))
    page.goto(f"{DEMO}/pages/products/reorder")
    settle(page)
    app = page.frames[-1]
    page.screenshot(path=folder / f"reorder-{cut}-1.png")
    name = f"reorder {cut}"
    weeks = app.get_by_text("4 weeks", exact=True)
    tell(
        name,
        eight=app.get_by_text("8 weeks", exact=True),
        weeks=weeks,
        category=app.locator("select"),
        total=app.get_by_text("Order ").first,
        first=app.locator("tbody tr").first,
    )
    weeks.first.click()
    page.wait_for_timeout(1500)
    page.mouse.move(2, 2)
    page.screenshot(path=folder / f"reorder-{cut}-2.png")
    app.locator("select").first.select_option("footwear")
    page.wait_for_timeout(1500)
    page.screenshot(path=folder / f"reorder-{cut}-3.png")
    tell(name, total=app.get_by_text("Order ").first)


FILMS: dict[str, Callable[[Browser, str, Path], None]] = {
    "check-a-number": check_a_number,
    "why-it-moved": why_it_moved,
    "order-in-an-app": order_in_an_app,
    "where-a-miss-starts": where_a_miss_starts,
    "emails-stay-masked": emails_stay_masked,
    "what-to-reorder": what_to_reorder,
}


def take(cut: str, films: list[str], folder: Path) -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for film in films:
            FILMS[film](browser, cut, folder)
        browser.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("captures", type=Path, help="where the pictures go")
    parser.add_argument("films", nargs="*", help=f"any of {', '.join(FILMS)}")
    arguments = parser.parse_args()
    folder = arguments.captures.resolve()
    folder.mkdir(parents=True, exist_ok=True)
    films = arguments.films or list(FILMS)
    # Two at a time at most: the demo limits what one address may ask.
    with ThreadPoolExecutor(2) as pool:
        for _ in pool.map(lambda cut: take(cut, films, folder), ("wide", "tall")):
            pass


if __name__ == "__main__":
    main()
