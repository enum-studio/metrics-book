"""Draw the still each film shows before play, wide and tall, into public/films.

    uv run python apps/site/scripts/films/stills.py [film ...]

A still is drawn for its size instead of taken from the film: a frame is full of
small text, and the play button covers it. It has one idea, only figures and words
that the film shows, and a hook that says why to press play; the page's own headline
stands above. A story's still is in its file, a product film's in stills.json.
"""

import io
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from films import OUT, SIZES, sheet
from PIL import Image
from playwright.sync_api import sync_playwright
from shots import FILMS
from stories import names, still


def main() -> None:
    with TemporaryDirectory() as folder, sync_playwright() as playwright:
        # Files, not set_content: only a file may load the fonts beside it.
        pages = Path(folder)
        browser = playwright.chromium.launch()
        for cut, (width, height) in SIZES.items():
            tab = browser.new_page(
                viewport={"width": width, "height": height}, device_scale_factor=1.5
            )
            for film in sys.argv[1:] or [*FILMS, *names()]:
                held = sheet(film, still(film, cut), cut, pages, pages)
                tab.goto(held.as_uri())
                tab.evaluate("document.fonts.ready.then(() => null)")
                if wrong := tab.evaluate("fit()"):
                    raise SystemExit(f"{film} {cut} still: {'; '.join(wrong)}")
                tab.evaluate("render(800)")
                # Square on a phone, so that the still and its button stand on the
                # first screen.
                clip = {
                    "x": 0,
                    "y": 0,
                    "width": width,
                    "height": width if cut == "tall" else height,
                }
                shot = Image.open(io.BytesIO(tab.screenshot(clip=clip))).convert("RGB")
                shot.save(OUT / f"{film}-{cut}.webp", "WEBP", quality=86, method=6)
        browser.close()


if __name__ == "__main__":
    main()
