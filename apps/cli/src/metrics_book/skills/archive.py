"""Unpacking a source archive without trusting it.

A skill is instructions an agent follows, and its archive comes from a
repository this project does not control, so the archive is checked in full
before any file is written.
"""

import posixpath
import tarfile
from pathlib import Path, PurePosixPath

from metrics_book.skills.errors import UnsafeArchiveError
from metrics_book.skills.lock import LOCK_NAME

# A source repository of skills is a few megabytes. This stops an archive that
# unpacks to far more from filling the disk.
MAX_UNPACKED_BYTES = 256 * 1024 * 1024


def extract_archive(archive: Path, destination: Path, sha: str) -> Path:
    """Unpacks a GitHub source tarball into destination.

    Returns the directory holding the repository's files: GitHub puts them all
    under one top-level directory named <repo>-<sha>. Raises UnsafeArchiveError
    before writing anything if the archive is not commit sha, a member has an
    absolute path, climbs out with `..`, is a link that points outside the
    repository, is not a file, folder or link, or if the archive has more than
    one top-level entry or is too big. It also raises for an archive that cannot
    be read, such as a download that was cut short.
    """
    try:
        with tarfile.open(archive) as tar:
            members = tar.getmembers()
            top = check_members(members)
            _check_commit(tar, sha)
            # The filter repeats the checks above against what is already on
            # disk, which is what stops links that lead out only when followed
            # one after the other.
            tar.extractall(destination, members=members, filter="data")
    except (tarfile.TarError, EOFError) as error:
        raise UnsafeArchiveError(f"the archive cannot be unpacked: {error}") from error
    return destination / top


def _check_commit(tar: tarfile.TarFile, sha: str) -> None:
    # GitHub and `git archive` both record the commit in a pax header.
    commit = tar.pax_headers.get("comment")
    if commit != sha:
        named = f"commit {commit}" if commit else "no commit"
        raise UnsafeArchiveError(
            f"the archive names {named}, but {LOCK_NAME} pins {sha}"
        )


def check_members(members: list[tarfile.TarInfo]) -> str:
    tops: set[str] = set()
    total = 0
    for member in members:
        path = PurePosixPath(member.name)
        if not path.parts or path.is_absolute() or ".." in path.parts:
            raise UnsafeArchiveError(f"{member.name!r} is outside the target")
        if not (member.isreg() or member.isdir() or member.issym() or member.islnk()):
            raise UnsafeArchiveError(f"{member.name!r} is not a file, folder or link")
        tops.add(path.parts[0])
        total += member.size
    if total > MAX_UNPACKED_BYTES:
        raise UnsafeArchiveError(f"the archive unpacks to {total} bytes")
    if len(tops) != 1:
        raise UnsafeArchiveError(
            f"expected one top-level directory, found {sorted(tops)}"
        )
    (top,) = tops
    for member in members:
        if member.issym() or member.islnk():
            _check_link(member, top)
    return top


def _check_link(member: tarfile.TarInfo, top: str) -> None:
    # A symbolic link's target is relative to the link's own folder; a hard
    # link's is relative to the archive's root.
    base = posixpath.dirname(member.name) if member.issym() else ""
    target = posixpath.normpath(posixpath.join(base, member.linkname))
    inside = target == top or target.startswith(f"{top}/")
    if posixpath.isabs(member.linkname) or not inside:
        raise UnsafeArchiveError(
            f"{member.name!r} links to {member.linkname!r}, outside the repository"
        )
