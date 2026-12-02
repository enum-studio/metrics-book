"""Open caller-local directories for private credential files.

Directories this module creates under ``~/.config/mb`` are exactly mode 0700
regardless of umask. Existing directories there must belong to this user; wide
ones are tightened and reported. Existing paths outside that tree are never
chmodded. Directories created during a failed caller write are removed. Paths
inside projects or git worktrees are refused to prevent accidental storage.
"""

import errno
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from threading import Lock

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse

_DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_UMASK_LOCK = Lock()
_DISK_ERRORS = {errno.ENOSPC, errno.EDQUOT, errno.EROFS, errno.EIO}


def _refuse_path() -> RefusalError:
    return refuse(
        codes.AUTH_STORAGE,
        "Use an absolute directory path outside git and project trees. Directories "
        "under ~/.config/mb must belong to the current user and have mode 0700.",
        field="path",
        suggestion="Use a caller-owned path outside the project and restrict private "
        "directories to mode 0700.",
    )


def _outside_project(directory: int) -> None:
    for marker in (".git", "stack.yml"):
        try:
            os.stat(marker, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            continue
        raise _refuse_path()


@contextmanager
def open_private_dir(
    path: Path, *, create: bool, refuse_projects: bool = True, root: Path | None = None
) -> Iterator[tuple[int, tuple[Path, ...]]]:
    """Open a file's parent directory and yield its descriptor and tightened paths.

    New directories under ``~/.config/mb`` are mode 0700 regardless of umask.
    Existing directories there are tightened only for writes, and their paths
    are returned to the caller. Existing directories outside that tree are not
    chmodded. A caller write failure removes directories this call created.
    Git and project ancestors refuse access to prevent keys landing in a repo,
    unless the caller sets ``refuse_projects`` to False for a cache. A caller
    that trusts ``root`` (the home folder, which a host may reach through a
    symlink such as /home) has it opened normally and only the folders below it
    walked without following links.
    """
    if not path.is_absolute() or ".." in path.parts or "\x00" in str(path):
        raise _refuse_path()
    if root is not None and (
        refuse_projects or not root.is_absolute() or not path.is_relative_to(root)
    ):
        # The git and stack.yml check covers root and below, never its parents.
        raise _refuse_path()
    start = root or Path(path.anchor)
    directory = -1
    created: list[tuple[int, str]] = []
    tightened: list[Path] = []
    opened = False
    complete = False
    config_root = Path.home() / ".config" / "mb"
    try:
        directory = os.open(
            start, _DIRECTORY_FLAGS & ~os.O_NOFOLLOW if root else _DIRECTORY_FLAGS
        )
        if refuse_projects:
            _outside_project(directory)
        current = start
        for part in path.relative_to(start).parts[:-1]:
            current /= part
            made = False
            cleanup_parent = os.dup(directory) if create else -1
            try:
                if create:
                    with _UMASK_LOCK:
                        previous_umask = os.umask(0o077)
                        try:
                            # Keep owner access despite a caller umask of 0o777.
                            os.mkdir(part, 0o700, dir_fd=directory)
                            made = True
                        except FileExistsError:
                            pass
                        finally:
                            os.umask(previous_umask)
            except BaseException:
                if cleanup_parent >= 0:
                    os.close(cleanup_parent)
                raise
            if made:
                created.append((cleanup_parent, part))
            elif cleanup_parent >= 0:
                os.close(cleanup_parent)
            child = os.open(part, _DIRECTORY_FLAGS, dir_fd=directory)
            try:
                info = os.fstat(child)
                private_area = current == config_root or config_root in current.parents
                if private_area and info.st_uid != os.getuid():
                    raise _refuse_path()
                if made:
                    if private_area:
                        # Owner-only directory access protects credentials.
                        # nosemgrep: insecure-file-permissions
                        os.fchmod(child, 0o700)
                    os.fsync(child)
                    os.fsync(directory)
                elif private_area and stat.S_IMODE(info.st_mode) & 0o077:
                    if not create:
                        raise _refuse_path()
                    # Owner-only directory access protects credentials.
                    # nosemgrep: insecure-file-permissions
                    os.fchmod(child, 0o700)
                    os.fsync(child)
                    os.fsync(directory)
                    tightened.append(current)
                os.close(directory)
                directory = child
                if refuse_projects:
                    _outside_project(directory)
            except BaseException:
                if child != directory:
                    os.close(child)
                raise
        opened = True
        yield directory, tuple(tightened)
        complete = True
    except OSError as error:
        # Only the walk maps to a path refusal; the caller's own write errors
        # and a full or read-only disk propagate as they are.
        if opened or error.errno in _DISK_ERRORS:
            raise
        raise _refuse_path() from None
    finally:
        if not complete:
            for parent, name in reversed(created):
                try:
                    os.rmdir(name, dir_fd=parent)
                except FileNotFoundError:
                    pass
                except OSError as error:
                    # A directory the caller already wrote into stays, so
                    # cleanup never hides the caller's own error.
                    if error.errno != errno.ENOTEMPTY:
                        raise
        for parent, _ in created:
            os.close(parent)
        if directory >= 0:
            os.close(directory)
