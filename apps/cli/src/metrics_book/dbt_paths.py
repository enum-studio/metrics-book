"""The folders a dbt_project.yml tells dbt to read, held to transform/.

The jobs image's build caches dbt's work by that one folder, so a file dbt reads
anywhere else could change without the cached answer changing. `mb check` and
`mb build` refuse such a path before any image is built, from the file's text. The
image build refuses it again on what dbt's own loader returns, with its links
(`image_dbt paths`), so a file this module reads otherwise than dbt does still stops.
"""

from collections.abc import Iterator
from pathlib import Path, PurePosixPath

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import parse_yaml

INSTALL_PATH = "packages-install-path"
PACKAGES = "dbt_packages"
# dbt runs the command v2_parser names instead of its own parser.
COMMAND_FLAGS = ("use_v2_parser", "v2_parser")
OUTSIDE = (
    "dbt reads files inside transform/ only: the image build caches dbt's work by "
    "that folder, so a change outside it would be missed"
)


def outside(
    field: str, value: object, rule: str = OUTSIDE, suggestion: str | None = None
) -> RefusalError:
    return refuse(
        codes.BUILD_DBT_PATH_OUTSIDE,
        rule,
        field=field,
        value=str(value),
        suggestion=suggestion
        or "Move the files into transform/ and write the path out, relative to "
        "dbt_project.yml, without Jinja and without `..`.",
    )


def _dbt_paths(document: object) -> Iterator[tuple[str, str, object]]:
    """Each folder a dbt_project.yml gives dbt to read, as its key as written, its
    key as dbt names it and the value: every `*-paths` key, and where the packages
    are. target-path and log-path are where dbt writes, and a run sets its own."""
    for key, value in document.items() if isinstance(document, dict) else ():
        name = str(key).replace("_", "-")
        if value is not None and (name.endswith("-paths") or name == INSTALL_PATH):
            for path in value if isinstance(value, list) else [value]:
                yield str(key), name, path


def _leaves(value: object, folder: Path, transform: Path) -> bool:
    """Whether dbt could read outside transform/ through value, a path of the
    dbt_project.yml in folder.

    The text is refused first where it is not the path dbt opens. Jinja is any brace,
    as a comment vanishes when dbt renders the value. Rendering also drops a last
    line break, so no unprintable character may stand. `..` is taken after a link
    is followed, so no check of the text can tell where it leads. A glob is safe:
    dbt reads it as a folder's name. A package's own folder counts as inside, as
    dbt_packages may be a link on a developer's machine; the image build refuses
    that link."""
    if (
        not isinstance(value, str)
        or not value
        or not value.isprintable()
        or "{" in value
        or "}" in value
        or "\\" in value
        or value.startswith(("/", "~"))
        or ".." in value.split("/")
    ):
        return True
    target = (folder / value).resolve()
    return not any(
        target.is_relative_to(each.resolve()) for each in (transform, folder)
    )


def dbt_projects(root: Path) -> list[Path]:
    """The project's own dbt_project.yml, then each installed package's."""
    transform = root / "transform"
    return [
        project
        for project in (
            transform / "dbt_project.yml",
            *sorted(transform.glob(f"{PACKAGES}/*/dbt_project.yml")),
        )
        if project.is_file()
    ]


def check_document(root: Path, project: Path, document: object) -> None:
    """RefusalError when document, a reading of the dbt_project.yml at project, could
    lead dbt out of transform/ or make it run a command."""
    transform = root / "transform"
    own = project.parent == transform
    relative = project.relative_to(root).as_posix()
    for key in document if isinstance(document, dict) else ():
        # A character that looks like a space hides a key from one reader, not another.
        if not (isinstance(key, str) and key.isascii() and key.isprintable()):
            raise outside(
                f"{relative}:{key!a}",
                ascii(key),
                "a top-level key of dbt_project.yml is plain printable ASCII text, so "
                "that every reader sees the same key",
                "Type the key again, and delete any invisible character or special "
                "space before it.",
            )
    # dbt reads the flags of the project alone.
    flags = document.get("flags") if own and isinstance(document, dict) else None
    for flag, value in flags.items() if isinstance(flags, dict) else ():
        if str(flag).strip().lower().replace("-", "_") in COMMAND_FLAGS:
            raise outside(
                f"{relative}:flags.{flag}",
                value,
                "dbt parses with its own parser: another one is a command, which can "
                "read files outside transform/",
                f"Remove {' and '.join(COMMAND_FLAGS)} from flags.",
            )
    for key, name, value in _dbt_paths(document):
        field = f"{relative}:{key}"
        if name == INSTALL_PATH:
            # dbt reads this key from the project alone. Packages anywhere else
            # would be read without the check of their own paths here.
            if own and (
                _leaves(value, project.parent, transform)
                or PurePosixPath(str(value)) != PurePosixPath(PACKAGES)
            ):
                raise outside(
                    field,
                    value,
                    f"mb build installs the dbt packages in transform/{PACKAGES} "
                    "and reads them only there",
                    f"Write {INSTALL_PATH}: {PACKAGES}, or leave the key out.",
                )
        elif _leaves(value, project.parent, transform):
            raise outside(field, value)


def _written(root: Path, project: Path) -> object:
    """The document as its text reads, without the space around it, which dbt strips.

    The project's own file is held to the strict reading of every project file.
    A package's is not the user's to edit, so it is read as leniently as dbt does,
    with merge keys and repeated keys. One that cannot be read is left to dbt, whose
    error stops the image build."""
    text = project.read_text(encoding="utf-8", newline="")
    if project.parent == root / "transform":
        before = text[: len(text) - len(text.lstrip())]
        # The line breaks stay, so an error names its line.
        stripped = "\n" * before.count("\n") + text.strip()
        return parse_yaml(project.relative_to(root).as_posix(), stripped)
    try:
        return yaml.safe_load(text.strip())
    except (yaml.YAMLError, RecursionError, ValueError):
        return None


def check_dbt_paths(root: Path) -> None:
    """RefusalError when the text of the project's or an installed package's
    dbt_project.yml could lead dbt out of transform/. ProjectError when the
    project's own is not valid YAML."""
    for project in dbt_projects(root):
        check_document(root, project, _written(root, project))
