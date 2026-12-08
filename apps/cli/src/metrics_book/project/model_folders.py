"""A dbt model folder's README.md: the description of the folder.

dbt has no description of a folder of its own: folder-level `+meta` in
dbt_project.yml is copied onto each model and never kept on the folder. So a
project describes a model folder, a local package's folders included, with a
README.md in the folder itself, the file GitHub and an agent already read.

The catalog job stores each one beside the catalog graph, and the models
screen shows the first paragraph on the folder's card and the whole file at
the top of the folder's page. `mb check` warns about a model folder with no
README (`model_folder.no_readme`).

Paths here are relative to the dbt project, `transform/`, as the catalog's
model files are: `models/staging`, not `transform/models/staging`.
"""

import os
import re
import stat
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from metrics_book.project import ProjectError, parse_yaml

README = "README.md"
DBT_PROJECT = "dbt_project.yml"
# The most a README may hold. One screen of prose is far less; past this it is
# likely generated or pasted by mistake, and the catalog leaves it out.
MAX_BYTES = 32 * 1024
# The most characters the first paragraph keeps on a folder's card.
SUMMARY_LIMIT = 300


class ReadmeError(Exception):
    """A README.md that is there but cannot be used; the message says why.
    `folder_name` is true when the file is fine and the folder's name is not."""

    def __init__(self, message: str, *, folder_name: bool = False) -> None:
        super().__init__(message)
        self.folder_name = folder_name


@dataclass(frozen=True)
class FolderReadme:
    readme: str
    summary: str | None


def folders_of(files: Iterable[str]) -> list[str]:
    """Every folder that holds one of `files` at any depth, sorted: the folder
    each file sits in and every folder above it."""
    folders: set[str] = set()
    for file in files:
        parts = PurePosixPath(file.removeprefix("./")).parts[:-1]
        for depth in range(1, len(parts) + 1):
            folders.add("/".join(parts[:depth]))
    return sorted(folders)


def model_paths(transform: Path) -> list[str]:
    """The dbt project's `model-paths`, relative to `transform`: `models` by
    default. A path that leaves the project is not one."""
    paths: object = None
    project = transform / DBT_PROJECT
    if project.is_file() and not project.is_symlink():
        try:
            document = parse_yaml(
                f"transform/{DBT_PROJECT}", project.read_text(newline="")
            )
        except ProjectError:
            document = None
        if isinstance(document, dict):
            paths = document.get("model-paths")
    if not isinstance(paths, list) or not paths:
        paths = ["models"]
    found: list[str] = []
    for path in paths:
        if not isinstance(path, str):
            continue
        clean = PurePosixPath(path.removeprefix("./"))
        if clean.is_absolute() or ".." in clean.parts or not clean.parts:
            continue
        found.append(clean.as_posix())
    return found


def model_files(transform: Path) -> list[str]:
    """Every SQL model file under the project's model paths, relative to
    `transform`. Links are not followed. Python models are left out: the
    catalog places only SQL models in folders (apps/api MODEL_PATH)."""
    files: list[str] = []
    for path in model_paths(transform):
        top = transform / path
        if top.is_symlink() or not top.is_dir():
            continue
        for directory, folders, names in os.walk(top):
            folders[:] = sorted(
                name
                for name in folders
                if not name.startswith(".")
                and not (Path(directory) / name).is_symlink()
            )
            for name in names:
                if name.endswith(".sql"):
                    files.append(
                        (Path(directory) / name).relative_to(transform).as_posix()
                    )
    return sorted(files)


# The folder names the catalog stores and the api places a model in: the
# CHECK on catalog_model_folder.path and MODEL_PATH in
# apps/api/src/access/project-source.ts.
FOLDER = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*")
FOLDER_LIMIT = 1024


def read_readme(transform: Path, folder: str) -> str | None:
    """The README.md of `folder`, or None when it has none. Raises ReadmeError
    for one that is a link or sits below one, is not a regular file, is larger
    than MAX_BYTES, is not UTF-8, is empty, holds a NUL character, or sits in
    a folder whose name the catalog cannot show.

    The path is opened one folder at a time from `transform`, none followed if
    it is a link, so nothing can be swapped for a link between a check and the
    read."""
    parts = PurePosixPath(folder).parts
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise ReadmeError("it is outside the dbt project")
    try:
        current = os.open(transform, os.O_RDONLY | os.O_DIRECTORY)
    except OSError as error:
        raise ReadmeError(f"it cannot be opened ({type(error).__name__})") from error
    try:
        walked = ""
        for part in parts:
            walked = f"{walked}/{part}" if walked else part
            try:
                below = os.open(
                    part,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=current,
                )
            except FileNotFoundError:
                return None
            except OSError as error:
                if os.path.islink(transform / walked):
                    raise ReadmeError(f"{walked} is a symbolic link") from error
                raise ReadmeError(
                    f"{walked} cannot be opened ({type(error).__name__})"
                ) from error
            os.close(current)
            current = below
        try:
            descriptor = os.open(
                README, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=current
            )
        except FileNotFoundError:
            return None
        except OSError as error:
            if os.path.islink(transform / folder / README):
                raise ReadmeError(f"{folder}/{README} is a symbolic link") from error
            raise ReadmeError(
                f"it cannot be opened ({type(error).__name__})"
            ) from error
    finally:
        os.close(current)
    if not FOLDER.fullmatch(folder) or len(folder) > FOLDER_LIMIT:
        os.close(descriptor)
        raise ReadmeError(
            "the folder's name holds a character the catalog cannot show: "
            "use letters, digits, '_', '-' and '.'",
            folder_name=True,
        )
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ReadmeError("it is not a regular file")
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ReadmeError(f"it is larger than {MAX_BYTES // 1024} KiB")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ReadmeError("it is not UTF-8") from error
    if "\x00" in text:
        raise ReadmeError("it holds a NUL character")
    text = text.removeprefix("﻿").replace("\r\n", "\n").strip()
    if not text:
        raise ReadmeError("it is empty")
    return text


