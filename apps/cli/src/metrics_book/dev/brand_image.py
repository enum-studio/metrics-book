"""The brand as the api image carries it (docs/design/brand.md, "Serving brand files
safely"): the folder mb build hands the Dockerfile as the `brand` build context.

It holds brand.json, palette.css, the logo and the mark, and every icon made from
the mark. The brand is checked first, so a bad one stops the build before any
image is made, and an image never fails at start over a brand the build let by.
"""

import contextlib
import json
import shutil
from pathlib import Path

from metrics_book.brand import DEFAULTS, BrandError, support_link
from metrics_book.brand.assets import effective, ensure_inside, safe_write
from metrics_book.brand.check import check_brand
from metrics_book.brand.edit import Brand, drawn, load
from metrics_book.brand.icons import render_icons
from metrics_book.brand.look import modes_of, with_defaults
from metrics_book.brand.look_css import font_files
from metrics_book.brand.look_css import stylesheet as look_stylesheet
from metrics_book.brand.tokens import frame
from metrics_book.palettes import rules
from metrics_book.palettes.render import stylesheet

STAGE = Path(".metrics_book/state/brand-image")
SERVED_FROM = "/brand/"


def checked_brand(root: Path) -> Brand:
    """Validate build inputs without rendering icons or writing the stage."""
    brand = load(root)
    support = {**DEFAULTS, **brand.settings}["support"]
    if support:
        support_link(str(support))
    # Every mode the screen draws, a dark rail's under light only too.
    colours = drawn(brand)
    refusals = [
        check.refusal()
        for check in check_brand(brand.settings, brand.files, colours)
        if not check.passed
    ]
    refusals.extend(finding.refusal for finding in rules.check(colours))
    if refusals:
        raise BrandError(refusals)
    return brand


def stage_brand(root: Path) -> Path:
    """Writes the brand folder for the api image under the project and returns it.
    Raises BrandError, with every refusal, when the brand fails its checks."""
    brand = checked_brand(root)
    colours = drawn(brand)
    settings = {**DEFAULTS, **brand.settings}
    support = settings["support"]
    link = support_link(str(support)) if support else ""
    # The core's dark logo and mark, which a dark rail shows, in the drawn dark roles.
    shown = effective(brand.files, colours)
    look = with_defaults(brand.settings)
    fonts = font_files(brand.settings, brand.files)
    files = {
        **fonts,
        **{name: data for name, data in shown.items() if not name.startswith("fonts/")},
        **render_icons(shown, brand.colours),
        # Written last, from checked settings, so no project file of these names
        # can stand in for them: the access pages load both (threat model, B1).
        "look.css": look_stylesheet(
            brand.settings, brand.files, brand.colours
        ).encode(),
        "palette.css": stylesheet(colours, modes_of(brand.settings)).encode(),
    }
    paths = {
        _key(name): f"{SERVED_FROM}{name}"
        for name in sorted(files)
        if name not in fonts
    }
    default_mode = look["modes"][0] if len(look["modes"]) == 1 else look["default_mode"]
    document = {
        **{key: settings[key] for key in DEFAULTS if key != "support"},
        "support": link,
        **{key: look[key] for key in ("modes", "density", "material", "components")},
        "default_mode": default_mode,
        "font_files": [name.removeprefix("fonts/") for name in fonts],
        # The values and pinned faces the SPA writes into a custom block's frame.
        "kit": frame(brand.settings, brand.colours),
        "paths": paths,
    }
    files["brand.json"] = (json.dumps(document, indent=2) + "\n").encode()
    target = root / STAGE
    ensure_inside(root, target)
    # A stage that cannot be cleared stops the build; only a missing one is fine.
    with contextlib.suppress(FileNotFoundError):
        shutil.rmtree(target)
    for name, data in files.items():
        safe_write(root, target / name, data)
    return target


def _key(name: str) -> str:
    """A file's name in brand.json's paths: mark-dark.svg is mark_dark, favicon.ico
    is favicon_ico, favicon.svg is favicon."""
    path = Path(name)
    return path.stem.replace("-", "_") + ("_ico" if path.suffix == ".ico" else "")
