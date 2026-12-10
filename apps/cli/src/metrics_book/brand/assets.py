"""The brand's files: a project's `brand/` folder, and the core's defaults under
them. A role (logo, mark) is the project's when it has any file for it, so a
project's light mark is never shown beside the core's dark one. The one gap is a
project with only a dark file: the role's light file is then the core's.

Every read and write of a project's file goes through here, and none follows a
symbolic link: a link in `brand/` would make `mb brand` write to, or read from,
whatever the link names."""

import contextlib
import errno
import os
import re
import secrets
import stat
from collections.abc import Callable, Mapping
from pathlib import Path

from metrics_book.assets import ASSETS
from metrics_book.brand import (
    BRAND_FOLDER,
    CONTRAST_MIN,
    FONTS_FOLDER,
    ROLES,
    SOCIAL,
    BrandError,
)
from metrics_book.brand import png as png_module
from metrics_book.brand import svg as svg_module
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import Palette
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.resolve import resolve
from metrics_book.project import STACK_FILE

DEFAULTS_FOLDER = ASSETS / BRAND_FOLDER
EXTENSIONS = (".svg", ".png")
KNOWN = frozenset({SOCIAL, *(f"{role}{ext}" for role in ROLES for ext in EXTENSIONS)})
# A role and its dark variant are replaced together.
FAMILIES = (("logo", "logo-dark"), ("mark", "mark-dark"))
FONT_MAX_BYTES = 2 * 1024 * 1024
FONT_MAX_FILES = 16
FONT_EXTENSIONS = (".woff2", ".woff", ".ttf", ".otf")
LIMITS = {
    ".svg": svg_module.MAX_BYTES,
    ".png": png_module.MAX_BYTES,
    **dict.fromkeys(FONT_EXTENSIONS, FONT_MAX_BYTES),
}
TOO_LARGE = {
    ".svg": codes.SVG_TOO_LARGE,
    ".png": codes.PNG_TOO_LARGE,
    **dict.fromkeys(FONT_EXTENSIONS, codes.BRAND_FONT_TOO_LARGE),
}


def _refusal(code: str, field: str, value: str, rule: str, fix: str) -> BrandError:
    return BrandError([Refusal(code, field, value, rule, fix)])


def _link(field: str, shown: str) -> BrandError:
    return _refusal(
        codes.SYMLINK,
        field,
        f"{shown} is a symbolic link",
        "a plain file or folder, not a link",
        "replace the link with the file or folder itself",
    )


def _open(name: str | Path, flags: int, field: str, dir_fd: int | None = None) -> int:
    """Opens name without following a link, and without waiting on a pipe. Raises
    BrandError for a link; FileNotFoundError is for the caller."""
    try:
        return os.open(
            name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644, dir_fd=dir_fd
        )
    except OSError as error:
        if error.errno == errno.ELOOP or (
            error.errno == errno.ENOTDIR and _is_link(name, dir_fd)
        ):
            raise _link(field, str(name)) from error
        raise


def _is_link(name: str | Path, dir_fd: int | None) -> bool:
    return stat.S_ISLNK(os.lstat(name, dir_fd=dir_fd).st_mode)


def _read_open(descriptor: int, field: str, shown: str) -> bytes:
    """What an open file holds, if it is a regular file within its format's limit.
    The size is read from the open file, so what is checked is what is read, and
    a file over the limit is never read."""
    status = os.fstat(descriptor)
    if not stat.S_ISREG(status.st_mode):
        raise _refusal(
            codes.SOURCE_NOT_REGULAR,
            field,
            shown,
            "a regular file, not a folder, pipe or device",
            "name an image file",
        )
    suffix = Path(shown).suffix.lower()
    limit = LIMITS.get(suffix, max(LIMITS.values()))
    too_large = _refusal(
        TOO_LARGE.get(suffix, codes.PNG_TOO_LARGE),
        field,
        f"{status.st_size} bytes",
        f"at most {limit} bytes",
        "export a smaller file",
    )
    if status.st_size > limit:
        raise too_large
    data = b""
    # One byte past the limit: a file that grew since fstat is still caught.
    while len(data) <= limit and (chunk := os.read(descriptor, limit + 1 - len(data))):
        data += chunk
    if len(data) > limit:
        raise too_large
    return data


