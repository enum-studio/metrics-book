"""Moving a source to its newest commit, after its skills have been read."""

import difflib
import stat
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path

from metrics_book.remote.display import visible
from metrics_book.skills.install import (
    Placement,
    locate_skill,
    replace_directory,
    source_tree,
)
from metrics_book.skills.lock import Source
from metrics_book.skills.upstream import Upstream


@dataclass(frozen=True)
class SourceUpdate:
    source: Source
    newest_sha: str
    # Unified diff of the skills at the pinned commit against the newest one; empty
    # when the source has not moved or no skill differs.
    diff: str

    @property
    def moved(self) -> bool:
        return self.newest_sha != self.source.sha


def diff_against_newest(
    source: Source, placements: Sequence[Placement], upstream: Upstream
) -> SourceUpdate:
    """Compares each skill of source at its pinned commit with its newest commit.

    Both sides are laid out as an install lays them out. The folders installed
    now are not read: Git ignores them, so they can hold another commit. A skill
    the newest commit no longer has stops the update with an error naming it.
    """
    newest = upstream.newest_sha(source.repo)
    if newest == source.sha:
        return SourceUpdate(source, newest, "")
    moved = replace(source, sha=newest)
    diffs = []
    with (
        tempfile.TemporaryDirectory(prefix="mb-skills-") as work,
        source_tree(upstream, source) as pinned,
        source_tree(upstream, moved) as fresh,
    ):
        for index, placement in enumerate(placements):
            if placement.source != source or not placement.directories:
                continue
            old, new = (Path(work, side, str(index)) for side in ("old", "new"))
            replace_directory(locate_skill(pinned, source, placement.skill), old)
            replace_directory(locate_skill(fresh, moved, placement.skill), new)
            diffs.append(_diff_folders(old, new, placement.directories[0]))
    return SourceUpdate(source, newest, "".join(diffs))


def _diff_folders(pinned: Path, fresh: Path, label: Path) -> str:
    diff = []
    for name in sorted(_files(pinned) | _files(fresh)):
        # A name is one line of the diff, whatever characters it holds.
        shown = visible(str(label / name), keep="")
        old = _read(pinned / name)
        new = _read(fresh / name)
        if new is not None and _runs(pinned / name) != _runs(fresh / name):
            now = "now" if _runs(fresh / name) else "no longer"
            diff.append(f"{shown} is {now} executable\n")
        if old == new:
            continue
        if not old and not new:
            change = "removed" if new is None else "added"
            diff.append(f"Empty file {shown} is {change}\n")
            continue
        try:
            old_lines = _lines(old, name)
            new_lines = _lines(new, name)
        except UnicodeDecodeError:
            diff.append(f"Binary file {shown} differs\n")
            continue
        diff.extend(
            difflib.unified_diff(
                old_lines,
                new_lines,
                fromfile="/dev/null" if old is None else f"a/{shown}",
                tofile="/dev/null" if new is None else f"b/{shown}",
            )
        )
    return "".join(diff)


def _files(folder: Path) -> set[str]:
    if not folder.is_dir():
        return set()
    return {
        path.relative_to(folder).as_posix()
        for path in folder.rglob("*")
        if path.is_file()
    }


def _read(path: Path) -> bytes | None:
    return path.read_bytes() if path.is_file() else None


def _runs(path: Path) -> bool:
    return path.is_file() and bool(path.stat().st_mode & stat.S_IXUSR)


def _lines(content: bytes | None, name: str) -> list[str]:
    # An agent reads a Markdown file whatever its bytes, so it is always shown.
    errors = "backslashreplace" if name.lower().endswith(".md") else "strict"
    # Only a newline ends a line: str.splitlines also splits at a carriage return
    # and at Unicode's separators, which would hide them from the reader.
    text = "" if content is None else content.decode(errors=errors)
    lines = [f"{line}\n" for line in text.split("\n")]
    lines[-1] = lines[-1][:-1]
    if not lines[-1]:
        lines.pop()
    # difflib joins a last line that has no newline to the next diff line.
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n\\ No newline at end of file\n"
    return lines
