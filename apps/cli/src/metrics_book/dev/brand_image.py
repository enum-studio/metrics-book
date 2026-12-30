"""The brand as the api image carries it (docs/design/brand.md, "Serving brand files
safely"): the folder mb build hands the Dockerfile as the `brand` build context.

It holds brand.json, palette.css, the logo and the mark, and every icon made from
the mark. The brand is checked first, so a bad one stops the build before any
image is made, and an image never fails at start over a brand the build let by.
"""

import contextlib
import hashlib
import json
import shutil
from pathlib import Path
from typing import cast

from metrics_book.brand import DEFAULTS, BrandError, support_link
from metrics_book.brand.app_css import stylesheet as app_stylesheet
from metrics_book.brand.assets import (
    effective,
    ensure_inside,
    is_brand_file,
    safe_write,
)
from metrics_book.brand.check import check_brand
from metrics_book.brand.edit import Brand, drawn, load, rail
from metrics_book.brand.fonts import vendored
from metrics_book.brand.icons import render_icons
from metrics_book.brand.look import SIGN_IN_TEXT, modes_of, with_defaults
from metrics_book.brand.look_css import stylesheet as look_stylesheet
from metrics_book.brand.media import SERVED, kind_of, media_names
from metrics_book.brand.rail import Rail
from metrics_book.brand.tokens import app_pins, font_files, frame
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS as DEFAULT_CONVENTIONS
from metrics_book.conventions.model import Conventions
from metrics_book.palettes import rules
from metrics_book.palettes.render import stylesheet
from metrics_book.project.styles import built_styles, check_styles
from metrics_book.project.styles import refusal as style_refusal

STAGE = Path(".metrics_book/state/brand-image")
SERVED_FROM = "/brand/"
SERVED_STYLES = "project.css"


def checked_brand(root: Path) -> Brand:
    """Validate build inputs without rendering icons or writing the stage."""
    return _checked(root)[0]


def _checked(root: Path) -> tuple[Brand, Rail]:
    """The brand that passed its checks, and the sidebar they resolved."""
    brand = load(root)
    support = {**DEFAULTS, **brand.settings}["support"]
    if support:
        support_link(str(support))
    # Every mode the screen draws: under light only, a dark rail's or the sign-in
    # brand panel's dark too.
    colours = drawn(brand)
    refusals = [
        check.refusal()
        for check in check_brand(brand.settings, brand.files, colours)
        if not check.passed
    ]
    refusals.extend(finding.refusal for finding in rules.check(colours))
    sidebar = rail(brand)
    refusals.extend(sidebar.refusals())
    refusals.extend(
        style_refusal(problem)
        for problem in check_styles(root, colours, _conventions(root))[1]
    )
    if refusals:
        raise BrandError(refusals)
    return brand, sidebar


def _conventions(root: Path) -> Conventions:
    loaded = load_conventions(root)
    return loaded.conventions if loaded else DEFAULT_CONVENTIONS


def stage_brand(root: Path) -> Path:
    """Writes the brand folder for the api image under the project and returns it.
    Raises BrandError, with every refusal, when the brand fails its checks."""
    brand, sidebar = _checked(root)
    colours = drawn(brand)
    settings = {**DEFAULTS, **brand.settings}
    support = settings["support"]
    link = support_link(str(support)) if support else ""
    # The core's dark logo and mark, which a dark rail shows, in
    # the drawn dark roles.
    shown = effective(brand.files, sidebar.colours)
    # A sidebar in the brand's colour shows them in its white; the icons keep theirs.
    on_rail = next(iter(sidebar.derived.values()), None)
    logos = (
        effective(brand.files, {**sidebar.colours, "dark": on_rail})
        if on_rail
        else shown
    )
    look = with_defaults(brand.settings)
    # The project's own font files, and the vendored files of the pinned faces the
    # look draws, which no project file of the same name can stand in for.
    fonts = {
        **font_files(brand.settings, brand.files),
        **{
            f"fonts/{shipped.name}": shipped.read()
            for pin in app_pins(brand.settings)
            for shipped in vendored(pin)
        },
    }
    # The sign-in photo and video, checked above, under the one name the api
    # serves for their kind, whatever the project named them.
    media = {
        f"sign_in_{key}": (SERVED[str(kind_of(brand.files[name]))], brand.files[name])
        for key, name in media_names(brand.settings).items()
    }
    served = dict(media.values())
    files = {
        **fonts,
        **{name: data for name, data in logos.items() if is_brand_file(name)},
        **served,
        **render_icons(shown, brand.colours),
        # Written last, from checked settings, so no project file of these names
        # can stand in for them: the access pages load both (threat model, B1).
        "look.css": look_stylesheet(
            brand.settings, brand.files, brand.colours
        ).encode(),
        "palette.css": stylesheet(
            sidebar.colours,
            modes_of(brand.settings),
            derived=sidebar.derived,
            tint=sidebar.tint,
        ).encode(),
        # What an app on an origin of its own links.
        "app.css": app_stylesheet(brand.settings, brand.files, brand.colours).encode(),
    }
    paths = {
        **{
            _key(name): f"{SERVED_FROM}{name}"
            for name in sorted(files)
            if name not in fonts and name not in served
        },
        **{key: f"{SERVED_FROM}{name}" for key, (name, _) in media.items()},
    }
    # The api reads the sign-in panel's texts; the photo and video are paths
    # above, and the focal point is in look.css. A pause button is written only
    # when the project leaves it out, and an inset only when it is none.
    sign_in = look["components"]["sign_in"]
    pause_button = cast(dict[str, object], sign_in).get("pause_button")
    components = {
        **look["components"],
        # Resolved to light or dark, the two the api and the app know.
        "rail": {**look["components"]["rail"], "style": sidebar.style},
        "sign_in": {
            **{key: value for key, value in sign_in.items() if key in SIGN_IN_TEXT},
            **({"pause_button": False} if pause_button is False else {}),
            **({"inset": "none"} if sign_in.get("inset") == "none" else {}),
        },
    }
    default_mode = look["modes"][0] if len(look["modes"]) == 1 else look["default_mode"]
    document = {
        **{key: settings[key] for key in DEFAULTS if key != "support"},
        "support": link,
        **{key: look[key] for key in ("modes", "density", "material")},
        "components": components,
        "default_mode": default_mode,
        "font_files": [name.removeprefix("fonts/") for name in fonts],
        # The values and pinned faces the SPA writes into a custom block's frame.
        "kit": frame(brand.settings, brand.colours, brand.files),
        "paths": paths,
        # paths.logo names the core's logo when the project has none; the api's
        # sign-in corner draws a logo only when it is the
        # project's own, for a light or a dark ground.
        "own_logo": any(
            Path(name).stem in ("logo", "logo-dark") for name in brand.files
        ),
        # Which of the two the project drew: a printed statement uses only a
        # logo of its own for its ground, never the core's.
        "own_logo_light": any(Path(name).stem == "logo" for name in brand.files),
        "own_logo_dark": any(Path(name).stem == "logo-dark" for name in brand.files),
    }
    # The project's styles.css as the check read it, in the core's layer and scope.
    # brand.json carries its digest, which the api holds the file to at start.
    styles = built_styles(root, colours, _conventions(root))
    if styles is not None:
        files[SERVED_STYLES] = styles.encode()
        digest = hashlib.sha256(files[SERVED_STYLES]).hexdigest()
        document["styles"] = {
            "url": f"{SERVED_FROM}{SERVED_STYLES}?v={digest[:16]}",
            "digest": digest,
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
