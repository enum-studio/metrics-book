"""The definition digest the api verifies against the deployed commit.

A port of `definitionDigest()` in apps/api/src/services/definition-digest.ts over
built files instead of GitHub's tree; tests/verify/fixtures/definition_tree pins
the two. The shared path list skips generated dbt and Python output while
covering the dbt package lock. The shared file allow-lists match the jobs image's
definition roots. Other covered files that git does not hold change the digest,
so the api refuses the catalog; a link raises.
"""

import hashlib
import json
import os
import stat
from collections.abc import Iterator
from pathlib import Path, PurePosixPath

from metrics_book.assets import ASSETS

PATHS = json.loads((ASSETS / "definition_paths.json").read_text())
FILES: list[str] = PATHS["files"]
DIRECTORIES: list[str] = PATHS["directories"]


class DefinitionError(ValueError):
    """A covered path holds something no reviewed git tree can."""

    def __init__(self, path: str) -> None:
        self.path = path
        super().__init__(f"{path}: export review covers regular files only")


def definition_digest(root: Path) -> str:
    entries = [
        entry
        for name in (*FILES, *DIRECTORIES)
        if os.path.lexists(root / name)
        for entry in _entries(root, name)
    ]
    # JavaScript compares UTF-16 code units, which UTF-16-BE bytes preserve.
    entries.sort(key=lambda entry: entry[0].encode("utf-16-be"))
    text = json.dumps(entries, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


def definition_covered(relative: str) -> bool:
    return relative in FILES or any(
        relative.startswith(name + "/") for name in DIRECTORIES
    )


def definition_excluded(relative: str) -> bool:
    return any(
        relative == name or relative.startswith(name + "/")
        for name in PATHS["excluded_paths"]
    ) or any(
        part in PATHS["excluded_components"]
        or part.startswith(tuple(PATHS["excluded_component_prefixes"]))
        or part.endswith(tuple(PATHS["excluded_component_suffixes"]))
        for part in relative.split("/")
    )


def definition_selected(relative: str) -> bool:
    root, _, name = relative.partition("/")
    if root == "semantic":
        patterns = PATHS["semantic_files"]
    elif root in PATHS["jobs_definition_files"]:
        patterns = PATHS["jobs_definition_files"][root]
    else:
        return True
    path = PurePosixPath(name)
    if root == "semantic" and any(
        part.startswith(".") or part in PATHS["semantic_excluded_components"]
        for part in path.parts
    ):
        return False
    return any(path.full_match(pattern) for pattern in patterns) and not any(
        parent.full_match(pattern) for parent in path.parents for pattern in patterns
    )


def definition_files(root: Path, relative: str) -> Iterator[Path]:
    """Selected regular files, refusing links even when their names are unselected."""
    if definition_excluded(relative):
        return
    path = root / relative
    mode = path.lstat().st_mode
    if stat.S_ISDIR(mode) and relative not in FILES:
        for child in os.listdir(path):
            yield from definition_files(root, f"{relative}/{child}")
    elif stat.S_ISREG(mode) and relative not in DIRECTORIES:
        if not definition_selected(relative):
            return
        yield path
    else:
        raise DefinitionError(relative)


def _entries(root: Path, relative: str) -> Iterator[tuple[str, str]]:
    for path in definition_files(root, relative):
        data = path.read_bytes()
        # Git's object id, which GitHub's tree reports for each blob.
        blob = hashlib.sha1(b"blob %d\0" % len(data) + data, usedforsecurity=False)
        yield path.relative_to(root).as_posix(), blob.hexdigest()