def read_plain(path: Path, field: str, *, dir_fd: int | None = None) -> bytes:
    """The bytes of a regular file that is not a link and not over its format's size
    limit. Raises BrandError otherwise; field names the file for the refusal."""
    try:
        descriptor = _open(path, os.O_RDONLY, field, dir_fd)
    except FileNotFoundError:
        raise _refusal(
            codes.IMAGE_MISSING, field, str(path), "a file", "check the path"
        ) from None
    try:
        return _read_open(descriptor, field, str(path))
    finally:
        os.close(descriptor)


def read_regular_text(path: Path, field: str) -> str:
    """Read UTF-8 text without following links or waiting on a special file."""
    descriptor = _open(path, os.O_RDONLY, field)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise _refusal(
                codes.SOURCE_NOT_REGULAR,
                field,
                str(path),
                "A regular file, not a folder, pipe or device.",
                "Use a regular UTF-8 file.",
            )
        with os.fdopen(
            descriptor, encoding="utf-8", newline="", closefd=False
        ) as stream:
            return stream.read()
    finally:
        os.close(descriptor)


def is_brand_file(name: str) -> bool:
    return name in KNOWN


def read_folder(
    folder: Path,
    wanted: Callable[[str], bool] = is_brand_file,
    most: int | None = None,
) -> dict[str, bytes]:
    """The files in folder that wanted accepts, by name: the brand's by default, and
    other files are not. A folder or a file that is a link is refused, and the files
    are opened from the folder's own descriptor, so a link put in place after the
    folder was opened is not followed. With `most`, more wanted files than that are
    refused before any is read."""
    try:
        directory = _open(folder, os.O_RDONLY | os.O_DIRECTORY, folder.name)
    except FileNotFoundError:
        return {}
    except NotADirectoryError:
        return {}
    try:
        names = [name for name in sorted(os.listdir(directory)) if wanted(name)]
        if most is not None and len(names) > most:
            raise _refusal(
                codes.BRAND_FONT_TOO_MANY,
                f"{BRAND_FOLDER}/{folder.name}",
                f"{len(names)} files",
                f"at most {most} files",
                f"delete {len(names) - most} files, such as {names[-1]}",
            )
        return {
            name: read_plain(Path(name), f"{folder.name}/{name}", dir_fd=directory)
            for name in names
        }
    finally:
        os.close(directory)


def project_of(path: Path) -> Path | None:
    """The project a file sits in: the nearest folder above it with a stack.yml. The
    folder is resolved and the file is not, so a link in brand/ is found in its own
    project and not skipped as a file elsewhere."""
    folder = path.parent.resolve()
    for directory in (folder, *folder.parents):
        if (directory / STACK_FILE).is_file():
            return directory
    return None


def is_font_name(name: str) -> bool:
    return Path(name).suffix.lower() in FONT_EXTENSIONS


def project_files(root: Path) -> dict[str, bytes]:
    """The brand's files by name, with the fonts of brand/fonts/ as `fonts/<name>`."""
    fonts = read_folder(
        root / BRAND_FOLDER / FONTS_FOLDER, is_font_name, FONT_MAX_FILES
    )
    return read_folder(root / BRAND_FOLDER) | {
        f"{FONTS_FOLDER}/{name}": data for name, data in fonts.items()
    }


def ensure_inside(root: Path, target: Path) -> None:
    """Raises BrandError unless target is inside root, and neither it nor any folder
    between root and it is a symbolic link."""
    base = Path(os.path.abspath(root))
    where = Path(os.path.abspath(target))
    shown = str(target)
    if not where.is_relative_to(base):
        raise _refusal(
            codes.OUTSIDE_PROJECT,
            shown,
            str(where),
            f"a path inside the project, {base}",
            f"use a folder inside the project, like {base / '.metrics_book/state'}",
        )
    current = base
    for part in where.relative_to(base).parts:
        current = current / part
        if current.is_symlink():
            raise _refusal(
                codes.SYMLINK,
                shown,
                f"{current} is a symbolic link",
                "no symbolic link between the project and what mb writes",
                "delete the link and let mb make the folder",
            )


def open_folder(root: Path, folders: tuple[str, ...], *, create: bool) -> int:
    """A descriptor for root/folders, opened one folder at a time from the root with
    no link followed, so nothing between the check and the write can be swapped for
    a link. Missing folders are made when create is set."""
    descriptor = os.open(os.path.abspath(root), os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in folders:
            try:
                inner = _open(part, os.O_RDONLY | os.O_DIRECTORY, part, descriptor)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, 0o755, dir_fd=descriptor)
                inner = _open(part, os.O_RDONLY | os.O_DIRECTORY, part, descriptor)
            os.close(descriptor)
            descriptor = inner
    except NotADirectoryError:
        os.close(descriptor)
        raise _refusal(
            codes.SOURCE_NOT_REGULAR,
            str(root / Path(*folders)),
            "a file where a folder is needed",
            "a folder",
            "move the file away so mb can make the folder",
        ) from None
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _split(root: Path, target: Path) -> tuple[tuple[str, ...], str]:
    *folders, name = (
        Path(os.path.abspath(target)).relative_to(os.path.abspath(root)).parts
    )
    return tuple(folders), name


