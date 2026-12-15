"""The folders a dbt_project.yml tells dbt to read, held to transform/.

The jobs image's build caches dbt's work by that one folder, so a file dbt reads
anywhere else could change without the cached answer changing. `mb check` and
`mb build` refuse such a path before any image is built, and the image build refuses
it again, with its links (`image_dbt paths`).
"""

from collections.abc import Iterator
from pathlib import Path, PurePosixPath

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import parse_yaml

INSTALL_PATH = "packages-install-path"
PACKAGES = "dbt_packages"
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

    The text is refused first where it is not the path dbt opens. Jinja is any `{`,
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
        or "\\" in value
        or value.startswith(("/", "~"))
        or ".." in value.split("/")
    ):
        return True
    target = (folder / value).resolve()
    return not any(
        target.is_relative_to(each.resolve()) for each in (transform, folder)
    )


def check_dbt_paths(root: Path) -> None:
    """RefusalError when a path in the project's or an installed package's
    dbt_project.yml could lead dbt out of transform/. ProjectError when one is not
    valid YAML."""
    transform = root / "transform"
    own = transform / "dbt_project.yml"
    for project in (own, *sorted(transform.glob(f"{PACKAGES}/*/dbt_project.yml"))):
        if not project.is_file():
            continue
        relative = project.relative_to(root).as_posix()
        document = parse_yaml(relative, project.read_text(newline=""))
        for key, name, value in _dbt_paths(document):
            field = f"{relative}:{key}"
            if name == INSTALL_PATH:
                # dbt reads this key from the project alone. Packages anywhere else
                # would be read without the check of their own paths above.
                if project == own and (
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
