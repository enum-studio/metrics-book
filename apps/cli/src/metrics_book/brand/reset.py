"""`mb brand reset`: a part of the brand, or all of it, back to the default.

The palette file a project's accent is written into may hold a person's other
changes, so a reset takes out only the keys the accent wrote."""

from dataclasses import replace

import yaml

from metrics_book.brand.accent import ACCENT_ROLES, to_yaml
from metrics_book.brand.edit import Brand, Change, without
from metrics_book.palettes import MODES
from metrics_book.palettes.resolve import resolve
from metrics_book.project import DEFAULT_PALETTE

# The settings and the files each part is made of.
RESET_SETTINGS = {
    "name": ("name",),
    "font": ("font",),
    "locale": ("locale", "currency", "week_starts", "time_zone"),
}
RESET_FILES = {"logo": ("logo", "logo-dark"), "mark": ("mark", "mark-dark")}
RESET_PARTS = (*RESET_SETTINGS, *RESET_FILES, "accent")


def reset(part: str | None) -> Change:
    """Returns one part of the brand to the default; None returns all of it."""

    def change(brand: Brand) -> Brand:
        if part is None:
            return reset_palette(replace(brand, settings={}, files={}))
        dropped = RESET_SETTINGS.get(part, ())
        settings = {k: v for k, v in brand.settings.items() if k not in dropped}
        files = without(brand.files, RESET_FILES.get(part, ()))
        painted = replace(brand, settings=settings, files=files)
        return reset_accent(painted) if part == "accent" else painted

    return change


def reset_accent(brand: Brand) -> Brand:
    """The project's palette file without the roles an accent sets. The file goes
    when nothing else is left in it, and only then does stack.yml name the palette
    it extended."""
    name = f"{brand.project}.yml"
    own = brand.palette_files.get(name)
    if own is None or brand.palette != brand.project:
        return brand
    document = yaml.safe_load(own)
    if "extends" not in document:
        return brand
    offered = [mode for mode in MODES if mode in brand.colours]
    for mode in MODES:
        kept = {
            k: v for k, v in document.get(mode, {}).items() if k not in ACCENT_ROLES
        }
        if kept:
            document[mode] = kept
        else:
            document.pop(mode, None)
    base = resolve(document["extends"], brand.root)
    colours = {
        mode: {**brand.colours[mode], **{r: base[mode][r] for r in ACCENT_ROLES}}
        for mode in offered
    }
    files = {k: v for k, v in brand.palette_files.items() if k != name}
    if set(document) == {"extends"}:
        return replace(
            brand, palette=document["extends"], colours=colours, palette_files=files
        )
    files[name] = to_yaml(document).encode()
    return replace(brand, colours=colours, palette_files=files)


def reset_palette(brand: Brand) -> Brand:
    """The accent reset, and stack.yml naming the default palette."""
    reset = reset_accent(brand)
    if reset.palette == DEFAULT_PALETTE:
        return reset
    return replace(reset, palette=DEFAULT_PALETTE, colours=resolve(DEFAULT_PALETTE))
