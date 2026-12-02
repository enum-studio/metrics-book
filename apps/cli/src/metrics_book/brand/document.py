"""`mb brand apply`: a document of brand keys read as the changes it asks for."""

import difflib
from dataclasses import replace
from pathlib import Path

import yaml

from metrics_book.brand import DEFAULTS, LOOK
from metrics_book.brand.accent import set_accent, set_palette
from metrics_book.brand.edit import (
    Brand,
    Change,
    set_file,
    set_look,
    set_settings,
    without,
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
    if look := {key: value for key, value in given.items() if key in LOOK}:
        changes.append(set_look(look))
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
