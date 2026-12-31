"""Changing the brand, all or nothing.

A change is a function from the brand as it is to the brand as it should be. The
result is checked as a whole before a single file is written, so a refused change
leaves the project as it was, and `--dry-run` is the same run without the writes.
"""

import difflib
import json
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path

from metrics_book.brand import BRAND_FOLDER, DEFAULTS, LOOK, BrandError, Settings
from metrics_book.brand.assets import (
    EXTENSIONS,
    ensure_inside,
    project_files,
    read_folder,
    read_plain,
    safe_remove,
    safe_write,
)
from metrics_book.brand.check import check_brand
from metrics_book.brand.look import drawn_modes, merged, modes_of
from metrics_book.brand.media import read_media
from metrics_book.brand.rail import Rail, resolve_rail
from metrics_book.brand.svg import check_svg, clean_svg
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import Result, warning
from metrics_book.palettes import MODES, Palette, rules
from metrics_book.palettes.resolve import (
    PALETTES_FOLDER,
    PaletteError,
    resolve,
    resolve_project,
    with_modes,
)
from metrics_book.project import (
    DEFAULT_PALETTE,
    STACK_FILE,
    ProjectError,
    load_project,
    parse_stack,
)

BLOCK = re.compile(r"^brand:[^\n]*\n(?:(?:[ \t][^\n]*)?\n)*", re.MULTILINE)
PALETTE_LINE = re.compile(r"^palette:[^\n]*\n", re.MULTILINE)
PLAIN = re.compile(r"[A-Za-z][A-Za-z0-9 _-]*")
RESERVED = frozenset({"true", "false", "null"})


@dataclass(frozen=True)
class Brand:
    """What a project sets: the keys of its `brand:` block, its `brand/` files, and
    its palette: the name stack.yml gives, the colours that resolve to, and the
    project's own palettes/ files."""

    root: Path
    settings: dict[str, object]
    files: dict[str, bytes]
    project: str
    palette: str
    colours: Palette
    palette_files: dict[str, bytes]
    # Where each file set in this run was copied from, by file name.
    sources: dict[str, str] = field(default_factory=dict)
    # What a change worked out, such as the dark accent, for the result.
    derived: dict[str, object] = field(default_factory=dict)


Change = Callable[[Brand], Brand | list[Refusal]]


def load(root: Path) -> Brand:
    """The brand of the project at root. Raises BrandError for a link in brand/ or
    palettes/, and PaletteError for a palette that cannot resolve."""
    own = read_folder(root / PALETTES_FOLDER, lambda name: name.endswith(".yml"))
    name, colours = resolve_project(root)
    stack = load_project(root).stack
    settings = dict(stack.brand)
    files = project_files(root) | read_media(root, settings)
    return Brand(root, settings, files, stack.name, name, colours, own)


def drawn(brand: Brand) -> Palette:
    """The brand's colours in every mode the screen draws (look.drawn_modes): the
    offered modes', and under light only with a dark rail or the sign-in brand
    panel the palette's dark roles too, which palette.css keeps under `.dark` and
    the checks measure. Raises
    PaletteError when the palette cannot resolve a drawn mode."""
    return with_modes(
        brand.colours, brand.palette, brand.root, drawn_modes(brand.settings)
    )


def rail(brand: Brand, colours: Palette | None = None) -> Rail:
    """The sidebar the app draws, with the colours palette.css holds for it. colours
    are the modes to make it from, every drawn mode unless given."""
    colours = drawn(brand) if colours is None else colours
    return resolve_rail(
        brand.settings, brand.files, colours, lambda: _both_modes(brand)
    )


def _both_modes(brand: Brand) -> Palette:
    return with_modes(brand.colours, brand.palette, brand.root, MODES)


def set_settings(**values: str) -> Change:
    return lambda brand: replace(brand, settings={**brand.settings, **values})


def set_look(values: Mapping[str, object]) -> Change:
    """Lays the look keys over the project's: a mapping merges key by key, a null
    inside it returns that key to its default, and a list or text replaces."""

    def change(brand: Brand) -> Brand:
        settings = dict(brand.settings)
        for key, value in values.items():
            combined = merged(settings.get(key), value)
            if combined in ({}, None):
                settings.pop(key, None)
            else:
                settings[key] = combined
        return replace(brand, settings=settings)

    return change


