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
    the pinned commit does not have shows as all new. One the newest commit no
    longer has stops the update with an error naming it.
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
            skill = placement.skill
            old, new = (Path(work, str(index), at, skill.name) for at in ("old", "new"))
            if (pinned / skill.path / "SKILL.md").is_file():
                replace_directory(locate_skill(pinned, source, skill), old)
            replace_directory(locate_skill(fresh, moved, skill), new)
            diffs.append(_diff_folders(old, new, placement.directories[0]))
    return SourceUpdate(source, newest, "".join(diffs))


def _diff_folders(pinned: Path, fresh: Path, label: Path) -> str:
    diff = []
    before, after = _files(pinned), _files(fresh)
    for name in sorted({*before, *after}):
        # A name is one line of the diff, whatever characters it holds.
        shown = visible(str(label / name), keep="")
        # Looked up in the listing: a Mac's disk answers to a name in another case.
        old, ran = before.get(name, (None, False))
        new, runs = after.get(name, (None, False))
        if new is not None and ran != runs:
            now = "now" if runs else "no longer"
            diff.append(f"{shown} is {now} executable\n")
        if old == new:
            continue
        if not old and not new:
            change = "removed" if new is None else "added"
            diff.append(f"Empty file {shown} is {change}\n")
            continue
        if _is_binary(old, name) or _is_binary(new, name):
            diff.append(f"Binary file {shown} differs: open it before you pin\n")
            continue
        old_lines, new_lines = _lines(old), _lines(new)
        if old_lines == new_lines:
            diff.append(f"{shown} differs in bytes that are not text\n")
        diff.extend(
            difflib.unified_diff(
                old_lines,
                new_lines,
                fromfile="/dev/null" if old is None else f"a/{shown}",
                tofile="/dev/null" if new is None else f"b/{shown}",
            )
        )
    return "".join(diff)


def _files(folder: Path) -> dict[str, tuple[bytes, bool]]:
    """Each file's content and whether it may be executed, by its path in folder."""
    return {
        path.relative_to(folder).as_posix(): (
            path.read_bytes(),
            bool(path.stat().st_mode & stat.S_IXUSR),
        )
        for path in folder.rglob("*")
        if path.is_file()
    }


def _is_binary(content: bytes | None, name: str) -> bool:
    """Whether a file is named and not shown: only one that is no kind of text.

    A script runs with a stray byte in it and an agent reads Markdown whatever
    its bytes, so neither may leave the review for one.
    """
    if not content or b"\0" not in content or name.lower().endswith(".md"):
        return False
    try:
        content.decode()
    except UnicodeDecodeError:
        return True
    return False


def _lines(content: bytes | None) -> list[str]:
    # Only a newline ends a line: str.splitlines also splits at a carriage return
    # and at Unicode's separators, which would hide them from the reader.
    text = "" if content is None else content.decode(errors="backslashreplace")
    lines = [f"{line}\n" for line in text.split("\n")]
    lines[-1] = lines[-1][:-1]
    if not lines[-1]:
        lines.pop()
    # difflib joins a last line that has no newline to the next diff line.
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n\\ No newline at end of file\n"
    return lines
