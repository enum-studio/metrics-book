"""Captures the site's product screenshots from the public demo, light and dark.

Each screen is taken at 3x in both colour schemes, so the dark page shows the
app in dark and both captures show the same numbers. It writes the PNGs that
encode-shots.sh reads: <name>.png at 3840x2400 (1280x800 CSS pixels),
<name>-phone.png at 1170x2100 (390x700), stepchart.png at 1092x819, and each
again as <name>-dark.png.

    uv run python apps/site/scripts/capture-shots.py <folder> [name ...] [--base URL]
    apps/site/scripts/encode-shots.sh <folder> [name ...]

Name the screens that changed to leave the others as they are.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

DEMO = "https://demo.metricsbook.io"
WIDE = {"width": 1280, "height": 800}
PHONE = {"width": 390, "height": 700}
SCHEMES = {"light": "", "dark": "-dark"}


@dataclass(frozen=True)
class Screen:
    name: str
    path: str
    # Scroll so this element sits under the phone's top bar, as access-phone
    # does to show the masked Customer email row.
    phone_top: str | None = None


SCREENS = [
    # The page opens on month to date, which early in a month leaves its
    # monthly chart nearly empty; the year against the prior year fills it.
    Screen(
        "overview",
        "/pages/management/overview?period=year_to_date&compare=prior_year",
    ),
    Screen("goals", "/goals"),
    Screen("catalog", "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat"),
    Screen("guide", "/pages/guides/how-the-shop-makes-money"),
    Screen(
        "tests",
        "/catalog/lineage/dbt_model%3Afct_orders_base__order_lines"
        "?up=1&down=1&metrics=false&level=models&view=tests",
    ),
    Screen(
        "access",
        "/catalog/datasets/ecommerce_customers?tab=access",
        phone_top="nav.tabs",
    ),
]
# The Read page's step chart: the stock value at each month's end, last year
# against the prior year. The picture on the page is from before the chart moved
# there, so its alt text and caption (data-apps.astro) change with the next one.
# On a 430-pixel phone, where the plot is 364 pixels wide; cropped to 4:3 from
# its top, which leaves the legend off.
STEPCHART = "/pages/products/inventory?period=last_year"
STEPCHART_PAGE = {"width": 430, "height": 932}
# The api's refusal and the SPA's notice when the demo's limits are reached.
BUSY = """() => /demo_rate_limited|demo_busy|The public demo is busy/
  .test(document.body.innerText)"""
BUSY_WAIT_MS = 30_000


def settle(page: Page, url: str) -> None:
    # The demo answers a quick run of screens with demo_rate_limited (120
    # requests a minute an address); a busy screen is never a capture, so
    # wait out the window and load it again.
    for _ in range(6):
        page.goto(url, wait_until="networkidle")
        page.evaluate("document.fonts.ready")
        # Charts draw after their data arrives; nothing may still be loading.
        page.wait_for_function(
            "!document.querySelector('[aria-busy=true], .skeleton, [data-loading]')"
        )
        page.wait_for_timeout(400)
        if not page.evaluate(BUSY):
            return
        page.wait_for_timeout(BUSY_WAIT_MS)
    raise RuntimeError(f"the demo stayed busy: {url}")


def put_under_top_bar(page: Page, selector: str) -> None:
    """Scroll the element to just under the sticky top bar. The app scrolls an
    inner container, not the window, so scrollIntoView moves every one. A
    screen's route loads lazily, so its tabs may arrive after the network
    settles."""
    page.wait_for_selector(selector)
    page.evaluate(
        """selector => {
          const bar = document.querySelector('header').getBoundingClientRect();
          const element = document.querySelector(selector);
          element.style.scrollMarginTop = `${bar.height}px`;
          // A short page cannot scroll its tabs to the top; room below lets
          // it, added to the panel that paints the page's own background.
          let panel = element.parentElement;
          while (getComputedStyle(panel).backgroundColor === 'rgba(0, 0, 0, 0)')
            panel = panel.parentElement;
          panel.style.paddingBottom = `${innerHeight}px`;
          element.scrollIntoView({ block: 'start', behavior: 'instant' });
        }""",
        selector,
    )
    page.wait_for_timeout(300)


def plot_clip(page: Page) -> dict[str, float]:
    """The stock value plot, a chart block's iframe, cropped to 4:3 from
    its top, which leaves the legend off."""
    box = page.evaluate(
        """() => {
          const heading = [...document.querySelectorAll('h2')]
            .find(each => each.textContent.trim() === 'Stock value at month end');
          const frame = heading.closest('section').querySelector('iframe');
          frame.scrollIntoView({ block: 'center', behavior: 'instant' });
          const { x, y, width } = frame.getBoundingClientRect();
          return { x, y, width };
        }"""
    )
    page.wait_for_timeout(500)
    return {**box, "height": box["width"] * 3 / 4}


def capture(base: str, out: Path, names: list[str]) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for scheme, suffix in SCHEMES.items():
            options = {
                "device_scale_factor": 3,
                "color_scheme": scheme,
                "reduced_motion": "reduce",
            }
            wide = browser.new_page(viewport=WIDE, **options)  # type: ignore[arg-type]
            phone = browser.new_page(
                viewport=PHONE,
                is_mobile=True,
                **options,  # type: ignore[arg-type]
            )
            for screen in (each for each in SCREENS if each.name in names):
                settle(wide, base + screen.path)
                written.append(out / f"{screen.name}{suffix}.png")
                wide.screenshot(path=written[-1])
                settle(phone, base + screen.path)
                if screen.phone_top:
                    put_under_top_bar(phone, screen.phone_top)
                written.append(out / f"{screen.name}-phone{suffix}.png")
                phone.screenshot(path=written[-1])
            if "stepchart" in names:
                chart = browser.new_page(
                    viewport=STEPCHART_PAGE,
                    is_mobile=True,
                    **options,  # type: ignore[arg-type]
                )
                settle(chart, base + STEPCHART)
                written.append(out / f"stepchart{suffix}.png")
                chart.screenshot(path=written[-1], clip=plot_clip(chart))
                chart.close()
            wide.close()
            phone.close()
        browser.close()
    return written


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("folder", type=Path, help="where the PNGs go")
    every = [*(screen.name for screen in SCREENS), "stepchart"]
    parser.add_argument("names", nargs="*", help=f"any of {', '.join(every)}")
    parser.add_argument("--base", default=DEMO, help=f"the demo (default {DEMO})")
    arguments = parser.parse_args()
    names = arguments.names or every
    if unknown := set(names) - set(every):
        parser.error(f"no screen is called {', '.join(sorted(unknown))}")
    for path in capture(arguments.base.rstrip("/"), arguments.folder, names):
        print(path)


if __name__ == "__main__":
    main()