def set_file(role: str, source: Path, field: str) -> Change:
    """Copies source over the role's files: `logo`, `logo-dark`, `mark`, `mark-dark`
    or `social`. field names where the path came from, for a refusal."""

    def change(brand: Brand) -> Brand | list[Refusal]:
        extension = source.suffix.lower()
        allowed = (".png",) if role == "social" else EXTENSIONS
        if extension not in allowed:
            return [
                Refusal(
                    codes.IMAGE_FORMAT,
                    field,
                    source.name,
                    f"a {' or '.join(allowed)} file",
                    "export the image as SVG (or PNG)",
                )
            ]
        try:
            data = read_plain(source, field)
        except BrandError as error:
            return error.refusals
        if extension == ".svg":
            # What is stored is the checked tree, never the bytes that came in.
            if refusals := check_svg(field, data):
                return refusals
            data = clean_svg(data)
        name = f"{role}{extension}"
        return replace(
            brand,
            files={**without(brand.files, (role,)), name: data},
            sources={**brand.sources, name: str(source.resolve())},
        )

    return change


def without(files: Mapping[str, bytes], roles: Iterable[str]) -> dict[str, bytes]:
    return {n: d for n, d in files.items() if Path(n).stem not in roles}


def run(
    root: Path,
    command: str,
    changes: list[Change] | list[Refusal],
    *,
    dry_run: bool,
    extra: Mapping[str, object] | None = None,
) -> Result:
    """Applies the changes to the project's brand and writes the result, or
    writes nothing and says why. With dry_run it only says what it would write."""
    before = load(root)
    after = before
    refusals: list[Refusal] = []
    for change in changes:
        if isinstance(change, Refusal):
            refusals.append(change)
        else:
            outcome = change(after)
            if isinstance(outcome, Brand):
                after = outcome
            else:
                refusals += outcome
    after = _in_modes(after)
    # The sign-in photo and video the settings now name, where no change set them.
    if not refusals:
        try:
            after = replace(
                after, files={**read_media(root, after.settings), **after.files}
            )
        except BrandError as error:
            refusals += error.refusals
    measured = after.colours
    # A mode drawn but not offered (a dark rail or the sign-in brand panel under
    # light only) is read from the project's palette, so only while this run leaves
    # the palette as it is; mb check and mb build measure it after any change.
    same = (after.palette, after.palette_files) == (
        before.palette,
        before.palette_files,
    )
    if same:
        try:
            measured = drawn(after)
        except PaletteError as error:
            refusals.append(error.refusal)
    checks = check_brand(after.settings, after.files, measured)
    refusals += [check.refusal() for check in checks if not check.passed]
    context = {mode: c for mode, c in measured.items() if mode not in after.colours}
    refusals += [finding.refusal for finding in rules.check(context)]
    warned: list[dict[str, object]] = []
    # Settings that are already refused may have no sidebar to resolve.
    if not refusals:
        whole = (lambda: _both_modes(after)) if same else None
        sidebar = resolve_rail(after.settings, after.files, measured, whole)
        refusals += sidebar.refusals()
        warned = [warning(refusal) for refusal in sidebar.warnings()]
    text = (root / STACK_FILE).read_text()
    new_text = stack_text(text, after.settings, after.palette)
    if not refusals:
        try:
            parse_stack(
                new_text, allow_missing_search=(root / "access/anonymous.yml").exists()
            )
        except ProjectError as error:
            refusals.append(
                Refusal(
                    codes.STACK_INVALID, STACK_FILE, str(error), "a valid file", None
                )
            )
    outside = {
        f"{BRAND_FOLDER}/{name}": source
        for name, source in after.sources.items()
        if not Path(source).is_relative_to(root)
    }
    old_files, new_files = _paths(before), _paths(after)
    diff, changed = _diff(text, new_text, old_files, new_files, outside)
    details = {"dry_run": dry_run, "diff": diff, **after.derived, **(extra or {})}
    if warned:
        earlier = after.derived.get("warnings")
        details["warnings"] = [*(earlier if isinstance(earlier, list) else []), *warned]
    if not refusals:
        try:
            _write(root, text, new_text, old_files, new_files, dry_run=dry_run)
        except BrandError as error:
            refusals = error.refusals
    if refusals:
        return Result((), tuple(checks), tuple(refusals), {**details, "diff": ""})
    return Result(tuple(changed), tuple(checks), (), details)