def safe_write(root: Path, target: Path, data: bytes) -> None:
    """Writes data to target inside root: to a new file in the same folder, then
    renamed over target, so a link or a hard link at target is replaced and never
    written through, and a reader never sees half a file. Every step is relative to
    the folder's descriptor."""
    ensure_inside(root, target)
    folders, name = _split(root, target)
    folder = open_folder(root, folders, create=True)
    temporary = f".brand-{secrets.token_hex(8)}"
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        try:
            with os.fdopen(
                os.open(temporary, flags, 0o644, dir_fd=folder), "wb"
            ) as out:
                out.write(data)
            os.replace(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temporary, dir_fd=folder)
            raise
    finally:
        os.close(folder)


def safe_remove(root: Path, target: Path) -> None:
    """Deletes target, a file inside root, the way safe_write writes it."""
    ensure_inside(root, target)
    folders, name = _split(root, target)
    folder = open_folder(root, folders, create=False)
    try:
        os.unlink(name, dir_fd=folder)
    finally:
        os.close(folder)


def effective(
    files: Mapping[str, bytes], palette: Palette | None = None
) -> dict[str, bytes]:
    """The files the product shows: the project's, and the core's where the
    project has none for a role. A social image is the project's only; without
    one, brand.icons makes it from the logo.

    With a palette, the core's tile is drawn in each mode's own `accent` with
    the lines from `tile_colours` (its `accent-ink`), and the logo's name in the
    mode's `ink`, as in Harbor's. An accent under 3:1 on that mode's surface
    gives an `ink` tile with the lines in the `surface`. The coloured copy is
    made here, each time, and never stored."""
    defaults = read_folder(DEFAULTS_FOLDER)
    shown = dict(files)
    for family in FAMILIES:
        own = {Path(name).stem for name in files} & set(family)
        # No file for the role: the core's whole family. Only the dark one: the
        # core's light file, so the role always has a light file; the project's
        # dark file is kept exactly as it is. Only a light one needs nothing,
        # as dark falls back to it.
        missing = set(family) if not own else {family[0]} - own
        shown |= {
            n: _recoloured(n, d, palette)
            for n, d in defaults.items()
            if Path(n).stem in missing
        }
    return shown


def _recoloured(name: str, data: bytes, palette: Palette | None) -> bytes:
    """The core's tile or logo with Harbor's accent, accent-ink and ink, in the
    file's mode, swapped for the palette's in that mode. Light files take the
    light palette's accent with its lines; dark files take the dark palette's
    accent with its lines. An accent under 3:1 on the mode's surface is replaced
    by that mode's ink, with the lines in that mode's surface, so the tile passes
    the contrast check. The name takes the mode's ink."""
    if palette is None:
        return data
    mode = "dark" if Path(name).stem.endswith("-dark") else "light"
    if mode not in palette:
        return data
    # Imported here: icons draws from this module.
    from metrics_book.brand.icons import tile_colours

    harbor, colours = resolve("harbor")[mode], palette[mode]
    ground = colours["accent"]
    if contrast(ground, colours["surface"]) < CONTRAST_MIN:
        # The tile's ground is the ink and its lines the surface.
        ground, lines = colours["ink"], colours["surface"]
    else:
        ground, lines = tile_colours(colours)
    swaps = {
        harbor["accent"]: ground,
        harbor["accent-ink"]: lines,
        harbor["ink"]: colours["ink"],
    }
    pattern = "|".join(re.escape(old) for old in swaps)
    return re.sub(pattern.encode(), lambda m: swaps[m.group().decode()].encode(), data)


def pick(files: Mapping[str, bytes], role: str, *, dark: bool) -> tuple[str, bytes]:
    """The name and bytes of a role's file in a mode; dark falls back to light.

    files is what `effective` returned, so a role always has a light file.
    """
    names = [f"{role}-dark{e}" for e in EXTENSIONS] if dark else []
    for name in (*names, *(f"{role}{e}" for e in EXTENSIONS)):
        if name in files:
            return name, files[name]
    raise KeyError(role)