FENCE = re.compile(r"^\s*(```|~~~)")
HEADING = re.compile(r"^\s{0,3}#{1,6}(\s|$)")
SETEXT = re.compile(r"^\s{0,3}(=+|-+)\s*$")
IMAGE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
LINK = re.compile(r"\[([^\]]+)\](?:\([^)]*\)|\[[^\]]*\])")
AUTOLINK = re.compile(r"<((?:https?|mailto):[^>\s]+)>")
TAG = re.compile(r"</?[A-Za-z][^>]*>")
CODE = re.compile(r"`+([^`]*)`+")
EMPHASIS = re.compile(r"(?<!\w)(\*\*|__|\*|_|~~)(?=\S)(.+?)(?<=\S)\1(?!\w)")
QUOTE = re.compile(r"^\s{0,3}>\s?")
LIST = re.compile(r"^\s*([-*+]|\d+[.)])\s+")
INDENTED = re.compile(r"^( {4}|\t)")
DELIMITER = re.compile(r"^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$")
# A code span's text waits under this mark while the other marks are removed,
# so `__init__.py` keeps its underscores.
HELD = "\ue000"


def summary(readme: str) -> str | None:
    """The first paragraph of a README as plain text, at most SUMMARY_LIMIT
    characters: headings, code blocks, HTML comments, tables and rules are
    skipped, and links, emphasis and code marks are reduced to their text."""
    text = re.sub(r"<!--.*?-->", "\n\n", readme.replace("\r\n", "\n"), flags=re.S)
    blocks: list[list[str]] = [[]]
    fenced = False
    for line in text.split("\n"):
        if FENCE.match(line):
            fenced = not fenced
            blocks.append([])
        elif not fenced and line.strip():
            blocks[-1].append(line)
        elif not fenced:
            blocks.append([])
    for raw in (lines for lines in blocks if lines):
        # An indented code block, and a table under its delimiter row.
        if all(INDENTED.match(line) for line in raw):
            continue
        if len(raw) > 1 and DELIMITER.match(raw[1]):
            continue
        lines = [
            LIST.sub("", QUOTE.sub("", line))
            for index, line in enumerate(raw)
            if not HEADING.match(line)
            and not SETEXT.match(line)
            # A line underlined with === or --- is a heading too.
            and not (index + 1 < len(raw) and SETEXT.match(raw[index + 1]))
            and not line.lstrip().startswith("|")
            and not re.fullmatch(r"\s*([-*_]\s*){3,}", line)
        ]
        if not lines:
            continue
        # Only SUMMARY_LIMIT characters are kept; the cut bounds the work below.
        plain = " ".join(line.strip() for line in lines)[: SUMMARY_LIMIT * 4]
        held: list[str] = []

        def hold(match: re.Match[str], held: list[str] = held) -> str:
            held.append(match.group(1))
            return f"{HELD}{len(held) - 1}{HELD}"

        def restore(match: re.Match[str], held: list[str] = held) -> str:
            return held[int(match.group(1))]

        plain = CODE.sub(hold, plain.replace(HELD, ""))
        plain = IMAGE.sub(r"\1", plain)
        plain = LINK.sub(r"\1", plain)
        plain = AUTOLINK.sub(r"\1", plain)
        plain = TAG.sub("", plain)
        plain = EMPHASIS.sub(r"\2", plain)
        plain = re.sub(f"{HELD}(\\d+){HELD}", restore, plain)
        plain = re.sub(r"\s+", " ", plain).strip()
        if not plain:
            continue
        if len(plain) <= SUMMARY_LIMIT:
            return plain
        cut = plain[: SUMMARY_LIMIT - 1]
        space = cut.rfind(" ")
        return (cut[:space] if space > SUMMARY_LIMIT // 2 else cut).rstrip() + "…"
    return None


def read_folder_readmes(
    transform: Path, folders: Iterable[str]
) -> tuple[dict[str, FolderReadme], dict[str, str]]:
    """Each folder's README with its summary, and each folder whose README
    could not be used with the reason."""
    found: dict[str, FolderReadme] = {}
    unusable: dict[str, str] = {}
    for folder in folders:
        try:
            text = read_readme(transform, folder)
        except ReadmeError as error:
            unusable[folder] = str(error)
            continue
        if text is not None:
            found[folder] = FolderReadme(text, summary(text))
    return found, unusable
