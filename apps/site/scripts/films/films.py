"""Draws the site's films into apps/site/public/films.

A film is a list of shots of the public demo or of a terminal: captions, where
the view moves, what is marked and where the pointer clicks. A story
(stories.py) is a film of a post's or a glossary word's own example, without a
screen, and needs no captures: give any empty folder. Every frame is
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

from playwright.sync_api import sync_playwright
from shots import FILMS, Shot
from stories import names, shot, stamp

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
TOKENS = ROOT / "packages/tokens"
OUT = ROOT / "apps/site/public/films"
FPS = 30
SIZES = {"wide": (1280, 800), "tall": (720, 900)}
WORKERS = 4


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


def sheet(name: str, film: Shot, cut: str, captures: Path, folder: Path) -> Path:
    for window in film["windows"]:
        for image in window.get("images", []):
            file = captures / image[0]
            if not file.is_file():
                raise SystemExit(f"{file} is missing: run captures.py")
            image[0] = file.as_uri()
    page = folder / f"{name}.html"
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
        if wrong := tab.evaluate("fit()"):
            raise SystemExit(f"{page.stem} {cut}: {'; '.join(wrong)}")
        # A film stands still most of the time: a frame like the last is a link.
        last, drawn = "", folder
        for number, moment in moments:
            looks = tab.evaluate("t => { render(t); return film.innerHTML }", moment)
            frame = folder / f"{number:05d}.jpg"
            if looks == last:
                os.link(drawn, frame)
                continue
            tab.screenshot(path=frame, type="jpeg", quality=96)
            last, drawn = looks, frame
        browser.close()


def join(frames: Path, name: str, cut: str) -> list[Path]:
    """The film twice: AV1, less than half the size at the same sharpness, and
    H.264 for a browser that can't play AV1. A story has no picture in it and is
    small as it is, so it is written once, for every browser."""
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
    h264 += ["-crf", "29" if name in FILMS else "31", "-tune", "animation"]
    if name not in FILMS:
        # More of the bytes for the soft green behind the windows.
        h264 += ["-aq-mode", "3"]
    if cut == "tall":
        # Keeps the film at level 4.0, which an old phone's chip plays.
        h264 += ["-refs", "4"]
    written = []
    kinds = {"av1.mp4": av1, "mp4": h264} if name in FILMS else {"mp4": h264}
    for kind, codec in kinds.items():
        out = OUT / f"{name}-{cut}.{kind}"
        quiet = {**os.environ, "SVT_LOG": "1"}
        subprocess.run([*source, *codec, *tags, str(out)], check=True, env=quiet)
        written.append(out)
    return written


def make(name: str, cut: str, captures: Path, stills: list[float]) -> list[Path]:
    film = FILMS[name](cut) if name in FILMS else shot(name, cut)
    with tempfile.TemporaryDirectory() as scratch:
        folder = Path(scratch)
        page = sheet(name, film, cut, captures, folder)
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
        if name not in FILMS:
            stamp(name, film["length"])
        return join(folder, name, cut)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("captures", type=Path, help="the folder captures.py filled")
    parser.add_argument("films", nargs="*", help="a name in shots.py or src/films/")
    parser.add_argument("--cut", choices=SIZES, help="one cut only")
    parser.add_argument("--stills", help="draw only these seconds, to look at")
    arguments = parser.parse_args()
    captures = arguments.captures.resolve()
    stills = [float(second) for second in (arguments.stills or "").split(",") if second]
    OUT.mkdir(parents=True, exist_ok=True)
    for name in arguments.films or [*FILMS, *names()]:
        for cut in [arguments.cut] if arguments.cut else SIZES:
            for path in make(name, cut, captures, stills):
                size = f" {path.stat().st_size // 1024} KB" if path.is_file() else ""
                print(f"{path}{size}")


if __name__ == "__main__":
    main()
