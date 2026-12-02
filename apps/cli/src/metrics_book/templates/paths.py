"""Which paths mb may touch in a project: inside it, and never through a symlink.

A path reaches the installer from three places: the lock, a template's
template.yml and its files, and the project itself. Each goes through here, so a
hand-edited lock or a planted symlink cannot make mb write or delete elsewhere.
"""

from pathlib import Path, PurePosixPath

from metrics_book.templates import TemplateError


def check_relative(path: str, whose: str) -> tuple[str, ...]:
    """The parts of path, or a TemplateError saying whose path it is and why not.

    A path is allowed when it is relative, names something, has no '..' part and
    is written in its plain form: one spelling per file, so the lock and the
    installer cannot name one file twice.
    """
    parts = PurePosixPath(path).parts
    if not parts:
        rule = "it names nothing"
    elif PurePosixPath(path).is_absolute():
        rule = "it is absolute"
    elif ".." in parts:
        rule = "it has a '..' part"
    elif PurePosixPath(path).as_posix() != path:
        rule = "it has a '.' part, a doubled slash or a trailing slash"
    else:
        return parts
    raise TemplateError(
        f"{whose}{path!r}: {rule}. A path must be relative and stay inside the project."
    )


def project_path(root: Path, path: str) -> Path:
    """Where path is under root, if mb may read, write or delete it there.

    Neither the path nor a folder above it may be a symlink, even one that points
    inside root: mb never follows a link, so what it writes is where it says.
    The result is under root.resolve(), which every caller should use as its root.
    """
    target = root.resolve().joinpath(*check_relative(path, ""))
    if target.resolve() != target:
        raise TemplateError(
            f"{path!r}: it is, or sits in, a symlink, which mb never follows. "
            "Replace the link with the file or folder itself."
        )
    return target