def _in_modes(brand: Brand) -> Brand:
    """The brand with colours for the modes its settings offer: one it no longer
    offers is dropped, and one it newly offers is resolved from the project."""
    offered = modes_of(brand.settings)
    colours: Palette = {mode: c for mode, c in brand.colours.items() if mode in offered}
    if len(colours) < len(offered):
        colours = resolve(brand.palette, brand.root, modes=offered)
    return replace(brand, colours=colours)


def stack_text(text: str, settings: Settings, palette: str) -> str:
    """stack.yml's text with this `brand:` block and this `palette:` line."""
    return _with_palette(_with_block(text, settings), palette)


def _with_block(text: str, settings: Settings) -> str:
    ordered = {key: settings[key] for key in (*DEFAULTS, *LOOK) if key in settings}
    lines = [f"  {key}: {_scalar(value)}\n" for key, value in ordered.items()]
    block = "brand:\n" + "".join(lines) if lines else ""
    if BLOCK.search(text):
        return BLOCK.sub(lambda _: block, text, count=1)
    if not block:
        return text
    return text + ("\n" if text.endswith("\n") else "\n\n") + block


def _with_palette(text: str, name: str) -> str:
    """text with its top-level `palette:` set to name; the default is no line."""
    found = PALETTE_LINE.search(text)
    if name == DEFAULT_PALETTE:
        return text[: found.start()] + text[found.end() :] if found else text
    line = f"palette: {name}\n"
    if found:
        return text[: found.start()] + line + text[found.end() :]
    return text + ("" if text.endswith("\n") else "\n") + line


def _paths(brand: Brand) -> dict[str, bytes]:
    """Every file the brand is made of, by its path in the project."""
    return {f"{BRAND_FOLDER}/{n}": d for n, d in brand.files.items()} | {
        f"{PALETTES_FOLDER}/{n}": d for n, d in brand.palette_files.items()
    }


def _scalar(value: object) -> str:
    """Plain where YAML reads the text back unchanged, quoted otherwise; a list or
    mapping is written in flow style on one line, which JSON is."""
    if not isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if PLAIN.fullmatch(value) and not value.endswith(" ") and value not in RESERVED:
        return value
    return json.dumps(value, ensure_ascii=False)


def _diff(
    old: str,
    new: str,
    before: Mapping[str, bytes],
    after: Mapping[str, bytes],
    outside: Mapping[str, str],
) -> tuple[str, list[str]]:
    changed: list[str] = []
    parts: list[str] = []
    if old != new:
        changed.append(STACK_FILE)
        parts += difflib.unified_diff(
            old.splitlines(True), new.splitlines(True), STACK_FILE, STACK_FILE
        )
    for path in sorted({*before, *after}):
        if before.get(path) == after.get(path):
            continue
        verb = "added" if path not in before else "changed"
        if path not in after:
            verb = "deleted"
        parts.append(f"{path}: {verb}, {len(after.get(path, b''))} bytes\n")
        if path in outside:
            changed.append(f"{path} (copied from {outside[path]}, outside the project)")
        else:
            changed.append(path)
    return "".join(parts), changed


def _write(
    root: Path,
    old: str,
    new: str,
    before: Mapping[str, bytes],
    after: Mapping[str, bytes],
    *,
    dry_run: bool,
) -> None:
    """Writes every changed file, each through safe_write, after checking that every
    one of them may be written; with dry_run it only checks."""
    removed = [root / path for path in before.keys() - after.keys()]
    written = {root / p: data for p, data in after.items() if before.get(p) != data}
    stack = root / STACK_FILE
    targets = [*removed, *written, *([stack] if old != new else [])]
    for target in targets:
        ensure_inside(root, target)
    if dry_run:
        return
    if old != new:
        safe_write(root, stack, new.encode())
    for path in removed:
        safe_remove(root, path)
    for path, data in written.items():
        safe_write(root, path, data)
