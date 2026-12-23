"""Moving a source to its newest commit, after its skills have been read."""

import difflib
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path

from metrics_book.remote.display import visible
from metrics_book.skills.install import Placement, locate_skill, source_tree
from metrics_book.skills.lock import Source
from metrics_book.skills.upstream import Upstream


@dataclass(frozen=True)
class SourceUpdate:
    source: Source
    newest_sha: str
    # Unified diff of the installed skills against the newest ones; empty when the
    # source has not moved or nothing installed differs.
    diff: str

    @property
    def moved(self) -> bool:
        return self.newest_sha != self.source.sha


def diff_against_newest(
    source: Source, placements: Sequence[Placement], root: Path, upstream: Upstream
) -> SourceUpdate:
    """Compares each installed skill of source with the same skill at its newest commit.

    A skill not installed yet shows as all new. A skill the newest commit no
    longer has stops the update with an error naming it.
    """
    newest = upstream.newest_sha(source.repo)
    if newest == source.sha:
        return SourceUpdate(source, newest, "")
    moved = replace(source, sha=newest)
    diffs = []
    with source_tree(upstream, moved) as tree:
        for placement in placements:
            if placement.source != source:
                continue
            fresh = locate_skill(tree, moved, placement.skill)
            if placement.directories:
                installed = placement.directories[0]
                diffs.append(_diff_folders(root / installed, fresh, installed))
    return SourceUpdate(source, newest, "".join(diffs))


def _diff_folders(installed: Path, fresh: Path, label: Path) -> str:
    diff = []
    for name in sorted(_files(installed) | _files(fresh)):
        # A name is one line of the diff, whatever characters it holds.
        shown = visible(str(label / name), keep="")
        old = _read(installed / name)
        new = _read(fresh / name)
        if old == new:
            continue
        try:
            old_lines = _lines(old)
            new_lines = _lines(new)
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


def _lines(content: bytes | None) -> list[str]:
    # Only a newline ends a line: str.splitlines also splits at a carriage return
    # and at Unicode's separators, which would hide them from the reader.
    text = "" if content is None else content.decode()
    lines = [f"{line}\n" for line in text.split("\n")]
    lines[-1] = lines[-1][:-1]
    if not lines[-1]:
        lines.pop()
    # difflib joins a last line that has no newline to the next diff line.
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n\\ No newline at end of file\n"
    return lines
