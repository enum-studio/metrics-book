"""The look a template ships, and putting it on a project.

A template's `look/` folder holds `look.yml`, whose `brand` and `palette` are those
keys of stack.yml, and the files that go with them under `brand/` and `palettes/`.
Installing a template leaves the look out, because a project's brand is its own.
Once put on, the look belongs to the project: templates.lock.yml does not list it,
and removing the template keeps it.
"""

import json
from dataclasses import dataclass
from itertools import dropwhile
from pathlib import Path

from metrics_book.brand import BRAND_FOLDER, edit
from metrics_book.brand.assets import safe_write
from metrics_book.dev.brand_image import checked_brand
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.palettes.resolve import PALETTES_FOLDER
from metrics_book.project import DEFAULT_PALETTE, STACK_FILE, ProjectError, parse_yaml
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template

FOLDER = "look"
DOCUMENT = "look.yml"


@dataclass(frozen=True)
class Look:
    brand: dict[str, object]
    palette: str
    files: dict[str, Path]
    """Each file of the look, by where it goes in a project."""
    settings: str
    """The two keys as look.yml writes them, which is how stack.yml gets them."""

    def worn_by(self, stack: dict[str, object]) -> bool:
        """Whether a stack.yml names exactly this look. Compared as JSON, so that
        `true` and `1` are not the same setting."""
        return _exact(stack.get("brand")) == _exact(self.brand) and (
            stack.get("palette") == self.palette
        )

    def differs_only_in_tile_label(self, stack: dict[str, object]) -> bool:
        """Whether a stack.yml wears this look except for the tile label style,
        which is what a project that took the look in 0.5.28 or before has."""
        brand = stack.get("brand")
        mine = self.brand.get("components")
        if not isinstance(brand, dict) or not isinstance(mine, dict):
            return False
        components = brand.get("components")
        if not isinstance(components, dict):
            return False
        tiles, look_tiles = components.get("kpi_tiles"), mine.get("kpi_tiles")
        if not isinstance(tiles, dict) or not isinstance(look_tiles, dict):
            return False
        if "label" not in look_tiles:
            return False
        # Only the label is swapped: a tile layout of the project's own is
        # another difference, which this fix would not mend.
        relabelled = {**tiles, "label": look_tiles["label"]}
        wanted = {**components, "kpi_tiles": relabelled}
        return (
            not self.worn_by(stack)
            and stack.get("palette") == self.palette
            and _exact({**brand, "components": wanted}) == _exact(self.brand)
        )


TILE_LABEL_FIX = (
    "Set label: plain under components.kpi_tiles in the brand of stack.yml, "
    "or run mb brand reset and then mb templates look {template}."
)


def load_look(template: Template) -> Look | None:
    """The look a template ships, or None for a template without one."""
    folder = template.root / FOLDER
    document = folder / DOCUMENT
    if not document.is_file():
        return None
    try:
        values = parse_yaml(f"{FOLDER}/{DOCUMENT}", document.read_text())
    except ProjectError as error:
        raise TemplateError(str(error)) from None
    files: dict[str, Path] = {}
    for top in (BRAND_FOLDER, PALETTES_FOLDER):
        for path in sorted((folder / top).rglob("*")):
            relative = path.relative_to(folder).as_posix()
            if path.is_symlink():
                raise TemplateError(
                    f"template {template.id} holds a symlink, {FOLDER}/{relative}. "
                    "A template holds files and folders only."
                )
            if path.is_file() and path.name != ".DS_Store":
                files[relative] = path
    # Everything below the comment at the top of the file is the two keys.
    lines = document.read_text().splitlines(keepends=True)
    settings = "".join(dropwhile(lambda line: line.startswith("#"), lines))
    return Look(values["brand"], values["palette"], files, settings)


def put_on(root: Path, template: Template) -> None:
    """Writes the template's look into the project at root.

    Refuses, and writes nothing, over a brand or a file the project already has
    and that is not this look: a brand is never replaced unasked.
    """
    look = load_look(template)
    if look is None:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            f"{template.id} ships no look",
            field="template_id",
            value=template.id,
            suggestion="Run mb help brand to make a look of your own.",
        )
    # A link in any of these paths is refused before anything is read or written.
    for name in (STACK_FILE, *look.files):
        for part in (root / name, *(root / name).parents):
            if part == root:
                break
            if part.is_symlink():
                linked = part.relative_to(root).as_posix()
                raise refuse(
                    codes.TEMPLATE_REFUSED,
                    "mb writes through no symbolic link",
                    field=linked,
                    value="a symbolic link",
                    suggestion=f"Replace {linked} with a copy of what it links to.",
                )
    stack = root / STACK_FILE
    text = stack.read_text()
    # The look already on needs no reading of the brand, so a run puts back a file
    # of it that is missing, the palette stack.yml names included.
    current = parse_yaml(STACK_FILE, text)
    worn = look.worn_by(current)
    if not worn and look.differs_only_in_tile_label(current):
        raise refuse(
            codes.TEMPLATE_REFUSED,
            "the project wears the sample look except for its tile label style",
            field="brand",
            value="label: dotted",
            suggestion=TILE_LABEL_FIX.format(template=template.id),
        )
    if not worn and _own_brand(root, look):
        raise refuse(
            codes.TEMPLATE_REFUSED,
            "the look is put on a project that still has the default brand",
            field="brand",
            value="the project's own",
            suggestion=(
                "Keep your brand, or run mb brand reset and then "
                f"mb templates look {template.id}."
            ),
        )
    in_the_way = [
        name
        for name, source in look.files.items()
        if (root / name).exists()
        and not (
            (root / name).is_file()
            and (root / name).read_bytes() == source.read_bytes()
        )
    ]
    if in_the_way:
        raise RefusalError(
            [
                Refusal(
                    codes.TEMPLATE_REFUSED,
                    name,
                    "differs from the look",
                    "mb never overwrites a file of the project's own",
                    f"Move {name} outside the project, then run "
                    f"mb templates look {template.id}.",
                )
                for name in in_the_way
            ]
        )
    for name, source in look.files.items():
        safe_write(root, root / name, source.read_bytes())
    if not worn:
        default = edit.stack_text(f"{text.rstrip()}\n", {}, DEFAULT_PALETTE).rstrip(
            "\n"
        )
        safe_write(root, stack, f"{default}\n{look.settings}".encode())
    # The same checks mb build runs, on the project as the look leaves it.
    checked_brand(root)


def _own_brand(root: Path, look: Look) -> bool:
    """Whether the project has any brand of its own, beside files of this look."""
    current = edit.load(root)
    return (
        bool(current.settings)
        or current.palette != DEFAULT_PALETTE
        or any(f"{BRAND_FOLDER}/{name}" not in look.files for name in current.files)
    )


def _exact(value: object) -> str:
    return json.dumps(value, sort_keys=True, default=str)
