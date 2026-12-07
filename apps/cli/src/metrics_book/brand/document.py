"""`mb brand apply`: a document of brand keys read as the changes it asks for."""

import copy
import difflib
import os
import stat
from dataclasses import replace
from pathlib import Path

import yaml

from metrics_book.brand import BRAND_FOLDER, DEFAULTS, LOOK
from metrics_book.brand.accent import set_accent, set_palette
from metrics_book.brand.edit import (
    Brand,
    Change,
    set_file,
    set_look,
    set_settings,
    without,
)
from metrics_book.brand.media import (
    SERVED,
    kind_of,
    limit_of,
    media_names,
    read_capped,
)
from metrics_book.brand.reset import reset_accent, reset_palette
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal

# A file path for each of these, and the file it becomes.
APPLY_FILES = {
    "logo": "logo",
    "logo_dark": "logo-dark",
    "mark": "mark",
    "mark_dark": "mark-dark",
    "social": "social",
}
# The palette: a name, or an accent (and, optionally, its dark variant).
PALETTE_KEYS = ("palette", "accent", "accent_dark")
_SHAPES: dict[type, str] = {dict: "a mapping", list: "a list", str: "a string"}
KNOWN = [*DEFAULTS, *LOOK, *APPLY_FILES, *PALETTE_KEYS]


def from_document(path: Path) -> list[Change] | list[Refusal]:
    """The changes a `mb brand apply` document asks for, or why it is refused."""
    try:
        document = yaml.safe_load(path.read_text())
    except (OSError, yaml.YAMLError) as error:
        return [Refusal(codes.BAD_DOCUMENT, str(path), str(error), "a YAML file", None)]
    if not isinstance(document, dict):
        return [
            Refusal(
                codes.BAD_DOCUMENT,
                str(path),
                type(document).__name__,
                "a mapping of brand keys",
                "write `name: Acme Metrics` style keys",
            )
        ]
    refusals = [
        Refusal(
            codes.UNKNOWN_FIELD,
            key,
            str(document[key]),
            f"one of {', '.join(KNOWN)}",
            _nearest(key),
        )
        for key in document
        if key not in KNOWN
    ] + [
        Refusal(
            codes.BAD_DOCUMENT,
            key,
            str(value),
            f"{_shape(key)}, or null for the default",
            f"write the value as {_shape(key)}",
        )
        for key, value in document.items()
        if key in KNOWN
        and value is not None
        and not isinstance(value, type(LOOK[key]) if key in LOOK else str)
    ]
    if document.get("accent_dark") and not document.get("accent"):
        refusals.append(
            Refusal(
                codes.BAD_DOCUMENT,
                "accent_dark",
                str(document["accent_dark"]),
                "an accent_dark comes with an accent",
                "add accent: with the light colour",
            )
        )
    if refusals:
        return refusals
    # A key set to null returns to its default; the others are set.
    given = {key: value for key, value in document.items() if value is not None}
    changes: list[Change] = []
    if unset := [key for key, value in document.items() if value is None]:
        changes.append(_unset(unset))
    if settings := {key: value for key, value in given.items() if key in DEFAULTS}:
        changes.append(set_settings(**settings))
    look = {key: value for key, value in given.items() if key in LOOK}
    media = _media_sources(look)
    if look:
        changes.append(set_look(look))
    changes += [
        _set_media(key, path.parent / source, f"components.sign_in.{key}")
        for key, source in media.items()
    ]
    changes += [
        set_file(role, path.parent / given[key], key)
        for key, role in APPLY_FILES.items()
        if key in given
    ]
    # A named palette first, so that an accent is written on top of it.
    if "palette" in given:
        changes.append(set_palette(given["palette"]))
    if "accent" in given:
        changes.append(set_accent(given["accent"], given.get("accent_dark")))
    return changes


def _unset(keys: list[str]) -> Change:
    def change(brand: Brand) -> Brand:
        roles = [APPLY_FILES[key] for key in keys if key in APPLY_FILES]
        settings = {k: v for k, v in brand.settings.items() if k not in keys}
        painted = replace(brand, settings=settings, files=without(brand.files, roles))
        # accent_dark alone is derived again. A null accent takes out what the
        # accent wrote; a null palette also names the default.
        if "palette" in keys:
            return reset_palette(painted)
        return reset_accent(painted) if "accent" in keys else painted

    return change


def _shape(key: str) -> str:
    """What a document's value for the key is written as."""
    return _SHAPES[type(LOOK[key]) if key in LOOK else str]


def _nearest(key: str) -> str | None:
    close = difflib.get_close_matches(key, KNOWN, n=1)
    return f"did you mean {close[0]}?" if close else None


def _media_sources(look: dict[str, object]) -> dict[str, str]:
    """Takes the sign-in photo and video out of the look: in a document each is a
    file to copy, relative to the document, as the logo is. A null stays in the
    look and only unsets the key; the file stays in brand/."""
    components = _mapping(look.get("components"))
    sign_in = components.get("sign_in")
    if not isinstance(sign_in, dict):
        return {}
    sources = {
        key: value
        for key in ("image", "video")
        if isinstance(value := sign_in.get(key), str)
    }
    if sources:
        trimmed = {k: copy.deepcopy(v) for k, v in sign_in.items() if k not in sources}
        look["components"] = {**components, "sign_in": trimmed}
    return sources


def _set_media(key: str, source: Path, field: str) -> Change:
    """Copies the photo or video at source into brand/ as sign-in.<jpg|png|webp>
    or sign-in.mp4, after its first bytes, and names it in the sign-in panel.
    brand/check.py then holds it to its rules, so a refused file writes nothing."""
    video = key == "video"
    missing = (
        codes.BRAND_SIGN_IN_VIDEO_MISSING
        if video
        else codes.BRAND_SIGN_IN_IMAGE_MISSING
    )
    wrong = codes.BRAND_SIGN_IN_VIDEO_TYPE if video else codes.BRAND_SIGN_IN_IMAGE_TYPE

    def change(brand: Brand) -> Brand | list[Refusal]:
        try:
            descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return [
                Refusal(
                    missing,
                    field,
                    str(source),
                    "a plain file, relative to the document, not a link",
                    "check the path",
                )
            ]
        try:
            if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                return [Refusal(missing, field, str(source), "a regular file", None)]
            data = read_capped(descriptor, limit_of("x.mp4" if video else "x.jpg"))
        finally:
            os.close(descriptor)
        kind = kind_of(data)
        kinds = ("mp4",) if video else ("jpeg", "png", "webp")
        if kind is None or kind not in kinds:
            return [
                Refusal(
                    wrong,
                    field,
                    f"{kind} by its first bytes" if kind else "no known signature",
                    "an MP4 file" if video else "a JPEG, PNG or WebP file",
                    "export it as MP4 with H.264 video"
                    if video
                    else "export the photo as JPEG",
                )
            ]
        name = SERVED[kind]
        components = dict(_mapping(brand.settings.get("components")))
        sign_in = dict(_mapping(components.get("sign_in")))
        # The file an earlier apply copied for this key, when it has another name.
        earlier = media_names(brand.settings).get(key)
        sign_in[key] = f"{BRAND_FOLDER}/{name}"
        components["sign_in"] = sign_in
        files = {
            n: d
            for n, d in brand.files.items()
            if not (n == earlier and n != name and n.startswith("sign-in."))
        }
        return replace(
            brand,
            settings={**brand.settings, "components": components},
            files={**files, name: data},
            sources={**brand.sources, name: str(source.resolve())},
        )

    return change


def _mapping(value: object) -> dict[str, object]:
    return value if isinstance(value, dict) else {}
